import { type ClientConfig, type Pool, type PoolClient, type QueryResult, Client as PgClient, types } from 'pg';
import { type Client, type Connection, type Row, type Server, ensureDatabase } from '../database.js';
import { Date, DateTime, Decimal } from '@reasonable-stack/types';
import { u } from '../utils.js';

// pg reads BIGINT and NUMERIC as strings, which keeps them exact, and
// TIMESTAMPTZ as native dates
const codecs: Client['codecs'] = {
  BIGINT:    { encode: u.self<bigint>,     decode: BigInt                                   },
  BINARY:    { encode: u.self<Uint8Array>, decode: (value: Buffer) => new Uint8Array(value) },
  BOOLEAN:   { encode: u.self<boolean>,    decode: u.self<boolean>                          },
  CITEXT:    { encode: u.self<string>,     decode: u.self<string>                           },
  DATE:      { encode: u.stringify,        decode: u.into(Date)                             },
  DECIMAL:   { encode: u.stringify,        decode: u.into(Decimal)                          },
  FLOAT:     { encode: u.self<number>,     decode: Number                                   },
  INTEGER:   { encode: u.self<number>,     decode: Number                                   },
  JSON:      { encode: JSON.stringify,     decode: u.self<any>                              },
  STRING:    { encode: u.self<string>,     decode: u.self<string>                           },
  TEXT:      { encode: u.self<string>,     decode: u.self<string>                           },
  TIMESTAMP: { encode: u.stringify,        decode: u.into(DateTime)                         },
  UUID:      { encode: u.self<string>,     decode: u.self<string>                           },
};

const DATE_OID = 1082;

// pg reads DATE as a native date at local midnight, which is the day before in
// timezones ahead of UTC, so it's kept as written. It's set per query rather
// than on the pool, which others may be using too
const typeParsers = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
      oid === DATE_OID && format !== 'binary' ? u.self<string>
    : types.getTypeParser(oid, format as 'text')) as typeof types.getTypeParser,
};

// statements without params can be many, and each gets a result
const rowsOf = (result: QueryResult | QueryResult[]): Row[] =>
    Array.isArray(result) ? result.at(-1)?.rows ?? []
  : result.rows;

const query = async (target: Pool | PoolClient, text: string, values?: unknown[]): Promise<Row[]> =>
  rowsOf(await target.query({ text, values, types: typeParsers }));

// a transaction keeps a client of the pool to itself, and nested ones are
// savepoints of the outer one
const transaction = (client: PoolClient, depth: number): Connection => ({
  exec: (sql, params) => query(client, sql, params),
  script: async (sql) => { await query(client, sql); },
  transaction: async (fn) => {
    const name = `sp_${depth}`;
    await client.query(`SAVEPOINT ${name}`);

    try {
      const result = await fn(transaction(client, depth + 1));
      await client.query(`RELEASE SAVEPOINT ${name}`);

      return result;
    } catch (error) {
      await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
      throw error;
    }
  },
});

const connection = (pool: Pool): Connection => ({
  exec: (sql, params) => query(pool, sql, params),
  script: async (sql) => { await query(pool, sql); },
  transaction: async (fn) => {
    const client = await pool.connect();
    let broken: Error | undefined;

    try {
      await client.query('BEGIN');

      try {
        const result = await fn(transaction(client, 1));
        await client.query('COMMIT');

        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch((cause: Error) => { broken = cause; });
        throw error;
      }
    } finally {
      // a client that couldn't roll back is dropped rather than reused
      client.release(broken);
    }
  },
});

type Parameters = Required<Pick<ClientConfig, 'user' | 'password' | 'host' | 'port' | 'ssl' | 'database'>>;

// a connection string has the last word over the options that come with it, so
// both are read before the database is swapped. The types of pg leave out what
// a client makes of them
const serverOf = (pool: Pool): Server => {
  const { connectionString: _, ...options } = pool.options;
  const { connectionParameters } = new PgClient(pool.options) as unknown as { connectionParameters: Parameters & { database: string } };
  const { user, password, host, port, ssl, database } = connectionParameters;

  return {
    database,
    run: async (other, statements) => {
      const client = new PgClient({ ...options, user, password, host, port, ssl, database: other });
      await client.connect();

      try {
        for (const statement of statements) await client.query(statement);
      } finally {
        await client.end();
      }
    },
    codeOf: error => (error as { code?: unknown }).code as string | undefined,
  };
};

const harness = async (pool: Pool): Promise<Connection> => {
  // idle clients that lose their connection are dropped by the pool, which
  // would otherwise crash the process for having no one to tell
  if (pool.listenerCount('error') === 0) pool.on('error', () => { });

  await ensureDatabase(() => pool.query('SELECT 1'), serverOf(pool));

  return connection(pool);
};

export const client: Client<Pool> = {
  codecs,
  harness,
  // waits for the clients that transactions hold to be released
  close: (pool) => pool.end(),
};
