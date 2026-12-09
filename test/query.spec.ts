import { type Task, sameType, samples, suite, tasks, users } from './orm.fixture.js';
import { DateTime, Decimal, Duration, now } from '@reasonable-stack/types';
import { beforeEach, expect, test } from 'bun:test';
import { e, from, into } from '../src/orm.js';

const kinds = (rows: Task[]) => rows.map(row => row.payload.kind).toSorted();

// three tasks are due, one is scheduled for tomorrow and one is running
const seed = (ctx: Parameters<Parameters<typeof suite>[1]>[0]) => beforeEach(async () => {
  await into(tasks).values([
    { payload: { kind: 'Prune' }, events: [], scheduledTo: now().sub(Duration.minutes(3)) },
    { payload: { kind: 'Purge' }, events: [], scheduledTo: now().sub(Duration.minutes(1)), attempts: 1 },
    { payload: { kind: 'Email' }, events: [], scheduledTo: now().sub(Duration.minutes(2)), attempts: 2 },
    { payload: { kind: 'Later' }, events: [], scheduledTo: now().add(Duration.days(1)) },
    { payload: { kind: 'Doing' }, events: [], scheduledTo: now().sub(Duration.minutes(4)), status: 'running' },
  ]).insert(ctx.db);

  ctx.sqls.length = 0;
});

const due = () => from(tasks)
  .where(tasks.status, '=', 'scheduled')
  .where(tasks.scheduledTo, '<=', now());

suite('from().update', (ctx) => {
  seed(ctx);

  // c0
  test('sets, increments and pushes', async () => {
    const event = tasks.events.parse({ kind: 'Scheduled' });
    const rows = await due().update(ctx.db, {
      set: { status: 'running' },
      inc: { attempts: 1 },
      push: { events: event },
    });
    sameType<typeof rows, Task[]>();

    expect(kinds(rows)).toEqual(['Email', 'Prune', 'Purge']);
    expect(rows.map(row => row.attempts).toSorted()).toEqual([1, 2, 3]);
    expect(rows.map(row => row.events)).toEqual([[event], [event], [event]]);
    expect(await from(tasks).where(tasks.status, '=', 'running').count(ctx.db)).toBe(4);
  });

  // c1
  test('returns whole rows when told to', async () => {
    const rows = await due().update(ctx.db, { set: { status: 'running' }, inc: { attempts: 1 }, returning: true });
    sameType<typeof rows, Task[]>();

    expect(rows).toHaveLength(3);
  });

  // c2
  test('returns a projection', async () => {
    const rows = await due().update(ctx.db, { set: { status: 'running' }, inc: { attempts: 1 }, returning: { id: tasks.id, status: tasks.status } });
    sameType<typeof rows, Pick<Task, 'id' | 'status'>[]>();

    expect(rows).toEqual(Array.from({ length: 3 }, () => ({ id: expect.any(String), status: 'running' })));
  });

  // c3
  test('returns picked columns', async () => {
    const rows = await due().update(ctx.db, { set: { status: 'running' }, inc: { attempts: 1 }, returning: tasks.pick({ id: true, status: true }) });
    sameType<typeof rows, Pick<Task, 'id' | 'status'>[]>();

    expect(rows).toEqual(Array.from({ length: 3 }, () => ({ id: expect.any(String), status: 'running' })));
  });

  // c4
  test('returns nothing when told to', async () => {
    const rows = await due().update(ctx.db, { set: { status: 'running' }, inc: { attempts: 1 }, returning: false });
    sameType<typeof rows, undefined>();

    expect(rows).toBeUndefined();
    expect(await from(tasks).where(tasks.status, '=', 'running').count(ctx.db)).toBe(4);
  });

  test('pushes after what\'s already there', async () => {
    const [a, b] = [tasks.events.parse({ kind: 'A' }), tasks.events.parse({ kind: 'B', data: { it: 'is "quoted"' } })];
    await due().update(ctx.db, { push: { events: a } });
    const rows = await due().update(ctx.db, { push: { events: b } });

    expect(rows[0]!.events).toEqual([a, b]);
  });

  test('pushes onto null', async () => {
    await into(samples).values({ }).insert(ctx.db);
    const [row] = await from(samples).update(ctx.db, { push: { list: { integer: 1 } } });

    expect(row!.list).toMatchObject([{ integer: 1 }]);
  });

  test('increments exactly', async () => {
    await into(samples).values({ decimal: '0.10', bigint: 9007199254740993n }).insert(ctx.db);
    const [row] = await from(samples).update(ctx.db, { inc: { decimal: Decimal.from('0.20'), bigint: 2n } });

    expect(String(row!.decimal)).toBe('0.30');
    expect(row!.bigint).toBe(9007199254740995n);
  });

  test('sets null', async () => {
    const [row] = await due().update(ctx.db, { set: { lastAttemptedAt: now() } });
    expect(row!.lastAttemptedAt).toBeInstanceOf(DateTime);

    const [cleared] = await due().update(ctx.db, { set: { lastAttemptedAt: null } });
    expect(cleared!.lastAttemptedAt).toBeNull();
  });

  test('generates values on update, but not on insert only', async () => {
    const before = await from(tasks).where(tasks.payload.kind, '=', 'Prune').one(ctx.db);
    await Bun.sleep(5);
    const [after] = await from(tasks).where(tasks.payload.kind, '=', 'Prune').update(ctx.db, { set: { attempts: 1 } });

    expect(after!.updatedAt.compare(before!.updatedAt)).toBe(1);
    expect(after!.createdAt).toEqual(before!.createdAt);
    expect(after!.id).toBe(before!.id);
  });

  test('keeps a value given for a generated column', async () => {
    const updatedAt = DateTime.from('2020-01-01T00:00:00Z');
    const [row] = await due().update(ctx.db, { set: { updatedAt } });

    expect(row!.updatedAt).toEqual(updatedAt);
  });

  test('leaves defaults alone', async () => {
    const rows = await from(tasks).where(tasks.payload.kind, '=', 'Email').update(ctx.db, { set: { status: 'failed' } });

    expect(rows[0]!.attempts).toBe(2);
  });

  test('updates a table under an alias', async () => {
    const job = tasks.as('job');
    const rows = await from(job).where(job.payload.kind, '=', 'Email').update(ctx.db, { inc: { attempts: 1 }, returning: { attempts: job.attempts } });

    expect(rows).toEqual([{ attempts: 3 }]);
  });

  test('refuses to update nothing', async () => {
    await expect(due().update(ctx.db, { })).rejects.toThrow('Nothing to update');
    await expect(due().update(ctx.db, { set: { status: undefined } })).rejects.toThrow('Nothing to update');
  });

  test('keeps invalid values from the database', async () => {
    await expect(due().update(ctx.db, { set: { status: 'nope' as 'running' } })).rejects.toThrow();
    await expect(due().update(ctx.db, { set: { attempts: -1 } })).rejects.toThrow();
    await expect(due().update(ctx.db, { set: { nope: 1 } as never })).rejects.toThrow('nope');
    await expect(due().update(ctx.db, { inc: { attempts: Number.NaN } })).rejects.toThrow('attempts');
    await expect(due().update(ctx.db, { inc: { status: 1 } as never })).rejects.toThrow('status');
    await expect(due().update(ctx.db, { push: { events: { } } as never })).rejects.toThrow();
    await expect(due().update(ctx.db, { push: { status: 'x' } as never })).rejects.toThrow('status');
    expect(ctx.sqls).toEqual([]);
  });

  test('refuses what an update can\'t do', async () => {
    const set = { set: { status: 'running' } } as const;

    await expect(due().limit(1).update(ctx.db, set)).rejects.toThrow('Cannot update');
    await expect(due().orderBy(tasks.id).update(ctx.db, set)).rejects.toThrow('Cannot update');
    await expect(due().select(tasks.id).update(ctx.db, set)).rejects.toThrow('Cannot update');
    expect(ctx.sqls).toEqual([]);
  });

  test('only typechecks what the table takes', () => {
    const rejected = () => {
      // @ts-expect-error not a value of the enum
      due().update(ctx.db, { set: { status: 'nope' } });
      // @ts-expect-error not a column
      due().update(ctx.db, { set: { nope: 1 } });
      // @ts-expect-error primary keys don't change
      due().update(ctx.db, { set: { id: 'x' } });
      // @ts-expect-error not a number
      due().update(ctx.db, { inc: { status: 1 } });
      // @ts-expect-error not a list
      due().update(ctx.db, { push: { payload: { kind: 'x' } } });
      // @ts-expect-error not an event
      due().update(ctx.db, { push: { events: { nope: 'x' } } });
    };

    expect(rejected).toBeFunction();
  });
});

suite('from().delete', (ctx) => {
  seed(ctx);

  // d0
  test('deletes rows', async () => {
    const rows = await due().delete(ctx.db);
    sameType<typeof rows, undefined>();

    expect(rows).toBeUndefined();
    expect(kinds(await from(tasks).all(ctx.db))).toEqual(['Doing', 'Later']);
  });

  // d1
  test('returns nothing when told to', async () => {
    const rows = await due().delete(ctx.db, { returning: false });
    sameType<typeof rows, undefined>();

    expect(rows).toBeUndefined();
    expect(await from(tasks).count(ctx.db)).toBe(2);
  });

  // d2
  test('returns whole rows', async () => {
    const before = await due().all(ctx.db);
    const rows = await due().delete(ctx.db, { returning: true });
    sameType<typeof rows, Task[]>();

    expect(kinds(rows)).toEqual(kinds(before));
    expect(await due().count(ctx.db)).toBe(0);
  });

  // d3
  test('returns a projection', async () => {
    const rows = await due().delete(ctx.db, { returning: { id: tasks.id, status: tasks.status } });
    sameType<typeof rows, Pick<Task, 'id' | 'status'>[]>();

    expect(rows).toEqual(Array.from({ length: 3 }, () => ({ id: expect.any(String), status: 'scheduled' })));
  });

  // d4
  test('returns picked columns', async () => {
    const rows = await due().delete(ctx.db, { returning: tasks.pick({ id: true, status: true }) });
    sameType<typeof rows, Pick<Task, 'id' | 'status'>[]>();

    expect(rows).toEqual(Array.from({ length: 3 }, () => ({ id: expect.any(String), status: 'scheduled' })));
  });

  test('refuses what a delete can\'t do', async () => {
    await expect(due().limit(1).delete(ctx.db)).rejects.toThrow('Cannot delete');
    expect(await from(tasks).count(ctx.db)).toBe(5);
  });
});

suite('from().all and from().one', (ctx) => {
  seed(ctx);

  // e0, f0, g0
  test('reads every row that matches', async () => {
    const rows = await due().all(ctx.db);
    sameType<typeof rows, Task[]>();

    expect(kinds(rows)).toEqual(['Email', 'Prune', 'Purge']);
  });

  // e1
  test('reads a single row', async () => {
    const row = await due().one(ctx.db);
    sameType<typeof row, Task | null>();

    expect(row).toMatchObject({ status: 'scheduled' });
    expect(ctx.sqls[0]).toEndWith('LIMIT 1');
  });

  test('reads null when nothing matches', async () => {
    expect(await from(tasks).where(tasks.status, '=', 'failed').one(ctx.db)).toBeNull();
    expect(await from(tasks).where(tasks.status, '=', 'failed').all(ctx.db)).toEqual([]);
  });

  test('doesn\'t change the builder it\'s called on', async () => {
    const base = from(tasks);
    base.where(tasks.status, '=', 'failed').limit(0);

    expect(await base.count(ctx.db)).toBe(5);
  });
});

suite('from().where', (ctx) => {
  seed(ctx);

  // f1
  test('takes expressions', async () => {
    const rows = await from(tasks)
      .where(e(tasks.status, '=', 'scheduled'))
      .where(e(tasks.scheduledTo, '<=', now()))
      .all(ctx.db);
    sameType<typeof rows, Task[]>();

    expect(kinds(rows)).toEqual(['Email', 'Prune', 'Purge']);
  });

  // f2
  test('takes expressions that must all be true', async () => {
    const rows = await from(tasks)
      .where(e.and([
        e(tasks.status, '=', 'scheduled'),
        e(tasks.scheduledTo, '<=', now()),
      ]))
      .all(ctx.db);
    sameType<typeof rows, Task[]>();

    expect(kinds(rows)).toEqual(['Email', 'Prune', 'Purge']);
  });

  // f3
  test('takes embedded fields', async () => {
    const rows = await from(tasks).where(tasks.payload.kind, 'IN', ['Prune', 'Purge']).all(ctx.db);
    sameType<typeof rows, Task[]>();

    expect(kinds(rows)).toEqual(['Prune', 'Purge']);
  });

  test('takes expressions any of which is true', async () => {
    const rows = await from(tasks)
      .where(e.or([e(tasks.payload.kind, '=', 'Email'), e(tasks.status, '=', 'running'), e(tasks.payload.kind, '=', 'Prune')]))
      .where(tasks.attempts, '=', 0) // which `Email` isn't
      .all(ctx.db);

    expect(kinds(rows)).toEqual(['Doing', 'Prune']);
  });

  test('is all or nothing given no expressions', async () => {
    expect(await from(tasks).where(e.and([])).count(ctx.db)).toBe(5);
    expect(await from(tasks).where(e.or([])).count(ctx.db)).toBe(0);
  });

  test('is all or nothing given an empty list', async () => {
    expect(await from(tasks).where(tasks.status, 'IN', []).count(ctx.db)).toBe(0);
    expect(await from(tasks).where(tasks.status, 'NOT IN', []).count(ctx.db)).toBe(5);
  });

  test('compares', async () => {
    const count = (query: { count: (db: typeof ctx.db) => Promise<number> }) => query.count(ctx.db);

    expect(await count(from(tasks).where(tasks.attempts, '!=', 0))).toBe(2);
    expect(await count(from(tasks).where(tasks.attempts, '<', 1))).toBe(3);
    expect(await count(from(tasks).where(tasks.attempts, '>', 1))).toBe(1);
    expect(await count(from(tasks).where(tasks.attempts, '>=', 1))).toBe(2);
    expect(await count(from(tasks).where(tasks.attempts, 'BETWEEN', [1, 2]))).toBe(2);
    expect(await count(from(tasks).where(tasks.attempts, 'NOT BETWEEN', [1, 2]))).toBe(3);
    expect(await count(from(tasks).where(tasks.attempts, 'NOT IN', [1, 2]))).toBe(3);
    expect(await count(from(tasks).where(tasks.attempts, '<', tasks.maxAttempts))).toBe(5);
    expect(await count(from(tasks).where(tasks.parentId, 'IS', null))).toBe(5);
    expect(await count(from(tasks).where(tasks.parentId, 'IS NOT', null))).toBe(0);
    expect(await count(from(tasks).where(tasks.payload.kind, 'LIKE', 'P%'))).toBe(2);
    expect(await count(from(tasks).where(tasks.payload.kind, 'NOT LIKE', 'P%'))).toBe(3);
    expect(await count(from(tasks).where(tasks.payload.kind, 'ILIKE', 'p%'))).toBe(2);
    expect(await count(from(tasks).where(tasks.payload.kind, 'NOT ILIKE', 'p%'))).toBe(3);
    expect(await count(from(tasks).where(tasks.parentId, 'IS NOT DISTINCT FROM', null))).toBe(5);
    expect(await count(from(tasks).where(tasks.parentId, 'IS DISTINCT FROM', null))).toBe(0);
  });

  test('refuses tables that aren\'t part of the query', () => {
    expect(() => from(tasks).where(users.name as any, '=', 'x')).toThrow('"users.name"');
  });

  test('only typechecks what makes sense', () => {
    const rejected = () => {
      // @ts-expect-error not a value of the enum
      from(tasks).where(tasks.status, '=', 'nope');
      // @ts-expect-error not an operator
      from(tasks).where(tasks.status, '~', 'running');
      // @ts-expect-error never null
      from(tasks).where(tasks.status, 'IS', null);
      // @ts-expect-error takes a list
      from(tasks).where(tasks.status, 'IN', 'running');
      // @ts-expect-error not a timestamp
      from(tasks).where(tasks.scheduledTo, '<=', 'tomorrow');
      // @ts-expect-error not part of the query
      from(tasks).where(users.name, '=', 'Jane Foster');
      // @ts-expect-error not part of the query
      from(tasks).where(e(users.name, '=', 'Jane Foster'));
      // @ts-expect-error not text
      from(tasks).where(tasks.attempts, 'LIKE', '1%');
      // @ts-expect-error fields of a list can't be addressed
      from(tasks).where(tasks.events.kind, '=', 'Scheduled');
    };

    expect(rejected).toBeFunction();
  });
});

suite('from().select', (ctx) => {
  seed(ctx);

  // g1
  test('takes a table', async () => {
    const rows = await due().select(tasks).all(ctx.db);
    sameType<typeof rows, Task[]>();

    expect(rows).toEqual(await due().all(ctx.db));
  });

  // g2
  test('takes a spread table', async () => {
    const rows = await due().select({ ...tasks }).all(ctx.db);
    sameType<typeof rows, Task[]>();

    expect(rows).toEqual(await due().all(ctx.db));
  });

  // g3
  test('takes a projection', async () => {
    const rows = await due().select({ id: tasks.id, status: tasks.status }).all(ctx.db);
    sameType<typeof rows, Pick<Task, 'id' | 'status'>[]>();

    expect(rows).toEqual(Array.from({ length: 3 }, () => ({ id: expect.any(String), status: 'scheduled' })));
  });

  // g4
  test('takes picked columns', async () => {
    const rows = await due().select(tasks.pick({ id: true, status: true })).all(ctx.db);
    sameType<typeof rows, Pick<Task, 'id' | 'status'>[]>();

    expect(rows).toEqual(Array.from({ length: 3 }, () => ({ id: expect.any(String), status: 'scheduled' })));
  });

  // g5
  test('takes all but omitted columns', async () => {
    const rows = await due().select(tasks.omit({ events: true })).all(ctx.db);
    sameType<typeof rows, Omit<Task, 'events'>[]>();

    expect(rows).toHaveLength(3);
    expect(rows[0]).not.toHaveProperty('events');
    expect(rows[0]).toHaveProperty('payload');
  });

  // g6
  test('takes a single column, read as its value', async () => {
    const rows = await due().select(tasks.id).all(ctx.db);
    sameType<typeof rows, Task['id'][]>();

    expect(rows).toEqual([expect.any(String), expect.any(String), expect.any(String)]);
  });

  test('takes nested projections', async () => {
    const rows = await due().orderBy(tasks.scheduledTo).select({ kind: tasks.payload.kind, n: { of: tasks.maxAttempts, deep: { attempts: tasks.attempts } } }).all(ctx.db);
    sameType<typeof rows, { kind: string, n: { of: number, deep: { attempts: number } } }[]>();

    expect(rows[2]).toEqual({ kind: 'Purge', n: { of: 3, deep: { attempts: 1 } } });
  });

  test('takes embeds', async () => {
    const rows = await due().orderBy(tasks.scheduledTo).select({ payload: tasks.payload, params: tasks.payload.params }).all(ctx.db);
    sameType<typeof rows, { payload: Task['payload'], params: Task['payload']['params'] }[]>();

    expect(rows[0]).toEqual({ payload: { kind: 'Prune', params: { } }, params: { } });
  });

  test('refuses ambiguous keys', () => {
    expect(() => from(tasks).select({ 'a.b': tasks.id, a: { b: tasks.id } })).toThrow('"a.b"');
  });

  test('only typechecks tables that are part of the query', () => {
    const rejected = () => {
      // @ts-expect-error not part of the query
      from(tasks).select(users);
      // @ts-expect-error not part of the query
      from(tasks).select(users.id);
      // @ts-expect-error not part of the query
      from(tasks).select({ id: users.id });
      // @ts-expect-error not part of the query
      from(tasks).select({ nested: { id: users.id } });
      // @ts-expect-error not a column
      from(tasks).select({ id: 'id' });
    };

    expect(rejected).toBeFunction();
  });
});

suite('from().count and from().exists', (ctx) => {
  seed(ctx);

  // i0
  test('counts', async () => {
    const n = await due().count(ctx.db);
    sameType<typeof n, number>();

    expect(n).toBe(3);
    expect(await from(users).count(ctx.db)).toBe(0);
  });

  // i1
  test('tells whether any row matches', async () => {
    const found = await due().exists(ctx.db);
    sameType<typeof found, boolean>();

    expect(found).toBe(true);
    expect(ctx.sqls[0]).toEndWith('LIMIT 1');
    expect(await from(users).exists(ctx.db)).toBe(false);
  });

  test('keep to the limit and offset', async () => {
    expect(await from(tasks).orderBy(tasks.id).limit(2).count(ctx.db)).toBe(2);
    expect(await from(tasks).offset(4).count(ctx.db)).toBe(1);
    expect(await from(tasks).limit(0).exists(ctx.db)).toBe(false);
    expect(await from(tasks).offset(5).exists(ctx.db)).toBe(false);
  });

  test('don\'t mind the order', async () => {
    expect(await due().orderBy([tasks.status, e.asc('scheduledTo')]).count(ctx.db)).toBe(3);
    expect(await due().orderBy([tasks.status, e.asc('scheduledTo')]).exists(ctx.db)).toBe(true);
  });

  test('take an aggregate for a row', async () => {
    expect(await from(users).select(e.count(users.id)).count(ctx.db)).toBe(1);
    expect(await from(users).select(e.count(users.id)).exists(ctx.db)).toBe(true);
  });

  test('tell apart groups', async () => {
    const groups = from(tasks).groupBy(tasks.status).select({ status: tasks.status, n: e.count(tasks.id) });

    expect(await groups.count(ctx.db)).toBe(2);
    expect(await groups.having('n', '>', 1).count(ctx.db)).toBe(1);
    expect(await groups.having('n', '>', 4).exists(ctx.db)).toBe(false);
  });
});

suite('from().orderBy', (ctx) => {
  seed(ctx);

  // j0
  test('takes many', async () => {
    const rows = await from(tasks)
      .where(tasks.createdAt, '<=', now())
      .orderBy([tasks.status, e.desc(tasks.scheduledTo)])
      .all(ctx.db);
    sameType<typeof rows, Task[]>();

    expect(rows.map(row => row.payload.kind)).toEqual(['Doing', 'Later', 'Purge', 'Email', 'Prune']);
  });

  // j1
  test('takes keys of the projection', async () => {
    const rows = await due().orderBy(e.asc('scheduledTo')).all(ctx.db);
    sameType<typeof rows, Task[]>();

    expect(rows.map(row => row.payload.kind)).toEqual(['Prune', 'Email', 'Purge']);
  });

  // j2
  test('is ascending by default', async () => {
    const rows = await due().orderBy(tasks.scheduledTo).all(ctx.db);
    sameType<typeof rows, Task[]>();

    expect(rows.map(row => row.payload.kind)).toEqual(['Prune', 'Email', 'Purge']);
  });

  test('takes keys of aggregates', async () => {
    const rows = await from(tasks)
      .groupBy(tasks.status)
      .select({ status: tasks.status, n: e.count(tasks.id) })
      .orderBy(e.desc('n'))
      .all(ctx.db);

    expect(rows).toEqual([{ status: 'scheduled', n: 4 }, { status: 'running', n: 1 }]);
  });

  test('takes keys of embedded fields', async () => {
    const rows = await from(tasks).select({ kind: tasks.payload.kind }).orderBy(e.desc('kind')).all(ctx.db);

    expect(rows.map(row => row.kind)).toEqual(['Purge', 'Prune', 'Later', 'Email', 'Doing']);
  });

  test('refuses keys that aren\'t there', async () => {
    await expect(from(tasks).orderBy(e.asc('nope')).all(ctx.db)).rejects.toThrow('"nope"');

    const rejected = () => {
      // @ts-expect-error not a key of the projection
      from(tasks).select({ id: tasks.id }).orderBy(e.asc('status'));
      // @ts-expect-error not part of the query
      from(tasks).orderBy(users.id);
    };

    expect(rejected).toBeFunction();
  });
});

suite('from().limit and from().offset', (ctx) => {
  seed(ctx);

  // k0
  test('read a page', async () => {
    const page = (n: number) => due().orderBy(e.asc(tasks.scheduledTo)).limit(2).offset(n * 2).all(ctx.db);

    expect((await page(0)).map(row => row.payload.kind)).toEqual(['Prune', 'Email']);
    expect((await page(1)).map(row => row.payload.kind)).toEqual(['Purge']);
    expect(await page(2)).toEqual([]);
    sameType<Awaited<ReturnType<typeof page>>, Task[]>();
  });

  test('go without each other', async () => {
    expect(await due().orderBy(tasks.scheduledTo).offset(1).all(ctx.db)).toHaveLength(2);
    expect(await due().limit(1).all(ctx.db)).toHaveLength(1);
    expect(await due().limit(0).all(ctx.db)).toEqual([]);
  });

  test.each([-1, 1.5, Number.NaN, '1' as never])('refuse %p', (n) => {
    expect(() => from(tasks).limit(n)).toThrow('limit');
    expect(() => from(tasks).offset(n)).toThrow('offset');
  });
});
