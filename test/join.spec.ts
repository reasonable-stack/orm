import { type Task, byId, sameType, suite, tasks, users } from './orm.fixture.js';
import { beforeEach, expect, test } from 'bun:test';
import { e, from } from './orm.js';

const parent = tasks.as('parent');
const child = tasks.as('child');

// a row that a join left out
type Missing = { [K in keyof Task]: null };

const NULLS = Object.fromEntries(Object.keys(tasks).map(key => [key, null])) as Missing;

suite('joins', (ctx) => {
  let a: Task;
  let b: Task;
  let a1: Task;
  let a2: Task;

  // `a` has two children, `b` has none
  beforeEach(async () => {
    const values = { payload: { kind: 'Prune' }, events: [] };
    a = await tasks.create(ctx.db, values);
    b = await tasks.create(ctx.db, values);
    a1 = await tasks.create(ctx.db, { ...values, parentId: a.id });
    a2 = await tasks.create(ctx.db, { ...values, parentId: a.id });
  });

  // h0
  test('read the queried table\'s columns by default', async () => {
    const rows = await from(parent)
      .leftJoin(child, e(child.parentId, '=', parent.id))
      .where(parent.parentId, 'IS NOT', null)
      .all(ctx.db);
    sameType<typeof rows, Task[]>();

    expect(byId(rows)).toEqual([a1, a2]);
  });

  // h1
  test('leave the joined row out on the left', async () => {
    const rows = await from(parent)
      .leftJoin(child, e(child.parentId, '=', parent.id))
      .where(parent.parentId, 'IS', null)
      .select({ parentId: parent.id, childId: child.id })
      .orderBy([parent.id, child.id])
      .all(ctx.db);
    sameType<typeof rows, { parentId: Task['id'], childId: Task['id'] | null }[]>();

    expect(rows).toEqual([{ parentId: a.id, childId: a1.id }, { parentId: a.id, childId: a2.id }, { parentId: b.id, childId: null }]);
  });

  test('are inner ones unless told otherwise', async () => {
    const on = e(child.parentId, '=', parent.id);
    const columns = { parentId: parent.id, childId: child.id };
    const rows = await from(parent).join(child, on).select(columns).orderBy([parent.id, child.id]).all(ctx.db);
    const inner = await from(parent).innerJoin(child, on).select(columns).orderBy([parent.id, child.id]).all(ctx.db);
    sameType<typeof rows, typeof inner>();
    sameType<typeof rows, { parentId: Task['id'], childId: Task['id'] }[]>();

    expect(rows).toEqual([{ parentId: a.id, childId: a1.id }, { parentId: a.id, childId: a2.id }]);
    expect(rows).toEqual(inner);
    expect(ctx.sqls.at(-1)).toBe(ctx.sqls.at(-2)!);
  });

  // h2
  test('leave neither row out', async () => {
    const rows = await from(parent)
      .innerJoin(child, e(child.parentId, '=', parent.id))
      .where(parent.parentId, 'IS', null)
      .select({ parentId: parent.id, childId: child.id })
      .orderBy([parent.id, child.id])
      .all(ctx.db);
    sameType<typeof rows, { parentId: Task['id'], childId: Task['id'] }[]>();

    expect(rows).toEqual([{ parentId: a.id, childId: a1.id }, { parentId: a.id, childId: a2.id }]);
  });

  // h3
  test('leave the queried row out on the right', async () => {
    const rows = await from(parent)
      .rightJoin(child, e(child.parentId, '=', parent.id))
      .where(parent.parentId, 'IS', null)
      .select({ parentId: parent.id, childId: child.id })
      .orderBy(child.id)
      .all(ctx.db);
    sameType<typeof rows, { parentId: Task['id'] | null, childId: Task['id'] }[]>();

    expect(rows).toEqual([
      { parentId: null, childId: a.id },
      { parentId: null, childId: b.id },
      { parentId: a.id, childId: a1.id },
      { parentId: a.id, childId: a2.id },
    ]);
  });

  // n1
  test('read a table as an object, or null', async () => {
    const rows = await from(child)
      .leftJoin(parent, e(parent.id, '=', child.parentId))
      .select({ ...child, parent })
      .all(ctx.db);
    sameType<typeof rows, (Task & { parent: Task | null })[]>();

    expect(byId(rows)).toEqual([{ ...a, parent: null }, { ...b, parent: null }, { ...a1, parent: a }, { ...a2, parent: a }]);
  });

  // n2
  test('read a table as an object', async () => {
    const rows = await from(child)
      .innerJoin(parent, e(parent.id, '=', child.parentId))
      .select({ ...child, parent })
      .all(ctx.db);
    sameType<typeof rows, (Task & { parent: Task })[]>();

    expect(byId(rows)).toEqual([{ ...a1, parent: a }, { ...a2, parent: a }]);
  });

  // n3
  test('read a row\'s columns, or null for all of them', async () => {
    const rows = await from(child)
      .rightJoin(parent, e(parent.id, '=', child.parentId))
      .select({ ...child, parent })
      .orderBy([parent.id, child.id])
      .all(ctx.db);
    sameType<typeof rows, ((Task | Missing) & { parent: Task })[]>();

    expect(rows).toEqual([
      { ...a1, parent: a },
      { ...a2, parent: a },
      { ...NULLS, parent: b },
      { ...NULLS, parent: a1 },
      { ...NULLS, parent: a2 },
    ]);
  });

  test('tell whether there\'s a row by any column that\'s never null', async () => {
    const rows = await from(child)
      .rightJoin(parent, e(parent.id, '=', child.parentId))
      .select({ ...child, parent })
      .all(ctx.db);

    for (const row of rows) {
      if (row.id !== null) sameType<typeof row.status, Task['status']>();
      if (row.id === null) sameType<typeof row.status, null>();
    }
  });

  test('read the queried table\'s columns, or null for all of them', async () => {
    const rows = await from(child)
      .rightJoin(parent, e(parent.id, '=', child.parentId))
      .orderBy([parent.id, child.id])
      .all(ctx.db);
    sameType<typeof rows, (Task | Missing)[]>();

    expect(rows).toEqual([a1, a2, NULLS, NULLS, NULLS]);
  });

  test('read some of a row\'s columns, or null for all of them', async () => {
    const rows = await from(parent)
      .leftJoin(child, e(child.parentId, '=', parent.id))
      .where(parent.parentId, 'IS', null)
      .select({ id: parent.id, childId: child.id, childKey: child.idempotencyKey, childKind: child.payload.kind })
      .orderBy([parent.id, child.id])
      .all(ctx.db);
    sameType<typeof rows, (
      | { id: string, childId: string, childKey: string | null, childKind: string }
      | { id: string, childId: null,   childKey: null,          childKind: null   }
    )[]>();

    expect(rows).toEqual([
      { id: a.id, childId: a1.id, childKey: null, childKind: 'Prune' },
      { id: a.id, childId: a2.id, childKey: null, childKind: 'Prune' },
      { id: b.id, childId: null, childKey: null, childKind: null },
    ]);
  });

  test('leave out the rows of one table regardless of another\'s', async () => {
    const other = tasks.as('other');
    const rows = await from(parent)
      .leftJoin(child, e(child.parentId, '=', parent.id))
      .leftJoin(other, e.and([e(other.parentId, '=', parent.id), e(other.status, '=', 'failed')]))
      .where(parent.id, '=', a.id)
      .select({ id: parent.id, a: child.id, b: child.status, c: other.id, d: other.status })
      .orderBy(child.id)
      .all(ctx.db);

    type Child = { a: string, b: Task['status'] } | { a: null, b: null };
    type Other = { c: string, d: Task['status'] } | { c: null, d: null };
    sameType<typeof rows, ({ id: string } & Child & Other)[]>();

    expect(rows).toEqual([
      { id: a.id, a: a1.id, b: 'scheduled', c: null, d: null },
      { id: a.id, a: a2.id, b: 'scheduled', c: null, d: null },
    ]);
  });

  test('tell a missing row apart from picked columns that are null', async () => {
    const rows = await from(child)
      .leftJoin(parent, e(parent.id, '=', child.parentId))
      .select({ id: child.id, parent: parent.pick({ idempotencyKey: true }) })
      .orderBy(child.id)
      .all(ctx.db);
    sameType<typeof rows, { id: string, parent: { idempotencyKey: string | null } | null }[]>();

    expect(rows.map(row => row.parent)).toEqual([null, null, { idempotencyKey: null }, { idempotencyKey: null }]);
  });

  test('nest tables in projections', async () => {
    const rows = await from(child)
      .innerJoin(parent, e(parent.id, '=', child.parentId))
      .select({ family: { parent: parent.pick({ id: true }), child: child.pick({ id: true }) } })
      .orderBy(child.id)
      .all(ctx.db);
    sameType<typeof rows, { family: { parent: { id: string }, child: { id: string } } }[]>();

    expect(rows[0]).toEqual({ family: { parent: { id: a.id }, child: { id: a1.id } } });
  });

  test('chain', async () => {
    const grandchild = tasks.as('grandchild');
    const deep = await tasks.create(ctx.db, { payload: { kind: 'Prune' }, events: [], parentId: a1.id });
    const rows = await from(parent)
      .innerJoin(child, e(child.parentId, '=', parent.id))
      .leftJoin(grandchild, e(grandchild.parentId, '=', child.id))
      .select({ parent: parent.id, child: child.id, grandchild: grandchild.id })
      .orderBy([child.id])
      .all(ctx.db);
    sameType<typeof rows, { parent: string, child: string, grandchild: string | null }[]>();

    expect(rows).toEqual([
      { parent: a.id, child: a1.id, grandchild: deep.id },
      { parent: a.id, child: a2.id, grandchild: null },
      { parent: a1.id, child: deep.id, grandchild: null },
    ]);
  });

  test('count and filter on joined columns', async () => {
    const query = from(parent).innerJoin(child, e.and([e(child.parentId, '=', parent.id), e(child.status, '=', 'scheduled')]));

    expect(await query.count(ctx.db)).toBe(2);
    expect(await query.where(child.id, '=', a1.id).select(parent.id).all(ctx.db)).toEqual([a.id]);
  });

  test('can be told apart from their absence', async () => {
    const rows = await from(parent)
      .leftJoin(child, e(child.parentId, '=', parent.id))
      .where(child.id, 'IS', null)
      .select(parent.id)
      .all(ctx.db);

    expect(rows.toSorted()).toEqual([b.id, a1.id, a2.id].toSorted());
  });

  test('refuse the same alias twice', () => {
    expect(() => from(tasks).innerJoin(tasks, e(tasks.id, '=', tasks.parentId))).toThrow('"tasks" is already part of the query');
  });

  test('refuse to update or delete', async () => {
    const query = from(parent).innerJoin(child, e(child.parentId, '=', parent.id));

    await expect(query.update(ctx.db, { set: { status: 'running' } })).rejects.toThrow('Cannot update');
    await expect(query.delete(ctx.db)).rejects.toThrow('Cannot delete');
  });

  test('only typecheck on tables that are part of the query', () => {
    const rejected = () => {
      // @ts-expect-error not joined yet
      from(parent).where(child.id, '=', a.id);
      // @ts-expect-error not part of the query
      from(parent).innerJoin(child, e(users.id, '=', parent.id));
      // @ts-expect-error never null
      from(parent).innerJoin(child, e(child.parentId, '=', parent.id)).where(child.id, 'IS', null);
    };

    expect(rejected).toBeFunction();
  });
});
