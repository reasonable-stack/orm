import { type Task, type User, sameType, samples, suite, tasks, users } from './orm.fixture.js';
import { e, from, into, t, table } from './orm.js';
import { DateTime } from '@reasonable-stack/types';
import { randomUUIDv7 } from 'node:crypto';
import { expect, test } from 'bun:test';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const task = {
  status: 'scheduled' as const,
  payload: { kind: 'Prune' },
  events: [{ kind: 'Scheduled' }],
};

const jane = { name: 'Jane Foster', email: 'jane.foster@example.com' };

suite('into', (ctx) => {
  // a0
  test('inserts rows and returns them', async () => {
    const rows = await into(tasks).values(task).values([task, task]).insert(ctx.db);
    sameType<typeof rows, Task[]>();

    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({
      id: expect.stringMatching(UUID_V7),
      parentId: null,
      status: 'scheduled',
      payload: { kind: 'Prune', params: { } },
      attempts: 0,
      maxAttempts: 3,
      events: [{ id: expect.stringMatching(UUID_V7), kind: 'Scheduled', data: { }, happenedAt: expect.any(DateTime) }],
      idempotencyKey: null,
      createdAt: expect.any(DateTime),
      updatedAt: expect.any(DateTime),
      scheduledTo: expect.any(DateTime),
      lastAttemptedAt: null,
      __version: 1,
    });
    expect(await from(tasks).orderBy(tasks.id).all(ctx.db)).toEqual(rows);
  });

  // a1
  test('returns whole rows when told to', async () => {
    const rows = await into(tasks).values(task).values([task, task]).insert(ctx.db, { returning: true });
    sameType<typeof rows, Task[]>();

    expect(rows).toEqual(await from(tasks).orderBy(tasks.id).all(ctx.db));
  });

  // a2
  test('returns a projection', async () => {
    const rows = await into(tasks).values(task).values([task, task]).insert(ctx.db, { returning: { id: tasks.id, parentId: tasks.parentId } });
    sameType<typeof rows, Pick<Task, 'id' | 'parentId'>[]>();

    expect(rows).toEqual(Array.from({ length: 3 }, () => ({ id: expect.stringMatching(UUID_V7), parentId: null })));
  });

  // a3
  test('returns picked columns', async () => {
    const rows = await into(tasks).values(task).values([task, task]).insert(ctx.db, { returning: tasks.pick({ id: true, parentId: true }) });
    sameType<typeof rows, Pick<Task, 'id' | 'parentId'>[]>();

    expect(rows).toEqual(Array.from({ length: 3 }, () => ({ id: expect.stringMatching(UUID_V7), parentId: null })));
  });

  // a4
  test('returns nothing when told to', async () => {
    const rows = await into(tasks).values(task).values([task, task]).insert(ctx.db, { returning: false });
    sameType<typeof rows, undefined>();

    expect(rows).toBeUndefined();
    expect(await from(tasks).count(ctx.db)).toBe(3);
    expect(ctx.sqls[0]).not.toContain('RETURNING');
  });

  test('returns under the projection\'s own keys', async () => {
    const rows = await into(tasks).values(task).insert(ctx.db, { returning: { key: tasks.id, kind: tasks.payload.kind } });
    sameType<typeof rows, { key: string, kind: string }[]>();

    expect(rows).toEqual([{ key: expect.stringMatching(UUID_V7), kind: 'Prune' }]);
  });

  test('inserts nothing given nothing', async () => {
    expect(await into(tasks).insert(ctx.db)).toEqual([]);
    expect(await into(tasks).values([]).insert(ctx.db)).toEqual([]);
    expect(await into(tasks).values([]).insert(ctx.db, { returning: false })).toBeUndefined();
    expect(ctx.sqls).toEqual([]);
  });

  test('doesn\'t change the builder it\'s called on', async () => {
    const base = into(tasks).values(task);
    base.values(task);

    expect(await base.insert(ctx.db)).toHaveLength(1);
  });

  test('generates values for each row', async () => {
    const rows = await into(tasks).values([task, task, task]).insert(ctx.db);

    expect(new Set(rows.map(row => row.id)).size).toBe(3);
    expect(new Set(rows.map(row => row.events[0]!.id)).size).toBe(3);
  });

  test('takes generated values when given', async () => {
    const id = randomUUIDv7();
    const createdAt = DateTime.from('2020-01-01T00:00:00Z');
    const [row] = await into(tasks).values({ ...task, id, createdAt }).insert(ctx.db);

    expect(row).toMatchObject({ id, createdAt });
  });

  test('takes rows it returned', async () => {
    const [row] = await into(tasks).values(task).insert(ctx.db);
    await from(tasks).where(tasks.id, '=', row!.id).delete(ctx.db);

    expect(await into(tasks).values(row!).insert(ctx.db)).toEqual([row!]);
  });

  test('stores embedded fields under their column names', async () => {
    await into(tasks).values(task).insert(ctx.db);
    const [row] = await ctx.db.exec('SELECT events FROM tasks', []);
    const events = typeof row!['events'] === 'string' ? JSON.parse(row!['events']) : row!['events'];

    expect(Object.keys(events[0]).toSorted()).toEqual(['data', 'happened_at', 'id', 'kind']);
  });

  test('keeps invalid values from the database', async () => {
    await expect(into(users).values({ ...jane, email: 'nope' }).insert(ctx.db)).rejects.toThrow();
    await expect(into(users).values([jane, { ...jane, role: 'nope' as 'user' }]).insert(ctx.db)).rejects.toThrow();
    expect(ctx.sqls).toEqual([]);
  });

  test('takes any text', async () => {
    const name = `Robert'); DROP TABLE "users"; --`;
    const [user] = await into(users).values({ ...jane, name }).insert(ctx.db);

    expect(user!.name).toBe(name);
  });

  test('takes any name', async () => {
    const weird = table('we"ird ta\'ble', { key: t('sel"ect $1 ?1').string(), doc: t('doc').embedsOne({ key: t('$it\'s "a" \\key').string() }) });
    await ctx.db.exec('DROP TABLE IF EXISTS "we""ird ta\'ble"', []);
    await ctx.db.exec(`CREATE TABLE "we""ird ta'ble" ("sel""ect $1 ?1" TEXT, doc JSONB, __version INTEGER NOT NULL DEFAULT 1)`, []);

    expect(await into(weird).values({ key: 'a', doc: { key: 'b' } }).insert(ctx.db)).toEqual([{ key: 'a', doc: { key: 'b' }, __version: 1 }]);
    expect(await from(weird).where(weird.key, '=', 'a').select(weird.doc).all(ctx.db)).toEqual([{ key: 'b' }]);
    expect(await from(weird).where(weird.doc.key, '=', 'b').select({ 'it\'s "a" key': weird.doc.key }).all(ctx.db)).toEqual([{ 'it\'s "a" key': 'b' }]);
    expect(await from(weird).select(e.collect({ 'it\'s "a" key': weird.doc.key })).all(ctx.db)).toEqual([[{ 'it\'s "a" key': 'b' }]]);
    await ctx.db.exec('DROP TABLE "we""ird ta\'ble"', []);
  });

  test('refuses autoincrement values for only some rows', async () => {
    await expect(into(samples).values([{ id: 1 }, { }]).insert(ctx.db)).rejects.toThrow('"id"');
  });

  test('refuses a narrowed table', () => {
    expect(() => into(users.pick({ name: true, email: true }))).toThrow('whole table');
  });

  test('only typechecks what the table takes', () => {
    const rejected = () => {
      // @ts-expect-error missing columns
      into(users).values({ name: 'Jane Foster' });
      // @ts-expect-error not a value of the enum
      into(users).values({ ...jane, role: 'nope' });
      // @ts-expect-error not a column
      into(users).values({ ...jane, nope: true });
      // @ts-expect-error not nullable
      into(users).values({ ...jane, logins: null });
      // @ts-expect-error a column of another table
      into(users).values(jane).insert(ctx.db, { returning: { id: tasks.id } });
      // @ts-expect-error not a column
      into(users).values(jane).insert(ctx.db, { conflict: { on: ['nope'], do: 'nothing' } });
      // @ts-expect-error not a column
      into(users).values(jane).insert(ctx.db, { conflict: { on: ['email'], do: { replace: ['nope'] } } });
    };

    expect(rejected).toBeFunction();
  });
});

suite('into, on conflict', (ctx) => {
  // b0
  test('throws', async () => {
    const rows = await into(users).values(jane).insert(ctx.db, { conflict: { on: ['email'], do: 'throw' } });
    sameType<typeof rows, User[]>();

    expect(rows).toHaveLength(1);
    await expect(into(users).values(jane).insert(ctx.db, { conflict: { on: ['email'], do: 'throw' } })).rejects.toThrow();
  });

  test('throws by default', async () => {
    await into(users).values(jane).insert(ctx.db);

    await expect(into(users).values(jane).insert(ctx.db)).rejects.toThrow();
  });

  // b1
  test('does nothing', async () => {
    const first = await into(users).values(jane).insert(ctx.db, { conflict: { on: ['email'], do: 'nothing' } });
    const second = await into(users).values({ ...jane, name: 'Thor' }).insert(ctx.db, { conflict: { on: ['email'], do: 'nothing' } });
    sameType<typeof second, User[]>();

    expect(second).toEqual([]);
    expect(await from(users).all(ctx.db)).toEqual(first);
  });

  // b2
  test('updates', async () => {
    const [before] = await into(users).values({ ...jane, logins: 5 }).insert(ctx.db);
    await Bun.sleep(5);

    const rows = await into(users)
      .values({ name: 'Thor', email: jane.email, role: 'user' })
      .insert(ctx.db, {
        conflict: {
          on: ['email'],
          do: {
            set: { role: 'admin' },
            inc: { logins: 1 },
            replace: ['name', 'createdAt'],
          },
        },
      });
    sameType<typeof rows, User[]>();

    expect(rows).toEqual([{
      ...before!,
      name: 'Thor',
      role: 'admin',
      logins: 6,
      createdAt: expect.any(DateTime),
      updatedAt: expect.any(DateTime),
      __version: 2,
    }]);
    expect(rows[0]!.createdAt.compare(before!.createdAt)).toBe(1);
    expect(rows[0]!.updatedAt.compare(before!.updatedAt)).toBe(1);
  });

  test('inserts what it would otherwise update', async () => {
    const rows = await into(users).values(jane).insert(ctx.db, { conflict: { on: ['email'], do: { set: { role: 'admin' } } } });

    expect(rows).toMatchObject([{ ...jane, role: 'user' }]);
  });

  test('takes a partial index', async () => {
    const values = { ...task, idempotencyKey: 'a' };
    const conflict = { on: ['idempotencyKey' as const], do: 'nothing' as const };

    const [first] = await into(tasks).values(values).insert(ctx.db, { conflict });
    expect(await into(tasks).values(values).insert(ctx.db, { conflict })).toEqual([]);
    expect(await into(tasks).values({ ...values, idempotencyKey: 'b' }).insert(ctx.db, { conflict })).toHaveLength(1);

    const updated = await into(tasks).values(values).insert(ctx.db, { conflict: { on: ['idempotencyKey'], do: { inc: { attempts: 1 } } } });
    expect(updated).toMatchObject([{ id: first!.id, attempts: 1 }]);
  });

  test('leaves alone rows a partial index does', async () => {
    const conflict = { on: ['idempotencyKey' as const], do: 'nothing' as const };

    expect(await into(tasks).values([task, task]).insert(ctx.db, { conflict })).toHaveLength(2);
  });

  test('prefers a whole index over a partial one', async () => {
    const things = table('things', { id: t('id').integer().primaryKey(), key: t('key').string().unique(), n: t('n').integer(), m: t('m').integer() }, {
      indexes: [
        { columns: ['id'], unique: true, where: 'id > 10' },
        { columns: ['key'], unique: true, where: 'id > 10' },
        { columns: ['n', 'm'], unique: true, where: 'id > 10' },
        { columns: ['n', 'm'], unique: true },
        { columns: ['m'], where: 'id > 10' },
        { columns: ['m'], unique: true, where: 'id > 20' },
      ],
    });
    const conflicting = async (on: ('id' | 'key' | 'm' | 'n')[]) => {
      await into(things).values({ id: 1, key: 'a', n: 1, m: 1 }).insert(ctx.db, { conflict: { on, do: 'nothing' } }).catch(() => { });

      return /ON CONFLICT (.{1,}) DO/.exec(ctx.sqls.at(-1)!)![1];
    };

    expect(await conflicting(['id'])).toBe('("id")');
    expect(await conflicting(['key'])).toBe('("key")');
    expect(await conflicting(['m', 'n'])).toBe('("m", "n")');
    expect(await conflicting(['m'])).toBe('("m") WHERE id > 20');
  });

  test('refuses to change the same column twice', async () => {
    await expect(into(users).values(jane).insert(ctx.db, {
      conflict: { on: ['email'], do: { set: { logins: 1 }, inc: { logins: 1 } } },
    })).rejects.toThrow('"logins"');
  });
});

suite('Table#create', (ctx) => {
  test('inserts a row and returns it', async () => {
    const created = await tasks.create(ctx.db, task);
    sameType<typeof created, Task>();

    expect(created).toMatchObject({ status: 'scheduled', payload: { kind: 'Prune', params: { } } });
    expect(await from(tasks).all(ctx.db)).toEqual([created]);
  });

  test('returns rows that validate', async () => {
    const created: unknown = await tasks.create(ctx.db, task);

    expect(tasks.validate(created)).toBe(true);
    expect(users.validate(await users.create(ctx.db, { ...jane, auth: { kind: 'local', local: { passwordHash: 'x' } } }))).toBe(true);
  });

  // user0, user1
  test('updates the row it conflicts with', async () => {
    const user0 = await users.create(ctx.db, { ...jane, role: 'user' });
    const user1 = await users.create(ctx.db, { ...jane, role: 'admin' }, { conflict: { on: ['email'], do: { replace: ['name', 'role'] } } });
    sameType<typeof user1, User>();

    expect(user1).toEqual({ ...user0, role: 'admin', updatedAt: user1.updatedAt, __version: 2 });
  });

  test('always has a row to return', () => {
    const rejected = () => {
      // @ts-expect-error there might be no row to return
      users.create(ctx.db, jane, { conflict: { on: ['email'], do: 'nothing' } });
    };

    expect(rejected).toBeFunction();
  });

  test('throws given missing or invalid fields', async () => {
    await expect(users.create(ctx.db, { name: 'Jane' } as never)).rejects.toThrow();
    await expect(users.create(ctx.db, { ...jane, email: 'nope' })).rejects.toThrow();
  });
});
