import { Date, DateTime, Decimal } from '@reasonable-stack/types';
import type { Client, Connection, Row } from '../database.js';
import Database from 'better-sqlite3';
import { u } from '../utils.js';

const round = (obj: Decimal, scale: number | undefined) => scale === undefined ? obj
                                                         : obj.round(scale);

// timestamps are kept as epoch milliseconds
const epochOf = (value: DateTime): number => value.epoch;

// integers are read as bigints (see `exec`), so those that aren't BIGINT go
// back to being numbers, and blobs are read as buffers
const codecs: Client['codecs'] = {
  BIGINT:    { encode: u.self<bigint>,     decode: BigInt                                                                            },
  BINARY:    { encode: u.self<Uint8Array>, decode: (value: Buffer) => new Uint8Array(value)                                          },
  BOOLEAN:   { encode: Number,             decode: (value: number | bigint) => Number(value) === 1                                   },
  DATE:      { encode: String,             decode: u.into(Date)                                                                      },
  DECIMAL:   { encode: String,             decode: (value: number | bigint | string, { scale }) => round(Decimal.from(value), scale) },
  FLOAT:     { encode: u.self<number>,     decode: Number                                                                            },
  INTEGER:   { encode: u.self<number>,     decode: Number                                                                            },
  JSON:      { encode: JSON.stringify,     decode: (value: string) => JSON.parse(value)                                              },
  STRING:    { encode: u.self<string>,     decode: u.self<string>                                                                    },
  TEXT:      { encode: u.self<string>,     decode: u.self<string>                                                                    },
  TIMESTAMP: { encode: epochOf,            decode: (value: number | bigint) => DateTime.from(Number(value))                          },
  UUID:      { encode: u.self<string>,     decode: u.self<string>                                                                    },
};

// there's a single connection, so transactions wait for each other. It's
// manual because `Database#transaction` can't wait for async callbacks
const connection = (db: Database.Database): Connection => {
  let last: Promise<unknown> = Promise.resolve();

  const exec: Connection['exec'] = async (sql, params) => {
    // rounds integers beyond 2^53 otherwise
    const statement = db.prepare(sql).safeIntegers(true);

    // `?1` counts as a named parameter, so values go by their numbers
    const values = Object.fromEntries(params.map((value, index) => [index + 1, value]));

    // statements that return nothing can't be asked for rows
    if (!statement.reader) {
      statement.run(values);
      return [];
    }

    return statement.all(values) as Row[];
  };

  const script: Connection['script'] = async (sql) => { db.exec(sql); };

  const close = async () => { db.close(); };

  const run = async <T>(fn: (tx: Connection) => Promise<T>, depth: number): Promise<T> => {
    const [begin, commit, rollback] = depth === 0
      // others wait for their turn before they read what's about to change
      ? ['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK']
      : [`SAVEPOINT sp_${depth}`, `RELEASE sp_${depth}`, `ROLLBACK TO sp_${depth}; RELEASE sp_${depth}`];

    db.exec(begin!);

    try {
      const result = await fn({ exec, script, close, transaction: inner => run(inner, depth + 1) });
      db.exec(commit!);

      return result;
    } catch (error) {
      db.exec(rollback!);
      throw error;
    }
  };

  const transaction: Connection['transaction'] = (fn) => {
    const result = last.then(() => run(fn, 0));
    last = result.catch(() => { });

    return result;
  };

  return { exec, script, transaction, close };
};

const connect = async (filename: string): Promise<Connection> => {
  // milliseconds to wait for other processes
  const db = new Database(filename, { timeout: 5000 });

  // sqlite has neither
  db.function('base64', { deterministic: true }, (value: unknown) => value === null ? null : Buffer.from(value as Uint8Array).toString('base64'));
  db.function('unbase64', { deterministic: true }, (value: unknown) => value === null ? null : Buffer.from(value as string, 'base64'));

  return connection(db);
};

export const client: Client = {
  placeholder: '?',
  codecs,
  connect,
};
