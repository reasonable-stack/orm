import { type Migrations, migrate, snapshot } from './migrations.js';
import { type Secret, codecOf } from './secret.js';
import type { Options, Primitive } from './column.js';
import { type Schema, genSchemaDDL } from './ddl.js';
import { DEFS, NAME } from './expression.js';
import { quote } from './sql.js';
import { u } from './utils.js';

export type Row = Record<string, unknown>;

/** Translates values between the ORM's types and the driver's. */
export type Codec = {
  encode: (value: any) => unknown,
  decode: (value: any, options: Options) => unknown,
};

// values are only encrypted by databases harnessed with a secret, whichever the
// client
type Codecs = Record<Exclude<Primitive, 'ENCRYPTED'>, Codec> & { ENCRYPTED?: Codec };

export type Connection = {
  exec: (sql: string, params: unknown[]) => Promise<Row[]>,
  script: (sql: string) => Promise<void>,
  transaction: <T>(fn: (tx: Connection) => Promise<T>) => Promise<T>,
};

/**
 * Everything that depends on the driver, whose connections are `H`.
 */
export type Client<H = any> = {
  codecs: Codecs,
  /**
   * Readies a connection for the ORM, which takes it over, and creates its
   * database when the server has none by its name.
   */
  harness: (handle: H) => Promise<Connection>,
  /** Closes a connection the ORM harnessed, once its transactions are over. */
  close: (handle: H) => Promise<void>,
};

export type ILogger = {
  debug: (message: string) => void,
  error: (message: string | Error) => void,
};

export interface IDatabase {
  readonly client: Client;
  readonly loggers: ILogger[];
  exec(sql: string, params: unknown[]): Promise<Row[]>;
  /** Runs any number of statements. */
  script(sql: string): Promise<void>;
  transaction<T>(fn: (tx: IDatabase) => Promise<T>): Promise<T>;
}

/** A database whose connection the ORM took over, and closes. */
export interface HarnessedDatabase extends IDatabase {
  /** Closes the connection, once its transactions are over. */
  close(): Promise<void>;
}

type Definition<H, S extends Schema> = { client: Client<H>, schema: S, migrations?: Migrations };

class Database implements IDatabase {
  constructor(readonly client: Client,
              readonly loggers: ILogger[],
              private readonly connection: Connection) { }

  exec(sql: string, params: unknown[]): Promise<Row[]> {
    return this.logged(sql, () => this.connection.exec(sql, params));
  }

  script(sql: string): Promise<void> {
    return this.logged(sql, () => this.connection.script(sql));
  }

  private async logged<T>(sql: string, fn: () => Promise<T>): Promise<T> {
    this.loggers.forEach(logger => logger.debug(sql));

    try {
      return await fn();
    } catch (error) {
      this.loggers.forEach(logger => logger.error(error instanceof Error ? error : String(error)));
      throw error;
    }
  }

  transaction<T>(fn: (tx: IDatabase) => Promise<T>): Promise<T> {
    return this.connection.transaction(tx => fn(new Database(this.client, this.loggers, tx)));
  }
}

class Harnessed extends Database implements HarnessedDatabase {
  constructor(client: Client, loggers: ILogger[], connection: Connection, private readonly handle: unknown) {
    super(client, loggers, connection);
  }

  close(): Promise<void> {
    return this.client.close(this.handle);
  }
}

// fails before anything's written or read, rather than once something is
const withSecret = (client: Client, schema: Schema, secret: Secret | undefined): Client => {
  if (secret !== undefined) return { ...client, codecs: { ...client.codecs, ENCRYPTED: codecOf(secret) } };

  const encrypted = Object.values(schema).flatMap(table => Object.values(table[DEFS])
    .filter(col => col.primitive === 'ENCRYPTED')
    .map(col => `"${table[NAME]}.${col.name}"`));

  return encrypted.length === 0 ? client : u.raise(`${encrypted.join(', ')} can't be encrypted without an \`experimental.secret\`, see \`harness\``);
};

type HarnessOptions = {
  loggers?: ILogger[],
  /** Options that may change in any version. */
  experimental?: {
    /** What `encrypted()` columns are encrypted with. */
    secret?: Secret,
  },
};

export const defineDatabase = <H, S extends Schema>({ client, schema, migrations }: Definition<H, S>) => ({
  /**
   * Readies a connection of the client's for the ORM, e.g. a `Pool` of pg,
   * which then closes it. Creates the database when the server has none by its
   * name.
   */
  harness: async (handle: H, { loggers = [], experimental = { } }: HarnessOptions = { }): Promise<HarnessedDatabase> =>
    new Harnessed(withSecret(client, schema, experimental.secret), loggers, await client.harness(handle), handle),

  /** The statements that create all tables and indexes of the schema, to be run one by one. */
  genSchemaDDL: (): string[] => genSchemaDDL(schema),

  /** Writes migrations for whatever changed in the schema since the last ones, one per table. */
  snapshot: (): Promise<URL[]> => snapshot({ client, schema, migrations }),

  /** Runs the migrations that are yet to be. */
  migrate: (db: IDatabase): Promise<void> => migrate({ client, schema, migrations }, db),
});

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// MISSING DATABASES                                                          //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

/** The server of a connection, as clients reach it to create its database. */
export type Server = {
  /** The database the connection is to. */
  database: string,
  /** Runs statements one by one, on a connection of its own to another database. */
  run: (database: string, statements: string[]) => Promise<void>,
  /** The SQLSTATE of an error the server raised. */
  codeOf: (error: unknown) => string | undefined,
};

const INVALID_CATALOG_NAME = '3D000'; // no database by that name
const DUPLICATE_DATABASE   = '42P04';
const UNIQUE_VIOLATION     = '23505'; // what creating the same database at once may raise instead

// databases to connect to while the one that's missing is made, in the order
// `createdb` tries them
const MAINTENANCE = ['postgres', 'template1'];

// what the databases the ORM creates are set to, as pg_dump sets its sessions.
// The `search_path` is left as it is, since tables aren't named by their schema
const SETTINGS: Record<string, string> = {
  statement_timeout:                   '0',
  lock_timeout:                        '0',
  idle_in_transaction_session_timeout: '0',
  client_encoding:                     "'UTF8'",
  standard_conforming_strings:         'on',
  check_function_bodies:               'false',
  xmloption:                           'content',
  client_min_messages:                 'warning',
  row_security:                        'off',
};

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

// another connection may have just created it, which is as good, and sets it
const create = async (server: Server, missing: unknown, [database, ...fallbacks] = MAINTENANCE): Promise<void> => {
  const name = quote(server.database);

  try {
    await server.run(database!, [
      `CREATE DATABASE ${name}`,
      ...Object.entries(SETTINGS).map(([key, value]) => `ALTER DATABASE ${name} SET ${key} = ${value}`),
    ]);
  } catch (error) {
    const code = server.codeOf(error);
    if (code === DUPLICATE_DATABASE || code === UNIQUE_VIOLATION) return;
    if (code === INVALID_CATALOG_NAME && fallbacks.length > 0) return create(server, missing, fallbacks);

    throw new Error(`${messageOf(missing)}, and it couldn't be created: ${messageOf(error)}`, { cause: error });
  }
};

/** Creates the database of a connection, should a first query find it missing. */
export const ensureDatabase = async (probe: () => Promise<unknown>, server: Server): Promise<void> => {
  try {
    await probe();
  } catch (error) {
    if (server.codeOf(error) !== INVALID_CATALOG_NAME) throw error;

    await create(server, error);
  }
};
