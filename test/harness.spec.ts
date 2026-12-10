import { client as betterSqlite3 } from '../src/clients/better-sqlite3.js';
import { client as bunPostgres } from '../src/clients/bun-postgres.js';
import { client as bunSqlite } from '../src/clients/bun-sqlite.js';
import { dialect as postgres } from '../src/dialects/postgres.js';
import { dialect as sqlite } from '../src/dialects/sqlite.js';
import { describe, expect, test } from 'bun:test';
import { client as pg } from '../src/clients/pg.js';
import { type HarnessedDatabase, type IDatabase, defineDatabase, from, t, table } from './orm.js';
import { Date } from '@reasonable-stack/types';
import { sameType } from './orm.fixture.js';
import BetterSqlite3 from 'better-sqlite3';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { SQL } from 'bun';

const things = table('things', { id: t('id').integer().primaryKey(), on: t('on').date() });

describe('defineDatabase', () => {
  test('only harnesses connections of its client', () => {
    const rejected = () => {
      // @ts-expect-error not a pg pool
      defineDatabase({ dialect: postgres, client: pg, schema: { } }).harness(new Database(':memory:'));
      // @ts-expect-error not a bun:sqlite database
      defineDatabase({ dialect: sqlite, client: bunSqlite, schema: { } }).harness(new BetterSqlite3(':memory:'));
    };

    expect(rejected).toBeFunction();
  });
});

describe('HarnessedDatabase', () => {
  test('closes, unlike the transactions it begins', () => {
    const closes = (db: HarnessedDatabase) => db.transaction(async (tx) => {
      sameType<typeof tx, IDatabase>();
      // @ts-expect-error a transaction can't close the connection under it
      tx.close;
    });

    sameType<ReturnType<ReturnType<typeof defineDatabase>['harness']>, HarnessedDatabase>();
    expect(closes).toBeFunction();
  });
});

const SERVER = 'postgres://postgres:postgres@localhost:5432/stack_test';

// a handle of each client's, and whether it still works
const closables = [
  ['sqlite', sqlite, bunSqlite, () => new Database(':memory:'),
    async (handle: Database) => { try { handle.query('SELECT 1').get(); return true; } catch { return false; } }],
  ['better-sqlite3', sqlite, betterSqlite3, () => new BetterSqlite3(':memory:'),
    async (handle: BetterSqlite3.Database) => handle.open],
  ['postgres', postgres, bunPostgres, () => new SQL(SERVER),
    async (handle: SQL) => handle`SELECT 1`.then(() => true, () => false)],
  ['pg', postgres, pg, () => new Pool({ connectionString: SERVER }),
    async (handle: Pool) => handle.query('SELECT 1').then(() => true, () => false)],
] as const;

describe.each(closables)('close [%s]', (_, dialect, client, open, works) => {
  const harness = (handle: unknown) => defineDatabase({ dialect, client: client as typeof pg, schema: { } }).harness(handle as Pool);

  test('closes the connection it harnessed', async () => {
    const handle = open();
    const db = harness(handle);
    await db.exec('SELECT 1', []);

    await db.close();

    expect(await works(handle as never)).toBe(false);
  });

  test('lets transactions underway finish first', async () => {
    const handle = open();
    const db = harness(handle);

    const underway = db.transaction(async (tx) => {
      await Bun.sleep(20);
      return tx.exec('SELECT \'done\' AS v', []);
    });

    await Bun.sleep(5);
    await db.close();

    expect(await underway).toEqual([{ v: 'done' }]);
    expect(await works(handle as never)).toBe(false);
  });
});

describe.each([
  ['sqlite', (file = ':memory:') => new Database(file), bunSqlite],
  ['better-sqlite3', (file = ':memory:') => new BetterSqlite3(file), betterSqlite3],
] as const)('harness [%s]', (_, open, client) => {
  const busyTimeout = async (handle: never) => {
    const db = defineDatabase({ dialect: sqlite, client: client as typeof bunSqlite, schema: { } }).harness(handle);
    const [row] = await db.exec('PRAGMA busy_timeout', []);

    return Number(Object.values(row!)[0]);
  };

  test('waits for other processes, unless told otherwise', async () => {
    const waiting = open() as never;
    const told = open() as { exec: (sql: string) => void, close: () => void };
    told.exec('PRAGMA busy_timeout = 1234');

    expect(await busyTimeout(waiting)).toBe(5000);
    expect(await busyTimeout(told as never)).toBe(1234);

    (waiting as { close: () => void }).close();
    told.close();
  });

  test('writes ahead to a log, unless told otherwise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-'));
    const journal = async (handle: never) => {
      const db = defineDatabase({ dialect: sqlite, client: client as typeof bunSqlite, schema: { } }).harness(handle);
      const [row] = await db.exec('PRAGMA journal_mode', []);

      return Object.values(row!)[0];
    };

    try {
      const file = open(join(dir, 'a.db')) as { close: () => void };
      const told = open(join(dir, 'b.db')) as { exec: (sql: string) => void, close: () => void };
      const memory = open(':memory:') as { close: () => void };
      told.exec('PRAGMA journal_mode = TRUNCATE');

      expect(await journal(file as never)).toBe('wal');
      expect(await journal(told as never)).toBe('truncate');
      expect(await journal(memory as never)).toBe('memory');

      [file, told, memory].forEach(handle => handle.close());
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test('shares the turns at transactions with others that harness the same database', async () => {
    const handle = open() as never;
    const { harness, genSchemaDDL } = defineDatabase({ dialect: sqlite, client: client as typeof bunSqlite, schema: { things } });
    const [a, b] = [harness(handle), harness(handle)];
    for (const sql of genSchemaDDL()) await a.exec(sql, []);

    // each would otherwise begin a transaction inside of the other's
    await Promise.all([a, b].map((db, i) => db.transaction(async (tx) => {
      await tx.exec(`INSERT INTO things VALUES (${i}, '2024-02-29')`, []);
      await Bun.sleep(5);
    })));

    expect(await from(things).count(a)).toBe(2);
    (handle as { close: () => void }).close();
  });
});

describe('harness [pg]', () => {
  const { harness } = defineDatabase({ dialect: postgres, client: pg, schema: { } });

  test('handles errors of idle clients, unless someone else does', async () => {
    const [bare, handled] = [new Pool({ connectionString: SERVER }), new Pool({ connectionString: SERVER })];
    handled.on('error', () => { });

    harness(bare);
    harness(bare);
    harness(handled);

    expect(bare.listenerCount('error')).toBe(1);
    expect(handled.listenerCount('error')).toBe(1);
    await Promise.all([bare.end(), handled.end()]);
  });

  test('leaves alone how others read from the same pool', async () => {
    const pool = new Pool({ connectionString: SERVER });
    const db = defineDatabase({ dialect: postgres, client: pg, schema: { things } }).harness(pool);

    try {
      const [ours] = await db.exec('SELECT DATE \'2024-02-29\' AS "on"', []);
      const { rows: [theirs] } = await pool.query('SELECT DATE \'2024-02-29\' AS "on"');

      expect(pg.codecs.DATE.decode(ours!['on'], { })).toEqual(Date.from('2024-02-29'));
      expect(theirs.on).toBeInstanceOf(globalThis.Date);
    } finally {
      await pool.end();
    }
  });
});
