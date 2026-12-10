import { type HarnessedDatabase, type IDatabase, defineDatabase, t, table } from './orm.js';
import { client as bunPostgres } from '../src/clients/bun-postgres.js';
import { describe, expect, test } from 'bun:test';
import { client as pg } from '../src/clients/pg.js';
import { Date } from '@reasonable-stack/types';
import { sameType } from './orm.fixture.js';
import { Pool } from 'pg';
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

    sameType<ReturnType<ReturnType<typeof defineDatabase>['harness']>, HarnessedDatabase>();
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

describe('harness [pg]', () => {
  const { harness } = defineDatabase({ client: pg, schema: { } });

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
    const db = defineDatabase({ client: pg, schema: { things } }).harness(pool);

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
