import { type IDatabase, from, into } from '../src/orm.js';
import { suite, users } from './orm.fixture.js';
import { expect, test } from 'bun:test';

const jane = { name: 'Jane Foster', email: 'jane.foster@example.com' };
const thor = { name: 'Thor', email: 'thor@example.com' };

const names = (db: IDatabase) => from(users).orderBy(users.name).select(users.name).all(db);

suite('transactions', (ctx) => {
  test('commit what they did, and return its result', async () => {
    const user = await ctx.db.transaction(async (tx) => users.create(tx, jane));

    expect(user.name).toBe('Jane Foster');
    expect(await names(ctx.db)).toEqual(['Jane Foster']);
  });

  test('undo what they did when it throws', async () => {
    const error = new Error('oops');

    await expect(ctx.db.transaction(async (tx) => {
      await users.create(tx, jane);
      expect(await names(tx)).toEqual(['Jane Foster']);
      throw error;
    })).rejects.toBe(error);
    expect(await names(ctx.db)).toEqual([]);
  });

  test('undo what they did when the database throws', async () => {
    await expect(ctx.db.transaction(async (tx) => {
      await users.create(tx, jane);
      await users.create(tx, jane);
    })).rejects.toThrow();
    expect(await names(ctx.db)).toEqual([]);
  });

  test('undo only the nested one that throws', async () => {
    await ctx.db.transaction(async (tx) => {
      await users.create(tx, jane);

      const nested = tx.transaction(async (inner) => {
        await users.create(inner, thor);
        throw new Error('oops');
      });

      await nested.catch(() => { });
    });

    expect(await names(ctx.db)).toEqual(['Jane Foster']);
  });

  test('undo nested ones along with the outer one', async () => {
    const outer = ctx.db.transaction(async (tx) => {
      await tx.transaction(async (inner) => users.create(inner, jane));
      throw new Error('oops');
    });

    await outer.catch(() => { });
    expect(await names(ctx.db)).toEqual([]);
  });

  test('run at the same time', async () => {
    await Promise.all([jane, thor].map(values => ctx.db.transaction(async (tx) => {
      await users.create(tx, values);
      await Bun.sleep(5);
    })));

    expect(await names(ctx.db)).toEqual(['Jane Foster', 'Thor']);
  });

  test('go on after one fails', async () => {
    await ctx.db.transaction(async () => { throw new Error('oops'); }).catch(() => { });
    await ctx.db.transaction(async (tx) => users.create(tx, jane));

    expect(await names(ctx.db)).toEqual(['Jane Foster']);
  });
});

suite('loggers', (ctx) => {
  test('are told of every statement', async () => {
    await into(users).values(jane).insert(ctx.db);
    await ctx.db.transaction(async (tx) => names(tx));

    expect(ctx.sqls).toEqual([expect.stringMatching(/^INSERT INTO "users"/), expect.stringMatching(/^SELECT "users"."name"/)]);
  });

  test('are never told of values', async () => {
    await into(users).values(jane).insert(ctx.db);

    expect(ctx.sqls.join()).not.toContain('Jane');
  });

  test('are told of errors', async () => {
    await ctx.db.exec('SELECT nope', []).catch(() => { });

    expect(ctx.errors).toEqual([expect.any(Error)]);
  });
});
