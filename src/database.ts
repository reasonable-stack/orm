import { type Migrations, migrate, snapshot } from './migrations.js';
import type { Options, Primitive } from './column.js';
import { type Schema, genSchemaDDL } from './ddl.js';

export type Row = Record<string, unknown>;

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
  constructor(client: Client, loggers: ILogger[], private readonly handle: unknown) {
    super(client, loggers, client.harness(handle));
  }

  close(): Promise<void> {
    return this.client.close(this.handle);
  }
}

export const defineDatabase = <H, S extends Schema>({ client, schema, migrations }: Definition<H, S>) => ({
  /** Readies a connection of the client's for the ORM, e.g. a `Pool` of pg, which then closes it. */
  harness: (handle: H, { loggers = [] }: { loggers?: ILogger[] } = { }): HarnessedDatabase =>
    new Harnessed(client, loggers, handle),

  /** The statements that create all tables and indexes of the schema, to be run one by one. */
  genSchemaDDL: (): string[] => genSchemaDDL(schema),

  /** Writes migrations for whatever changed in the schema since the last ones, one per table. */
  snapshot: (): Promise<URL[]> => snapshot({ client, schema, migrations }),

  /** Runs the migrations that are yet to be. */
  migrate: (db: IDatabase): Promise<void> => migrate({ client, schema, migrations }, db),
});
