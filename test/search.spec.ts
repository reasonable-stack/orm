import { type IDatabase, defineDatabase, e, from, into, t, table } from './orm.js';
import { type User, sameType, suite, tasks, users } from './orm.fixture.js';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { type Table, NAME } from '../src/expression.js';

const posts = table('posts', {
  id:    t('id').integer().primaryKey(),
  title: t('title').text(),
  body:  t('body').text().nullable(),
}, { searchable: { language: 'english', columns: ['title', 'body'] } });

const handles = table('handles', { id: t('id').integer().primaryKey(), handle: t('handle').citext() }, {
  searchable: { language: 'simple', columns: ['handle'] },
});

const names = (rows: { name: string }[]) => rows.map(row => row.name).toSorted();

suite('search', (ctx) => {
  const search = (text: string) => from(users).where(e.search(users, text)).all(ctx.db).then(names);
  const find = (text: string) => from(posts).where(e.search(posts, text)).orderBy(posts.id).select(posts.id).all(ctx.db);

  // the plans of the statements a query runs, where they'd rather not scan
  // whole tables
  const explain = (run: (db: IDatabase) => Promise<unknown>) => ctx.db.transaction(async (tx) => {
    const plans: string[] = [];
    const explaining = Object.create(tx, {
      exec: { value: async (sql: string, params: unknown[]) => {
        plans.push(...(await tx.exec(`EXPLAIN ${sql}`, params)).map(row => Object.values(row).join('')));
        return [];
      } },
    });

    await tx.exec('SET LOCAL enable_seqscan = off', []);
    await run(explaining);

    return plans.join('\n');
  });

  const create = async (created: Table) => {
    for (const sql of defineDatabase({ client: ctx.db.client, schema: { created } }).genSchemaDDL()) await ctx.db.exec(sql, []);
  };

  const drop = async (dropped: Table) => ctx.db.exec(`DROP TABLE IF EXISTS "${dropped[NAME]}"`, []);

  beforeEach(async () => {
    await into(users).values([
      { name: 'Jane Doe', email: 'jane@example.com' },
      { name: 'John Doe', email: 'john@example.com', logins: 3 },
      { name: 'Mary Ann', email: 'mary@corp.io' },
    ]).insert(ctx.db);

    await create(posts);
    await into(posts).values([
      { id: 1, title: 'Running shoes', body: 'Fast runners love these' },
      { id: 2, title: 'Trail boots', body: 'Made for hiking up mountain trails' },
      { id: 3, title: 'Socks', body: null },
    ]).insert(ctx.db);
  });

  afterEach(async () => {
    await drop(posts);
    await drop(handles);
  });

  test('finds rows by a word', async () => {
    const rows = await from(users).where(e.search(users, 'jane')).all(ctx.db);
    sameType<typeof rows, User[]>();

    expect(names(rows)).toEqual(['Jane Doe']);
  });

  test('finds words by their stem, in the table\'s language', async () => {
    expect(await find('run')).toEqual([1]);
    expect(await find('runner')).toEqual([1]);
    expect(await find('hike trail')).toEqual([2]);
  });

  test('finds rows that have every word, each in any searchable column', async () => {
    expect(await find('shoes fast')).toEqual([1]);
    expect(await find('shoes mountain')).toEqual([]);
    expect(await search('doe')).toEqual(['Jane Doe', 'John Doe']);
  });

  test('finds words that are whole, rather than part of one', async () => {
    expect(await find('sho')).toEqual([]);
  });

  test('finds "quoted phrases"', async () => {
    expect(await find('"fast runners"')).toEqual([1]);
    expect(await find('"runners fast"')).toEqual([]);
  });

  test('finds phrases across the end of a column and the start of the next', async () => {
    expect(await find('"shoes fast"')).toEqual([1]);
  });

  test('finds either word with `or`', async () => {
    expect(await find('shoes or boots')).toEqual([1, 2]);
  });

  test('leaves out rows with words after a `-`', async () => {
    expect(await find('shoes or boots -mountain')).toEqual([1]);
  });

  test('ignores case and punctuation', async () => {
    expect(await find('  RUNNING,   Shoes! ')).toEqual([1]);
  });

  test('finds every row when there are no words, or only common ones', async () => {
    expect(await find('')).toEqual([1, 2, 3]);
    expect(await find(' \t ')).toEqual([1, 2, 3]);
    expect(await find('the')).toEqual([1, 2, 3]);
  });

  test('searches columns that are null', async () => {
    expect(await find('socks')).toEqual([3]);
  });

  test('keeps up with what rows are written', async () => {
    await from(posts).where(posts.id, '=', 3).update(ctx.db, { set: { title: 'Wool socks', body: 'Warm' } });

    expect(await find('wool warm')).toEqual([3]);
  });

  test('goes along with other conditions', async () => {
    const either = await from(users).where(e.or([e.search(users, 'mary'), e(users.logins, '>', 2)])).all(ctx.db);
    const both = await from(users).where(e.search(users, 'doe')).where(users.logins, '>', 2).all(ctx.db);

    expect(names(either)).toEqual(['John Doe', 'Mary Ann']);
    expect(names(both)).toEqual(['John Doe']);
  });

  test('searches a table under an alias', async () => {
    const people = users.as('people');
    const rows = await from(people).where(e.search(people, 'mary')).all(ctx.db);

    expect(names(rows)).toEqual(['Mary Ann']);
    // @ts-expect-error not part of the query
    expect(() => from(people).where(e.search(users, 'mary'))).toThrow('"users.searchable" isn\'t part of the query');
  });

  test('uses the index of the words', async () => {
    const plan = await explain(db => from(posts).where(e.search(posts, 'running shoes')).all(db));

    expect(plan).toContain('posts_searchable_idx');
  });

  test('searches case-insensitive text', async () => {
    await create(handles);
    await into(handles).values([{ id: 1, handle: 'JaneDoe' }, { id: 2, handle: 'mary_ann' }]).insert(ctx.db);

    expect(await from(handles).where(e.search(handles, 'janedoe')).select(handles.id).all(ctx.db)).toEqual([1]);
  });

  test('refuses tables with nothing searchable', () => {
    expect(() => e.search(tasks, 'prune')).toThrow('"tasks" has no searchable columns');
    expect(() => e.similarity(tasks, 'prune')).toThrow('"tasks" has no searchable columns');
  });

  test('only takes tables and text', () => {
    const typed = () => {
      // @ts-expect-error not a table
      e.search(users.name, 'jane');
      // @ts-expect-error not text
      e.search(users, 42);
      // @ts-expect-error not a table
      e.similarity(users.name, 'jane');
      // @ts-expect-error not text
      e.similarity(users, 42);
    };

    expect(typed).toBeFunction();
  });

  test('ranks rows by how well they match', async () => {
    await into(posts).values([
      { id: 4, title: 'Trail running shoes', body: 'Shoes for running on trails' },
    ]).insert(ctx.db);

    const ranked = (text: string) => from(posts)
      .where(e.search(posts, text))
      .orderBy(e.desc(e.similarity(posts, text)))
      .select(posts.id)
      .all(ctx.db);

    expect(await ranked('running shoes')).toEqual([4, 1]);
    expect(await ranked('shoes')).toEqual([4, 1]);
  });

  test('reads how well as a number, from 0 to 1', async () => {
    const rows = await from(posts)
      .select({ id: posts.id, rank: e.similarity(posts, 'running shoes') })
      .orderBy(posts.id)
      .all(ctx.db);
    sameType<typeof rows, { id: number, rank: number }[]>();

    expect(rows.map(row => row.id)).toEqual([1, 2, 3]);
    expect(rows[0]!.rank).toBeGreaterThan(0);
    expect(rows[0]!.rank).toBeLessThan(1);
    expect(rows.slice(1).map(row => row.rank)).toEqual([0, 0]);
  });

  test('reads 0 when there are no words', async () => {
    expect(await from(posts).select(e.similarity(posts, '')).all(ctx.db)).toEqual([0, 0, 0]);
  });

  test('compares how well', async () => {
    const rows = await from(users).where(e.similarity(users, 'jane doe'), '>', 0).all(ctx.db);

    expect(names(rows)).toEqual(['Jane Doe']);
    // @ts-expect-error not a number
    from(users).where(e.similarity(users, 'jane'), '>', 'very');
  });

  test('ranks a table under an alias', async () => {
    const people = users.as('people');

    expect(await from(people).orderBy(e.desc(e.similarity(people, 'mary'))).select(people.name).limit(1).all(ctx.db)).toEqual(['Mary Ann']);
    // @ts-expect-error not part of the query
    expect(() => from(people).orderBy(e.similarity(users, 'mary'))).toThrow('"users.searchable" isn\'t part of the query');
  });
});
