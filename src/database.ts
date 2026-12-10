import { type Migrations, migrate, snapshot } from './migrations.js';
import type { Options, Primitive } from './column.js';
import { type Schema, genSchemaDDL } from './ddl.js';
import type { Op } from './expression.js';

export type Row = Record<string, unknown>;

// SQL with `{placeholders}` for other SQL
type Template<_Placeholders extends string> = string;

/**
 * The SQL that differs between databases, no matter the client.
 */
export type Dialect = {
  name: 'postgres' | 'sqlite' | (string & {}),

  /** Operators the database spells differently. */
  operators: Partial<Record<Op, string>>,

  /** How a parameter is written, for types the database needs to be told of. */
  params: Partial<Record<Primitive, Template<'value'>>>,

  /** Turns text out of a JSON document into a value like a column's. */
  extract: Partial<Record<Primitive, Template<'value'>>>,

  /** Turns a column's value into what its type embeds in JSON documents. */
  embed: Partial<Record<Primitive, Template<'value'>>>,

  /** A JSON list with an object per row for which the filter is true. */
  collect: Template<'entries' | 'filter'>,

  /** Appends an item to a JSON list, which may be null. */
  append: Template<'column' | 'item'>,

  /** The types of columns. */
  types: Record<Primitive, Template<keyof Options>>,

  /** What makes a type available, for those that come from extensions. */
  extensions?: Partial<Record<Primitive, string>>,

  /** What makes a column autoincrement. */
  autoincrement: string,

  /** What goes after a table's columns. */
  tableOptions?: string,

  /** Whether indexes other than B-trees exist. */
  indexMethods: boolean,

  /** Whether columns can be altered, as opposed to having their tables rebuilt. */
  alterable: boolean,

  /** Keeps others waiting until the transaction is over, for databases that don't already. */
  lock?: Template<'name'>,
};

/** Translates values between the ORM's types and the driver's. */
export type Codec = {
  encode: (value: any) => unknown,
  decode: (value: any, options: Options) => unknown,
};

export type Connection = {
  exec: (sql: string, params: unknown[]) => Promise<Row[]>,
  script: (sql: string) => Promise<void>,
  transaction: <T>(fn: (tx: Connection) => Promise<T>) => Promise<T>,
};

/**
 * Everything that depends on the driver, whose connections are `H`.
 */
export type Client<H = any> = {
  /** What goes before a parameter's number, e.g. `$` for `$1`. */
  placeholder: string,
  codecs: Record<Primitive, Codec>,
  /** Readies a connection for the ORM, which takes it over. */
  harness: (handle: H) => Connection,
  /** Closes a connection the ORM harnessed, once its transactions are over. */
  close: (handle: H) => Promise<void>,
};

export type ILogger = {
  debug: (message: string) => void,
  error: (message: string | Error) => void,
};

export interface IDatabase {
  readonly dialect: Dialect;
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

type Definition<H, S extends Schema> = { dialect: Dialect, client: Client<H>, schema: S, migrations?: Migrations };

class Database implements IDatabase {
  constructor(readonly dialect: Dialect,
              readonly client: Client,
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
    return this.connection.transaction(tx => fn(new Database(this.dialect, this.client, this.loggers, tx)));
  }
}

class Harnessed extends Database implements HarnessedDatabase {
  constructor(dialect: Dialect, client: Client, loggers: ILogger[], private readonly handle: unknown) {
    super(dialect, client, loggers, client.harness(handle));
  }

  close(): Promise<void> {
    return this.client.close(this.handle);
  }
}

export const defineDatabase = <H, S extends Schema>({ dialect, client, schema, migrations }: Definition<H, S>) => ({
  /** Readies a connection of the client's for the ORM, e.g. a `Pool` of pg, which then closes it. */
  harness: (handle: H, { loggers = [] }: { loggers?: ILogger[] } = { }): HarnessedDatabase =>
    new Harnessed(dialect, client, loggers, handle),

  /** The statements that create all tables and indexes of the schema, to be run one by one. */
  genSchemaDDL: (): string[] => genSchemaDDL(dialect, schema),

  /** Writes migrations for whatever changed in the schema since the last ones, one per table. */
  snapshot: (): Promise<URL[]> => snapshot({ dialect, client, schema, migrations }),

  /** Runs the migrations that are yet to be. */
  migrate: (db: IDatabase): Promise<void> => migrate({ dialect, client, schema, migrations }, db),
});
