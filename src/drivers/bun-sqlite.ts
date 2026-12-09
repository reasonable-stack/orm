import { Date, DateTime, Decimal } from '@reasonable-stack/types';
import type { Client, Connection, Row } from '../database.js';
import { type SQLQueryBindings, Database } from 'bun:sqlite';
import { u } from '../utils.js';

const round = (obj: Decimal, scale: number | undefined) => scale === undefined ? obj
                                                         : obj.round(scale);

// timestamps are kept as epoch milliseconds
const epochOf = (value: DateTime): number => value.epoch;

// integers are read as bigints (see `exec`), so those that aren't BIGINT go
// back to being numbers
const codecs: Client['codecs'] = {
  BIGINT:    { encode: u.self<bigint>,     decode: BigInt                                                                            },
  BINARY:    { encode: u.self<Uint8Array>, decode: u.self<Uint8Array>                                                                },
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
// manual because `Database#transaction` commits before async callbacks settle
const connection = (db: Database): Connection => {
  let last: Promise<unknown> = Promise.resolve();

  const exec: Connection['exec'] = async (sql, params) =>
    // rounds integers beyond 2^53 otherwise
    db.prepare(sql).safeIntegers(true).all(...params as SQLQueryBindings[]) as Row[];

  // it's an error to run nothing but comments, so there's always something
  const script: Connection['script'] = async (sql) => { db.run(`${sql}\n;SELECT 1`); };

  const close = async () => db.close();

  const run = async <T>(fn: (tx: Connection) => Promise<T>, depth: number): Promise<T> => {
    const [begin, commit, rollback] = depth === 0
      // others wait for their turn before they read what's about to change
      ? ['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK']
      : [`SAVEPOINT sp_${depth}`, `RELEASE sp_${depth}`, `ROLLBACK TO sp_${depth}; RELEASE sp_${depth}`];

    db.run(begin!);

    try {
      const result = await fn({ exec, script, close, transaction: inner => run(inner, depth + 1) });
      db.run(commit!);

      return result;
    } catch (error) {
      db.run(rollback!);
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
  const db = new Database(filename);

  // milliseconds to wait for other processes
  db.run('PRAGMA busy_timeout = 5000');

  // sqlite has neither
  db.function('base64', { deterministic: true }, (value: Uint8Array | null) => value && Buffer.from(value).toString('base64'));
  db.function('unbase64', { deterministic: true }, (value: string | null) => value === null ? null : Buffer.from(value, 'base64'));

  return connection(db);
};

export const client: Client = {
  placeholder: '?',
  codecs,
  connect,
};
