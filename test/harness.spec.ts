import { type HarnessedDatabase, type IDatabase, defineDatabase, t, table } from './orm.js';
import { client as bunPostgres } from '../src/clients/bun-postgres.js';
import { afterAll, describe, expect, test } from 'bun:test';
import { client as pg } from '../src/clients/pg.js';
import { Date } from '@reasonable-stack/types';
import { sameType } from './orm.fixture.js';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { SQL } from 'bun';

const SERVER = 'postgres://postgres:postgres@localhost:5432/stack_test';

const things = table('things', { id: t('id').integer().primaryKey(), on: t('on').date() });

describe('defineDatabase', () => {
  test('only harnesses connections of its client', () => {
    const rejected = () => {
      // @ts-expect-error not a pg pool
      defineDatabase({ client: pg, schema: { } }).harness(new SQL(SERVER));
      // @ts-expect-error not a Bun SQL
      defineDatabase({ client: bunPostgres, schema: { } }).harness(new Pool({ connectionString: SERVER }));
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

    sameType<ReturnType<ReturnType<typeof defineDatabase>['harness']>, Promise<HarnessedDatabase>>();
    expect(closes).toBeFunction();
  });
});


// a handle of each client's, and whether it still works
const closables = [
  ['postgres', bunPostgres, () => new SQL(SERVER),
    async (handle: SQL) => handle`SELECT 1`.then(() => true, () => false)],
  ['pg', pg, () => new Pool({ connectionString: SERVER }),
    async (handle: Pool) => handle.query('SELECT 1').then(() => true, () => false)],
] as const;

describe.each(closables)('close [%s]', (_, client, open, works) => {
  const harness = (handle: unknown) => defineDatabase({ client: client as typeof pg, schema: { } }).harness(handle as Pool);

  test('closes the connection it harnessed', async () => {
    const handle = open();
    const db = await harness(handle);
    await db.exec('SELECT 1', []);

    await db.close();

    expect(await works(handle as never)).toBe(false);
  });

  test('lets transactions underway finish first', async () => {
    const handle = open();
    const db = await harness(handle);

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

// a handle of each client's, to a database of any name
const openers = [
  ['postgres', bunPostgres, (url: string) => new SQL(url)],
  ['pg', pg, (url: string) => new Pool({ connectionString: url })],
] as const;

const HOST = 'localhost:5432';
const ROLE = 'stack_test_nocreatedb';

const admin = async (statement: string) => {
  const sql = new SQL(`postgres://postgres:postgres@${HOST}/postgres`, { max: 1 });

  try {
    await sql.unsafe(statement);
  } finally {
    await sql.close();
  }
};

const missing = () => `stack_test_${randomUUID().replaceAll('-', '')}`;

describe.each(openers)('harness [%s]', (_, client, open) => {
  const harness = (url: string) => defineDatabase({ client: client as typeof pg, schema: { } }).harness(open(url) as Pool);
  const made: string[] = [];

  const name = () => {
    const database = missing();
    made.push(database);

    return database;
  };

  afterAll(async () => {
    for (const database of made) await admin(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  });

  test('creates the database when the server has none by its name', async () => {
    const database = name();
    const db = await harness(`postgres://postgres:postgres@${HOST}/${database}`);

    try {
      expect(await db.exec('SELECT current_database() AS name', [])).toEqual([{ name: database }]);
    } finally {
      await db.close();
    }
  });

  test('sets the database it creates as pg_dump sets its sessions, but for the search_path', async () => {
    const db = await harness(`postgres://postgres:postgres@${HOST}/${name()}`);

    try {
      const settings = await db.exec(`
        SELECT unnest(setconfig) AS setting
          FROM pg_db_role_setting
         WHERE setrole = 0 AND setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
         ORDER BY 1`, []);

      expect(settings.map(row => row['setting'])).toEqual([
        'check_function_bodies=false',
        'client_encoding=UTF8',
        'client_min_messages=warning',
        'idle_in_transaction_session_timeout=0',
        'lock_timeout=0',
        'row_security=off',
        'standard_conforming_strings=on',
        'statement_timeout=0',
        'xmloption=content',
      ]);
    } finally {
      await db.close();
    }
  });

  test('creates it once, when it\'s harnessed many times at once', async () => {
    const url = `postgres://postgres:postgres@${HOST}/${name()}`;
    const dbs = await Promise.all([harness(url), harness(url), harness(url)]);

    await Promise.all(dbs.map(db => db.close()));
  });

  test('tells why it couldn\'t create it', async () => {
    await admin(`DROP ROLE IF EXISTS ${ROLE}`);
    await admin(`CREATE ROLE ${ROLE} LOGIN PASSWORD 'secret' NOCREATEDB`);

    try {
      const database = missing();
      const harnessed = harness(`postgres://${ROLE}:secret@${HOST}/${database}`);

      await expect(harnessed).rejects.toThrow(`database "${database}" does not exist, and it couldn't be created: permission denied to create database`);
    } finally {
      await admin(`DROP ROLE ${ROLE}`);
    }
  });

  test('fails when it can\'t reach the server', async () => {
    await expect(harness(`postgres://postgres:postgres@localhost:1/${missing()}`)).rejects.toThrow();
  });
});

describe('harness [pg]', () => {
  const { harness } = defineDatabase({ client: pg, schema: { } });

  test('handles errors of idle clients, unless someone else does', async () => {
    const [bare, handled] = [new Pool({ connectionString: SERVER }), new Pool({ connectionString: SERVER })];
    handled.on('error', () => { });

    await harness(bare);
    await harness(bare);
    await harness(handled);

    expect(bare.listenerCount('error')).toBe(1);
    expect(handled.listenerCount('error')).toBe(1);
    await Promise.all([bare.end(), handled.end()]);
  });

  test('leaves alone how others read from the same pool', async () => {
    const pool = new Pool({ connectionString: SERVER });
    const db = await defineDatabase({ client: pg, schema: { things } }).harness(pool);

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
