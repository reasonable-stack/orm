import { type Task, byId, sameType, samples, suite, tasks } from './orm.fixture.js';
import { DateTime, Decimal, now } from '@reasonable-stack/types';
import { beforeEach, expect, test } from 'bun:test';
import { e, from, into } from '../src/orm.js';

const parent = tasks.as('parent');
const child = tasks.as('child');

const due = () => from(tasks)
  .where(tasks.status, '=', 'scheduled')
  .where(tasks.scheduledTo, '<=', now());

suite('groupBy', (ctx) => {
  beforeEach(async () => {
    await into(tasks).values([
      { payload: { kind: 'Prune' }, events: [], attempts: 1 },
      { payload: { kind: 'Prune' }, events: [], attempts: 2 },
      { payload: { kind: 'Purge' }, events: [], attempts: 3 },
      { payload: { kind: 'Purge' }, events: [], attempts: 5, status: 'failed' },
    ]).insert(ctx.db);
  });

  // l0
  test('aggregates each group', async () => {
    const rows = await from(tasks)
      .where(tasks.createdAt, '<=', now())
      .groupBy(tasks.status)
      .select({
        status: tasks.status,
        count: e.count(tasks.id),
        totalAttempts: e.sum(tasks.attempts),
        minAttempts: e.min(tasks.attempts),
        avgAttempts: e.avg(tasks.attempts),
        maxAttempts: e.max(tasks.attempts),
      })
      .orderBy(tasks.status)
      .all(ctx.db);
    sameType<typeof rows, {
      status: Task['status'],
      count: number,
      totalAttempts: number,
      minAttempts: number,
      avgAttempts: number,
      maxAttempts: number,
    }[]>();

    expect(rows).toEqual([
      { status: 'failed', count: 1, totalAttempts: 5, minAttempts: 5, avgAttempts: 5, maxAttempts: 5 },
      { status: 'scheduled', count: 3, totalAttempts: 6, minAttempts: 1, avgAttempts: 2, maxAttempts: 3 },
    ]);
  });

  // l1
  test('takes many, embedded fields included', async () => {
    const rows = await due()
      .groupBy([tasks.payload.kind, tasks.status])
      .select({ kind: tasks.payload.kind, status: tasks.status, count: e.count(tasks.id) })
      .orderBy(e.asc('kind'))
      .all(ctx.db);
    sameType<typeof rows, { kind: Task['payload']['kind'], status: Task['status'], count: number }[]>();

    expect(rows).toEqual([{ kind: 'Prune', status: 'scheduled', count: 2 }, { kind: 'Purge', status: 'scheduled', count: 1 }]);
  });

  // m0
  test('keeps the groups `having` says', async () => {
    const query = (low: number, high: number) => due()
      .groupBy([tasks.payload.kind, tasks.status])
      .having(e.count(tasks.id), '>=', low)
      .having('count', '<=', high)
      .select({ kind: tasks.payload.kind, status: tasks.status, count: e.count(tasks.id) })
      .orderBy(e.asc('kind'));
    const rows = await query(1, 10).all(ctx.db);
    sameType<typeof rows, { kind: Task['payload']['kind'], status: Task['status'], count: number }[]>();

    expect(rows).toEqual([{ kind: 'Prune', status: 'scheduled', count: 2 }, { kind: 'Purge', status: 'scheduled', count: 1 }]);
    expect((await query(2, 10).all(ctx.db)).map(row => row.kind)).toEqual(['Prune']);
    expect((await query(1, 1).all(ctx.db)).map(row => row.kind)).toEqual(['Purge']);
  });

  // m1
  test('keeps the groups an expression says', async () => {
    const query = (low: number, high: number) => due()
      .groupBy([tasks.payload.kind, tasks.status])
      .having(e.and([
        e('count', '>=', low),
        e('count', '<=', high),
      ]))
      .select({ kind: tasks.payload.kind, status: tasks.status, count: e.count(tasks.id) })
      .orderBy(e.asc('kind'));
    const rows = await query(1, 10).all(ctx.db);
    sameType<typeof rows, { kind: Task['payload']['kind'], status: Task['status'], count: number }[]>();

    expect(rows).toEqual([{ kind: 'Prune', status: 'scheduled', count: 2 }, { kind: 'Purge', status: 'scheduled', count: 1 }]);
    expect((await query(2, 10).all(ctx.db)).map(row => row.kind)).toEqual(['Prune']);
  });

  test('keeps the groups said after selecting', async () => {
    const grouped = from(tasks).groupBy(tasks.payload.kind).select({ kind: tasks.payload.kind, total: e.sum(tasks.attempts) });

    expect(await grouped.having('total', '>', 5).all(ctx.db)).toEqual([{ kind: 'Purge', total: 8 }]);

    const rejected = () => {
      // @ts-expect-error not a key of the projection
      grouped.having('nope', '>', 1);
      // @ts-expect-error not a number
      grouped.having('total', '>', 'x');
    };

    expect(rejected).toBeFunction();
  });

  test('refuses keys that aren\'t there', async () => {
    await expect(from(tasks).groupBy(tasks.status).having('nope', '=', 1).select({ status: tasks.status }).all(ctx.db)).rejects.toThrow('"nope"');
  });

  test('is needed next to plain columns', async () => {
    await expect(from(tasks).select({ status: tasks.status, n: e.count(tasks.id) }).all(ctx.db)).rejects.toThrow('"status" isn\'t aggregated');
    await expect(from(tasks).select({ nested: { status: tasks.status }, n: e.count(tasks.id) }).all(ctx.db)).rejects.toThrow('"nested.status" isn\'t aggregated');
  });
});

suite('aggregates', (ctx) => {
  test('read nothing as zero, null or an empty list', async () => {
    const row = await from(tasks).select({
      count: e.count(tasks.id),
      sum: e.sum(tasks.attempts),
      min: e.min(tasks.attempts),
      avg: e.avg(tasks.attempts),
      max: e.max(tasks.createdAt),
      collect: e.collect(tasks),
    }).one(ctx.db);
    sameType<typeof row, {
      count: number,
      sum: number,
      min: number | null,
      avg: number | null,
      max: DateTime | null,
      collect: Task[],
    } | null>();

    expect(row).toEqual({ count: 0, sum: 0, min: null, avg: null, max: null, collect: [] });
  });

  test('read values as their column does', async () => {
    await into(samples).values([
      { decimal: '0.10', bigint: 9007199254740993n, float: 0.5, timestamp: '2024-01-01T00:00:00Z', embedded: { decimal: '0.10', integer: 1 } },
      { decimal: '0.20', bigint: 1n, float: 1, timestamp: '2024-01-02T00:00:00Z', embedded: { decimal: '0.20', integer: 2 } },
    ]).insert(ctx.db);

    const row = await from(samples).select({
      decimal: e.sum(samples.decimal),
      embedded: e.sum(samples.embedded.decimal),
      integer: e.sum(samples.embedded.integer),
      bigint: e.sum(samples.bigint),
      float: e.avg(samples.float),
      first: e.min(samples.timestamp),
      last: e.max(samples.timestamp),
      largest: e.max(samples.bigint),
      cheapest: e.min(samples.decimal),
    }).one(ctx.db);
    sameType<typeof row, {
      decimal: Decimal,
      embedded: Decimal,
      integer: number,
      bigint: bigint,
      float: number | null,
      first: DateTime | null,
      last: DateTime | null,
      largest: bigint | null,
      cheapest: Decimal | null,
    } | null>();

    expect({ ...row, decimal: String(row!.decimal), embedded: String(row!.embedded), cheapest: String(row!.cheapest) }).toEqual({
      decimal: '0.30',
      embedded: '0.30',
      integer: 3,
      bigint: 9007199254740994n,
      float: 0.75,
      first: DateTime.from('2024-01-01T00:00:00Z'),
      last: DateTime.from('2024-01-02T00:00:00Z'),
      largest: 9007199254740993n,
      cheapest: '0.10',
    });
  });

  test('compare as their column does', async () => {
    await into(samples).values([{ decimal: '0.10' }, { decimal: '9.00' }]).insert(ctx.db);
    const query = (low: string) => from(samples).groupBy(samples.string).having(e.sum(samples.decimal), '>', Decimal.from(low)).select(e.count(samples.id));

    expect(await query('9.00').all(ctx.db)).toEqual([2]);
    expect(await query('10.00').all(ctx.db)).toEqual([]);
  });

  test('average decimals', async () => {
    await into(samples).values([{ decimal: '0.10' }, { decimal: '0.20' }]).insert(ctx.db);
    const average = await from(samples).select(e.avg(samples.decimal)).one(ctx.db);
    sameType<typeof average, Decimal | null>();

    expect(average!.round(2).toString()).toBe('0.15');
  });

  test('only typecheck on what they can read', () => {
    const rejected = () => {
      // @ts-expect-error not a number
      e.sum(tasks.status);
      // @ts-expect-error not a number
      e.avg(tasks.createdAt);
      // @ts-expect-error not part of the query
      from(samples).select({ n: e.count(tasks.id) });
      // @ts-expect-error not part of the query
      from(tasks).select(e.count(tasks.id).filter(samples.id, '=', 1));
      // @ts-expect-error not a value of the enum
      e.count(tasks.id).filter(tasks.status, '=', 'nope');
    };

    expect(rejected).toBeFunction();
  });
});

suite('aggregates over joins', (ctx) => {
  let a: Task;
  let b: Task;
  let scheduled: Task;
  let running: Task;

  // `a` has two children, `b` has none
  beforeEach(async () => {
    const values = { payload: { kind: 'Prune' }, events: [{ kind: 'Scheduled' }] };
    a = await tasks.create(ctx.db, values);
    b = await tasks.create(ctx.db, values);
    scheduled = await tasks.create(ctx.db, { ...values, parentId: a.id, attempts: 2 });
    running = await tasks.create(ctx.db, { ...values, parentId: a.id, status: 'running', attempts: 4 });
  });

  const families = () => from(parent)
    .leftJoin(child, e(child.parentId, '=', parent.id))
    .where(parent.parentId, 'IS', null)
    .groupBy(parent.id)
    .orderBy(parent.id);

  // n0
  test('collect rows', async () => {
    const rows = await families().select({ ...parent, children: e.collect(child) }).all(ctx.db);
    sameType<typeof rows, (Task & { children: Task[] })[]>();

    expect(rows.map(row => ({ ...row, children: byId(row.children) }))).toEqual([
      { ...a, children: [scheduled, running] },
      { ...b, children: [] },
    ]);
  });

  // n4
  test('count the rows a filter says', async () => {
    const rows = await families()
      .select({
        ...parent,
        children: {
          scheduled: e.count(child.id).filter(child.status, '=', 'scheduled'),
          running:   e.count(child.id).filter(child.status, '=',   'running'),
          succeeded: e.count(child.id).filter(child.status, '=', 'succeeded'),
          failed:    e.count(child.id).filter(child.status, '=',    'failed'),
          canceled:  e.count(child.id).filter(child.status, '=',  'canceled'),
        },
      })
      .all(ctx.db);
    sameType<typeof rows, (Task & { children: Record<Task['status'], number> })[]>();

    expect(rows).toEqual([
      { ...a, children: { scheduled: 1, running: 1, succeeded: 0, failed: 0, canceled: 0 } },
      { ...b, children: { scheduled: 0, running: 0, succeeded: 0, failed: 0, canceled: 0 } },
    ]);
  });

  // n5
  test('collect the rows a filter says', async () => {
    const rows = await families()
      .select({
        ...parent,
        children: {
          scheduled: e.collect(child).filter(child.status, '=', 'scheduled'),
          running:   e.collect(child).filter(child.status, '=',   'running'),
          succeeded: e.collect(child).filter(child.status, '=', 'succeeded'),
          failed:    e.collect(child).filter(child.status, '=',    'failed'),
          canceled:  e.collect(child).filter(child.status, '=',  'canceled'),
        },
      })
      .all(ctx.db);
    sameType<typeof rows, (Task & { children: Record<Task['status'], Task[]> })[]>();

    expect(rows).toEqual([
      { ...a, children: { scheduled: [scheduled], running: [running], succeeded: [], failed: [], canceled: [] } },
      { ...b, children: { scheduled: [], running: [], succeeded: [], failed: [], canceled: [] } },
    ]);
  });

  test('collect picked columns and projections', async () => {
    const rows = await families()
      .select({ picked: e.collect(child.pick({ idempotencyKey: true })), projected: e.collect({ key: child.id, kind: child.payload.kind }) })
      .all(ctx.db);
    sameType<typeof rows, { picked: { idempotencyKey: string | null }[], projected: { key: string, kind: string }[] }[]>();

    expect(rows.map(row => ({ ...row, projected: row.projected.toSorted((x, y) => x.key < y.key ? -1 : 1) }))).toEqual([
      { picked: [{ idempotencyKey: null }, { idempotencyKey: null }], projected: [{ key: scheduled.id, kind: 'Prune' }, { key: running.id, kind: 'Prune' }] },
      { picked: [], projected: [] },
    ]);
  });

  test('filter by expressions, and more than once', async () => {
    const rows = await families()
      .select({
        either: e.count(child.id).filter(e.or([e(child.status, '=', 'running'), e(child.status, '=', 'scheduled')])),
        both: e.count(child.id).filter(child.status, '=', 'scheduled').filter(child.attempts, '>', 3),
      })
      .all(ctx.db);

    expect(rows).toEqual([{ either: 2, both: 0 }, { either: 0, both: 0 }]);
  });

  test('compare sums of no rows', async () => {
    expect(await families().having(e.sum(child.attempts), '=', 0).select(parent.id).all(ctx.db)).toEqual([b.id]);
  });

  test('read null out of no rows', async () => {
    const rows = await families()
      .select({
        sum: e.sum(child.attempts),
        max: e.max(child.attempts),
        filtered: e.max(child.attempts).filter(child.status, '=', 'scheduled'),
        none: e.max(parent.attempts).filter(parent.status, '=', 'failed'),
      })
      .all(ctx.db);
    sameType<typeof rows, { sum: number, max: number | null, filtered: number | null, none: number | null }[]>();

    expect(rows).toEqual([{ sum: 6, max: 4, filtered: 2, none: null }, { sum: 0, max: null, filtered: null, none: null }]);
  });
});
