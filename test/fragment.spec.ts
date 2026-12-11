import { type User, sameType, sample, samples, suite, tasks, users } from './orm.fixture.js';
import { Date, DateTime, Decimal } from '@reasonable-stack/types';
import { beforeEach, expect, test } from 'bun:test';
import { e, f, from, into, t } from './orm.js';

const parent = tasks.as('parent');
const child = tasks.as('child');

const names = (rows: { name: string }[]) => rows.map(row => row.name).toSorted();

suite('fragments', (ctx) => {
  let jane: User;
  let john: User;

  beforeEach(async () => {
    [jane, john] = await into(users).values([
      { name: 'Jane Doe', email: 'jane@example.com', logins: 1 },
      { name: 'John Doe', email: 'john@example.com', logins: 3 },
    ]).insert(ctx.db) as [User, User];
  });

  // f0
  test('go in a where once made a condition', async () => {
    const rows = await from(users)
      .where(e(f`lower(${users.name}) = ${'jane doe'}`))
      .all(ctx.db);

    expect(rows).toEqual([jane]);
  });

  // f1
  test('go next to other conditions', async () => {
    const rows = await from(users)
      .where(e.and([
        e(users.email, 'LIKE', '%@example.com'),
        e(f`${users.logins} % 2 = ${1}`),
        e(f`length(${users.name}) = ${8}`),
      ]))
      .all(ctx.db);

    expect(names(rows)).toEqual(['Jane Doe', 'John Doe']);
  });

  // f2
  test('take values as parameters, never as SQL', async () => {
    const name = 'Robert\'); DROP TABLE users; --';
    await into(users).values({ name, email: 'bobby@example.com' }).insert(ctx.db);
    ctx.sqls.length = 0;

    const rows = await from(users).where(e(f`${users.name} = ${name}`)).all(ctx.db);

    expect(names(rows)).toEqual([name]);
    expect(ctx.sqls.join()).not.toContain('DROP');
  });

  // f3
  test('take null as a value', async () => {
    const rows = await from(users).where(e(f`${users.name} IS DISTINCT FROM ${null}`)).all(ctx.db);

    expect(names(rows)).toEqual(['Jane Doe', 'John Doe']);
  });

  // f3.1
  test('take lists as arrays', async () => {
    const rows = await from(users).where(e(f`${users.logins} = ANY(${[1, 2]})`)).all(ctx.db);

    expect(rows).toEqual([jane]);
  });

  // f4
  test('take values of every type', async () => {
    await into(samples).values(sample).insert(ctx.db);

    const rows = await from(samples)
      .where(e.and([
        e(f`${samples.bigint} = ${sample.bigint}`),
        e(f`${samples.binary} = ${sample.binary}`),
        e(f`${samples.boolean} = ${sample.boolean}`),
        e(f`${samples.date} = ${sample.date}`),
        e(f`${samples.decimal} = ${sample.decimal}`),
        e(f`${samples.float} = ${sample.float}`),
        e(f`${samples.integer} = ${sample.integer}`),
        e(f`${samples.string} = ${sample.string}`),
        e(f`${samples.text} = ${sample.text}`),
        e(f`${samples.timestamp} = ${sample.timestamp}`),
        e(f`${samples.uuid} = ${sample.uuid}`),
      ]))
      .select(samples.id)
      .all(ctx.db);

    expect(rows).toHaveLength(1);
  });

  // f5
  test('read as a whole, whatever SQL they have', async () => {
    const or = await from(users).where(e.and([e(f`TRUE OR TRUE`), e(f`FALSE`)])).count(ctx.db);
    const compared = await from(users).where(e(f`${e(users.logins, '=', 1)} = TRUE`)).all(ctx.db);

    expect(or).toBe(0);
    expect(compared).toEqual([jane]);
  });

  // f6
  test('nest', async () => {
    const rows = await from(users)
      .where(e(f`${f`${users.logins} + ${1}`} = ${4}`))
      .all(ctx.db);

    expect(rows).toEqual([john]);
  });

  // f7
  test('read embedded fields', async () => {
    const task = await tasks.create(ctx.db, { payload: { kind: 'Prune' }, events: [] });
    await tasks.create(ctx.db, { payload: { kind: 'Purge' }, events: [] });

    const rows = await from(tasks).where(e(f`lower(${tasks.payload.kind}) = ${'prune'}`)).all(ctx.db);

    expect(rows).toEqual([task]);
  });

  // f8
  test('aggregate in a having', async () => {
    await tasks.create(ctx.db, { payload: { kind: 'Prune' }, events: [] });
    await tasks.create(ctx.db, { payload: { kind: 'Prune' }, events: [] });
    await tasks.create(ctx.db, { payload: { kind: 'Purge' }, events: [] });

    const rows = await from(tasks)
      .groupBy(tasks.payload.kind)
      .select({ kind: tasks.payload.kind, count: e.count(tasks.id) })
      .having(e(f`${e.count(tasks.id)} > ${1}`))
      .all(ctx.db);

    expect(rows).toEqual([{ kind: 'Prune', count: 2 }]);
  });

  // f9
  test('read whatever the driver reads when not typed', async () => {
    const rows = await from(users)
      .select({ name: users.name, initial: f`left(${users.name}, 1)` })
      .orderBy(users.name)
      .all(ctx.db);
    sameType<typeof rows, { name: string, initial: unknown }[]>();

    expect(rows).toEqual([{ name: 'Jane Doe', initial: 'J' }, { name: 'John Doe', initial: 'J' }]);
  });

  // f10
  test('read values of a column\'s type', async () => {
    await into(samples).values(sample).insert(ctx.db);

    const [row] = await from(samples)
      .select({
        month:   f`EXTRACT(MONTH FROM ${samples.date})`.as(t.integer()),
        day:     f`${samples.timestamp}::date`.as(t.date()),
        doubled: f`${samples.decimal} * 2`.as(t.decimal({ precision: 13, scale: 2 })),
        big:     f`${samples.bigint} + 1`.as(t.bigint()),
        later:   f`${samples.timestamp} + interval '1 day'`.as(t.timestamp()),
        maybe:   f`NULLIF(${samples.integer}, ${sample.integer})`.as(t.integer().nullable()),
      })
      .all(ctx.db);
    sameType<typeof row, {
      month: number,
      day: Date,
      doubled: Decimal,
      big: bigint,
      later: DateTime,
      maybe: number | null,
    } | undefined>();

    expect(row).toEqual({
      month: 2,
      day: Date.from('2024-02-29'),
      doubled: Decimal.from('2469135780.20'),
      big: 9007199254740994n,
      later: DateTime.from('2024-03-01T13:45:30.120Z'),
      maybe: null,
    });
  });

  // f11
  test('compare with values of a column\'s type', async () => {
    await into(samples).values(sample).insert(ctx.db);

    const day = f`${samples.timestamp}::date`.as(t.date());
    const rows = await from(samples)
      .where(day, '=', Date.from('2024-02-29'))
      .where(e(day, 'BETWEEN', [Date.from('2024-01-01'), Date.from('2024-12-31')]))
      .select(samples.id)
      .all(ctx.db);

    expect(rows).toHaveLength(1);

    // @ts-expect-error not a date
    from(samples).where(day, '=', 'yesterday');
  });

  // f12
  test('read null when a join leaves the rows they read out', async () => {
    const task = await tasks.create(ctx.db, { payload: { kind: 'Prune' }, events: [] });

    const rows = await from(parent)
      .leftJoin(child, e(child.parentId, '=', parent.id))
      .select({ next: f`${child.attempts} + 1`.as(t.integer()) })
      .where(parent.id, '=', task.id)
      .all(ctx.db);
    sameType<typeof rows, { next: number | null }[]>();

    expect(rows).toEqual([{ next: null }]);
  });

  // f13
  test('order and group', async () => {
    const ordered = await from(users).orderBy(e.desc(f`${users.logins} * -1`)).all(ctx.db);
    const many = f`${users.logins} > 2`;
    const grouped = await from(users)
      .groupBy(many)
      .select({ many: many.as(t.boolean()), count: e.count(users.id) })
      .orderBy(e.asc('many'))
      .all(ctx.db);

    expect(ordered).toEqual([jane, john]);
    expect(grouped).toEqual([{ many: false, count: 1 }, { many: true, count: 1 }]);
  });

  // f14
  test('go in updates, deletes and what they return', async () => {
    const updated = await from(users)
      .where(e(f`lower(${users.name}) = ${'jane doe'}`))
      .update(ctx.db, { inc: { logins: 1 }, returning: { name: users.name, shout: f`upper(${users.name})`.as(t.text()) } });
    const deleted = await from(users).where(e(f`${users.logins} > ${2}`)).delete(ctx.db, { returning: true });
    sameType<typeof updated, { name: string, shout: string }[]>();

    expect(updated).toEqual([{ name: 'Jane Doe', shout: 'JANE DOE' }]);
    expect(deleted.map(row => row.id)).toEqual([john.id]);
  });

  // f15
  test('count and tell whether there are rows', async () => {
    const query = from(users).where(e(f`${users.logins} > ${2}`));

    expect(await query.count(ctx.db)).toBe(1);
    expect(await query.exists(ctx.db)).toBe(true);
  });

  // f16
  test('refuse columns of tables that aren\'t part of the query', () => {
    // @ts-expect-error not part of the query
    expect(() => from(users).where(e(f`${tasks.id} IS NULL`))).toThrow('"tasks.id" isn\'t part of the query');
  });

  // f17
  test('refuse tables', () => {
    expect(() => f`SELECT * FROM ${users}`).toThrow('"users" is a table, which can\'t go in a fragment (its columns can)');
  });

  // f18
  test('only make conditions out of operands that may be one', () => {
    // @ts-expect-error not a boolean
    e(users.name);
    e(f`TRUE`);
    e(f`TRUE`.as(t.boolean().nullable()));
  });

  // f19
  test('read values of enums and refinements', async () => {
    const rows = await from(users)
      .select({ role: f`CASE WHEN ${users.logins} > 2 THEN 'admin' ELSE 'user' END`.as(t.enum(['user', 'admin'])) })
      .orderBy(users.logins)
      .all(ctx.db);
    sameType<typeof rows, { role: 'user' | 'admin' }[]>();

    expect(rows).toEqual([{ role: 'user' }, { role: 'admin' }]);
  });
});
