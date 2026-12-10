import { Date, DateTime, Decimal } from '@reasonable-stack/types';
import type { Client, Connection, Row } from '../database.js';
import type Database from 'better-sqlite3';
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
// manual because `Database#transaction` can't wait for async callbacks
const connection = (db: Database.Database): Harnessing => {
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

  const run = async <T>(fn: (tx: Connection) => Promise<T>, depth: number): Promise<T> => {
    const [begin, commit, rollback] = depth === 0
      // others wait for their turn before they read what's about to change
      ? ['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK']
      : [`SAVEPOINT sp_${depth}`, `RELEASE sp_${depth}`, `ROLLBACK TO sp_${depth}; RELEASE sp_${depth}`];

    db.exec(begin!);

    try {
      const result = await fn({ exec, script, transaction: inner => run(inner, depth + 1) });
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

  const settled = async (): Promise<void> => { await last; };

  return { exec, script, transaction, settled };
};

// one per database, so that all who harness it take turns at transactions
const harnessed = new WeakMap<Database.Database, Harnessing>();

const harness = (db: Database.Database): Connection => {
  const found = harnessed.get(db);
  if (found) return found;

  // milliseconds to wait for other processes, unless it's been told otherwise
  if (db.pragma('busy_timeout', { simple: true }) === 0) db.pragma('busy_timeout = 5000');

  // readers don't wait for writers, nor writers for readers, unless it's been
  // told otherwise. It's kept in the database's file, for all who open it
  if (db.pragma('journal_mode', { simple: true }) === 'delete') db.pragma('journal_mode = WAL');

  // sqlite has neither
  db.function('base64', { deterministic: true }, (value: unknown) => value === null ? null : Buffer.from(value as Uint8Array).toString('base64'));
  db.function('unbase64', { deterministic: true }, (value: unknown) => value === null ? null : Buffer.from(value as string, 'base64'));

  const harnessing = connection(db);
  harnessed.set(db, harnessing);

  return harnessing;
};

const close = async (db: Database.Database): Promise<void> => {
  await harnessed.get(db)?.settled();
  harnessed.delete(db);
  db.close();
};

export const client: Client<Database.Database> = {
  placeholder: '?',
  codecs,
  harness,
  close,
};
