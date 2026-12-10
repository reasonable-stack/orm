import { Date, DateTime, Decimal } from '@reasonable-stack/types';
import type { Client, Connection, Row } from '../database.js';
import type { Database, SQLQueryBindings } from 'bun:sqlite';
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
  CITEXT:    { encode: u.self<string>,     decode: u.self<string>                                                                    },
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

// a connection, and when the transactions queued on it so far are over
type Harnessing = Connection & { settled: () => Promise<void> };

// there's a single connection, so transactions wait for each other. It's
// manual because `Database#transaction` commits before async callbacks settle
const connection = (db: Database): Harnessing => {
  let last: Promise<unknown> = Promise.resolve();

  const exec: Connection['exec'] = async (sql, params) =>
    // rounds integers beyond 2^53 otherwise
    db.prepare(sql).safeIntegers(true).all(...params as SQLQueryBindings[]) as Row[];

  // it's an error to run nothing but comments, so there's always something
  const script: Connection['script'] = async (sql) => { db.run(`${sql}\n;SELECT 1`); };

  const run = async <T>(fn: (tx: Connection) => Promise<T>, depth: number): Promise<T> => {
    const [begin, commit, rollback] = depth === 0
      // others wait for their turn before they read what's about to change
      ? ['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK']
      : [`SAVEPOINT sp_${depth}`, `RELEASE sp_${depth}`, `ROLLBACK TO sp_${depth}; RELEASE sp_${depth}`];

    db.run(begin!);

    try {
      const result = await fn({ exec, script, transaction: inner => run(inner, depth + 1) });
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

  const settled = async (): Promise<void> => { await last; };

  return { exec, script, transaction, settled };
};

// one per database, so that all who harness it take turns at transactions
const harnessed = new WeakMap<Database, Harnessing>();

const harness = (db: Database): Connection => {
  const found = harnessed.get(db);
  if (found) return found;

  // milliseconds to wait for other processes, unless it's been told otherwise
  const { timeout } = db.query('PRAGMA busy_timeout').get() as { timeout: number };
  if (timeout === 0) db.run('PRAGMA busy_timeout = 5000');

  // readers don't wait for writers, nor writers for readers, unless it's been
  // told otherwise. It's kept in the database's file, for all who open it
  const { journal_mode } = db.query('PRAGMA journal_mode').get() as { journal_mode: string };
  if (journal_mode === 'delete') db.run('PRAGMA journal_mode = WAL');

  // sqlite has neither
  db.function('base64', { deterministic: true }, (value: Uint8Array | null) => value && Buffer.from(value).toString('base64'));
  db.function('unbase64', { deterministic: true }, (value: string | null) => value === null ? null : Buffer.from(value, 'base64'));

  const harnessing = connection(db);
  harnessed.set(db, harnessing);

  return harnessing;
};

const close = async (db: Database): Promise<void> => {
  await harnessed.get(db)?.settled();
  harnessed.delete(db);
  db.close();
};

export const client: Client<Database> = {
  placeholder: '?',
  codecs,
  harness,
  close,
};
