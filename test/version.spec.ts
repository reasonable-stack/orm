import { type Task, type User, sameType, suite, tasks, users } from './orm.fixture.js';
import { columnsMappingOf, e, from, into, t, table } from './orm.js';
import { describe, expect, test } from 'bun:test';

const jane = { name: 'Jane Foster', email: 'jane.foster@example.com' };
const thor = { name: 'Thor', email: 'thor@example.com' };
const task = { payload: { kind: 'Prune' }, events: [] };

suite('row versions, when read', (ctx) => {
  test('are numbers that rows come with', async () => {
    const created = await users.create(ctx.db, jane);
    const row = await from(users).one(ctx.db);
    sameType<User['__version'], number>();

    expect(created.__version).toBe(1);
    expect(row).toEqual(created);
    expect(JSON.parse(JSON.stringify(row))).toMatchObject({ __version: 1 });
  });

  test('are selected like any other column', async () => {
    await users.create(ctx.db, jane);
    const u = users.as('u');
    const rows = await from(u).where(u.__version, '=', 1).orderBy(u.__version).select({ version: u.__version }).all(ctx.db);
    sameType<typeof rows, { version: number }[]>();

    expect(rows).toEqual([{ version: 1 }]);
    expect(await from(u).where(u.__version, '>', 1).all(ctx.db)).toEqual([]);
    expect(await from(users).select(e.max(users.__version)).one(ctx.db)).toBe(1);
  });

  test('are picked and omitted like any other column', async () => {
    await users.create(ctx.db, jane);
    const picked = await from(users).select(users.pick({ name: true, __version: true })).all(ctx.db);
    const without = await from(users).select(users.pick({ name: true })).all(ctx.db);
    const omitted = await from(users).select(users.omit({ __version: true })).all(ctx.db);
    sameType<typeof picked, Pick<User, 'name' | '__version'>[]>();
    sameType<typeof without, Pick<User, 'name'>[]>();
    sameType<typeof omitted, Omit<User, '__version'>[]>();

    expect(picked).toEqual([{ name: jane.name, __version: 1 }]);
    expect(without).toEqual([{ name: jane.name }]);
    expect(omitted[0]).not.toHaveProperty('__version');
  });

  test('are returned by every write', async () => {
    expect(await into(users).values(jane).insert(ctx.db)).toMatchObject([{ __version: 1 }]);
    expect(await from(users).update(ctx.db, { set: { name: 'Jane' }, returning: { __version: users.__version } })).toEqual([{ __version: 2 }]);
    expect(await from(users).delete(ctx.db, { returning: true })).toMatchObject([{ __version: 2 }]);
  });

  test('are joined and collected along with their rows', async () => {
    const { id } = await tasks.create(ctx.db, task);
    await tasks.create(ctx.db, { ...task, parentId: id });
    const child = tasks.as('child');
    const rows = await from(tasks).leftJoin(child, e(child.parentId, '=', tasks.id)).orderBy(child.id).select({ __version: tasks.__version, child: child.__version }).all(ctx.db);
    sameType<typeof rows, { __version: number, child: number | null }[]>();

    expect(rows).toEqual([{ __version: 1, child: 1 }, { __version: 1, child: null }]);
    expect(await from(tasks).select(e.collect({ __version: tasks.__version })).one(ctx.db)).toEqual([{ __version: 1 }, { __version: 1 }]);
    expect((await from(tasks).select(e.collect(tasks)).one(ctx.db))!.map((row: Task) => row.__version)).toEqual([1, 1]);
  });
});

suite('row versions, when written', (ctx) => {
  const versions = async () => Object.fromEntries((await from(users).all(ctx.db)).map(row => [row.name, row.__version]));

  test('start at 1, whoever inserts the row', async () => {
    await into(users).values([jane, thor]).insert(ctx.db);
    await ctx.db.exec('INSERT INTO samples DEFAULT VALUES', []);

    expect(await versions()).toEqual({ 'Jane Foster': 1, 'Thor': 1 });
    expect((await ctx.db.exec('SELECT __version FROM samples', []))[0]!['__version']).toBe(1);
  });

  test('start over when a row that was read is inserted again', async () => {
    await users.create(ctx.db, jane);
    const [row] = await from(users).update(ctx.db, { inc: { logins: 1 } });
    await from(users).delete(ctx.db);

    expect(row!.__version).toBe(2);
    expect(await into(users).values(row!).insert(ctx.db)).toEqual([{ ...row!, __version: 1 }]);
  });

  test('go up by one with each update, whatever it changes', async () => {
    const { id } = await tasks.create(ctx.db, task);
    const event = tasks.events.parse({ kind: 'Started' });
    const query = from(tasks).where(tasks.id, '=', id);

    expect(await query.update(ctx.db, { set: { status: 'running' } })).toMatchObject([{ __version: 2 }]);
    expect(await query.update(ctx.db, { inc: { attempts: 5 } })).toMatchObject([{ __version: 3 }]);
    expect(await query.update(ctx.db, { push: { events: event } })).toMatchObject([{ __version: 4 }]);
    expect(await query.update(ctx.db, { set: { status: 'failed' }, inc: { attempts: 1 }, push: { events: event } })).toMatchObject([{ __version: 5 }]);
    // the status it already has
    expect(await query.update(ctx.db, { set: { status: 'failed' } })).toMatchObject([{ __version: 6 }]);
  });

  test('go up only for the rows that match', async () => {
    await into(users).values([jane, thor]).insert(ctx.db);
    const u = users.as('u');
    await from(u).where(u.name, '=', 'Thor').update(ctx.db, { inc: { logins: 1 } });

    expect(await versions()).toEqual({ 'Jane Foster': 1, 'Thor': 2 });
  });

  test('stay as they are when there\'s nothing to update', async () => {
    await users.create(ctx.db, jane);
    await expect(from(users).update(ctx.db, { })).rejects.toThrow('Nothing to update');

    expect(await versions()).toEqual({ 'Jane Foster': 1 });
  });

  test('count every one of the updates made at once', async () => {
    await users.create(ctx.db, jane);
    await Promise.all(Array.from({ length: 10 }, () => from(users).update(ctx.db, { set: { role: 'admin' } })));

    expect(await versions()).toEqual({ 'Jane Foster': 11 });
  });

  test('go up for rows that inserts conflict with', async () => {
    const upsert = (name: string) => into(users).values({ ...jane, name }).insert(ctx.db, { conflict: { on: ['email'], do: { replace: ['name'] } } });

    expect(await upsert('Jane')).toMatchObject([{ name: 'Jane', __version: 1 }]);
    expect(await upsert('Jane F.')).toMatchObject([{ name: 'Jane F.', __version: 2 }]);
    expect(await users.create(ctx.db, jane, { conflict: { on: ['email'], do: { inc: { logins: 1 } } } })).toMatchObject({ logins: 1, __version: 3 });

    await into(users).values(jane).insert(ctx.db, { conflict: { on: ['email'], do: 'nothing' } });
    expect(await versions()).toEqual({ 'Jane F.': 3 });
  });

  test('are never given', async () => {
    const given = { ...jane, __version: 7 };
    const conflicting = (change: object) => into(users).values(jane).insert(ctx.db, { conflict: { on: ['email'], do: change } });

    expect(await into(users).values(given).insert(ctx.db)).toMatchObject([{ __version: 1 }]);
    ctx.sqls.length = 0;

    await expect(from(users).update(ctx.db, { set: { __version: 7 } as never })).rejects.toThrow('Unrecognized key');
    await expect(from(users).update(ctx.db, { inc: { __version: 7 } as never })).rejects.toThrow('"__version" isn\'t a numeric column');
    await expect(conflicting({ set: { __version: 7 } })).rejects.toThrow('Unrecognized key');
    await expect(conflicting({ inc: { __version: 7 } })).rejects.toThrow('"__version" isn\'t a numeric column');
    await expect(conflicting({ replace: ['__version'] })).rejects.toThrow('"__version" isn\'t a column');
    expect(ctx.sqls).toEqual([]);
    expect(await versions()).toEqual({ 'Jane Foster': 1 });
  });

  test('don\'t typecheck when given', () => {
    const rejected = () => {
      // @ts-expect-error read-only
      into(users).values({ ...jane, __version: 1 });
      // @ts-expect-error read-only
      users.create(ctx.db, { ...jane, __version: 1 });
      // @ts-expect-error read-only
      from(users).update(ctx.db, { set: { __version: 1 } });
      // @ts-expect-error read-only
      from(users).update(ctx.db, { inc: { __version: 1 } });
      // @ts-expect-error read-only
      into(users).values(jane).insert(ctx.db, { conflict: { on: ['email'], do: { set: { __version: 1 } } } });
      // @ts-expect-error read-only
      into(users).values(jane).insert(ctx.db, { conflict: { on: ['email'], do: { inc: { __version: 1 } } } });
      // @ts-expect-error read-only
      into(users).values(jane).insert(ctx.db, { conflict: { on: ['email'], do: { replace: ['__version'] } } });
      // @ts-expect-error never unique
      into(users).values(jane).insert(ctx.db, { conflict: { on: ['__version'], do: 'nothing' } });
    };

    expect(rejected).toBeFunction();
  });
});

suite('row versions, as optimistic locks', (ctx) => {
  const reading = ({ id, __version }: User) => from(users).where(users.id, '=', id).where(users.__version, '=', __version);

  test('let a single one of the updates made at once through', async () => {
    const user = await users.create(ctx.db, jane);
    const results = await Promise.all(Array.from({ length: 10 }, () => reading(user).update(ctx.db, { inc: { logins: 1 } })));

    expect(results.filter(rows => rows.length === 1)).toHaveLength(1);
    expect(results.filter(rows => rows.length === 0)).toHaveLength(9);
    expect(await from(users).one(ctx.db)).toMatchObject({ logins: 1, __version: 2 });
  });

  test('let updates through again once the row is read again', async () => {
    const stale = await users.create(ctx.db, jane);
    const [fresh] = await reading(stale).update(ctx.db, { set: { name: 'Jane' } });

    expect(await reading(stale).update(ctx.db, { set: { name: 'Thor' } })).toEqual([]);
    expect(await reading(fresh!).update(ctx.db, { set: { name: 'Jane F.' } })).toMatchObject([{ name: 'Jane F.', __version: 3 }]);
  });

  test('keep rows that changed from being deleted', async () => {
    const stale = await users.create(ctx.db, jane);
    const [fresh] = await from(users).update(ctx.db, { inc: { logins: 1 } });

    expect(await reading(stale).delete(ctx.db, { returning: true })).toEqual([]);
    expect(await reading(fresh!).delete(ctx.db, { returning: true })).toEqual([fresh!]);
  });
});

describe('row versions, in tables', () => {
  const things = table('things', { id: t('id').integer().primaryKey() });

  test('are part of rows, but not of what\'s written', () => {
    const written = things.schema().parse({ id: 1, __version: 1 });
    sameType<typeof things.infer, { id: number, __version: number }>();
    sameType<typeof written, { id: number }>();

    expect(written).toEqual({ id: 1 });
    expect(things.validate({ id: 1, __version: 1 })).toBe(true);
    expect(things.validate({ id: 1 })).toBe(false);
    expect(things.pick({ id: true }).validate({ id: 1 })).toBe(true);
  });

  test('are the last of the columns', () => {
    expect(Object.keys(things)).toEqual(['id', '__version']);
    expect(columnsMappingOf(things)).toEqual({ id: 'id', __version: '__version' });
  });

  test('keep others from being called the same', () => {
    expect(() => table('things', { __version: t('version').integer() } as never)).toThrow('"__version" is reserved');
    expect(() => table('things', { version: t('__version').integer() })).toThrow('"version" is named "__version", which tables keep the versions of their rows in');
    expect(() => table('things', { doc: t('doc').embedsOne({ __version: t('__version').integer() }) })).not.toThrow();
  });
});
