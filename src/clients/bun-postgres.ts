import { Date, DateTime, Decimal } from '@reasonable-stack/types';
import type { Client, Connection, Row } from '../database.js';
import type { SQL, TransactionSQL } from 'bun';
import { u } from '../utils.js';

// Bun.SQL reads BIGINT and NUMERIC as strings, which keeps them exact, and
// DATE and TIMESTAMPTZ as native dates
const codecs: Client['codecs'] = {
  BIGINT:    { encode: u.self<bigint>,     decode: BigInt             },
  BINARY:    { encode: u.self<Uint8Array>, decode: u.self<Uint8Array> },
  BOOLEAN:   { encode: u.self<boolean>,    decode: u.self<boolean>    },
  CITEXT:    { encode: u.self<string>,     decode: u.self<string>     },
  DATE:      { encode: u.stringify,        decode: u.into(Date)       },
  DECIMAL:   { encode: u.stringify,        decode: u.into(Decimal)    },
  FLOAT:     { encode: u.self<number>,     decode: Number             },
  INTEGER:   { encode: u.self<number>,     decode: Number             },
  JSON:      { encode: JSON.stringify,     decode: u.self<any>        },
  STRING:    { encode: u.self<string>,     decode: u.self<string>     },
  TEXT:      { encode: u.self<string>,     decode: u.self<string>     },
  TIMESTAMP: { encode: u.stringify,        decode: u.into(DateTime)   },
  UUID:      { encode: u.self<string>,     decode: u.self<string>     },
};

// nested transactions are savepoints of the outer one
const connection = (sql: SQL, transacting = false): Connection => ({
  exec: async (query, params) => await sql.unsafe<Row[]>(query, params),
  script: async (query) => { await sql.unsafe(query); },
  transaction: async <T>(fn: (tx: Connection) => Promise<T>) => {
    const callback = (tx: SQL) => fn(connection(tx, true));

    return await (transacting ? (sql as TransactionSQL).savepoint(callback) : sql.begin(callback)) as T;
  },
});

export const client: Client<SQL> = {
  placeholder: '$',
  codecs,
  harness: (sql) => connection(sql),
  close: (sql) => sql.close(),
};
