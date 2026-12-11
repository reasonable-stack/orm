import { type IDatabase, defineDatabase, e, from, into, t, table } from './orm.js';
import { type Table, NAME } from '../src/expression.js';
import { type User, sameType, suite, tasks, users } from './orm.fixture.js';
import { beforeEach, expect, test } from 'bun:test';

const handles = table('handles', { id: t('id').integer().primaryKey(), handle: t('handle').citext() }, { searchable: ['handle'] });

const names = (rows: { name: string }[]) => rows.map(row => row.name).toSorted();

const search = (db: IDatabase, text: string) => from(users).where(e.search(users, text)).all(db).then(names);

suite('search', (ctx) => {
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

  // a table of a test's own, dropped once it's done
  const using = async <T extends Table>(created: T, fn: () => Promise<void>) => {
    for (const sql of defineDatabase({ client: ctx.db.client, schema: { created } }).genSchemaDDL()) await ctx.db.exec(sql, []);

    try {
      await fn();
    } finally {
      await ctx.db.exec(`DROP TABLE "${created[NAME]}"`, []);
    }
  };

  beforeEach(async () => {
    await into(users).values([
      { name: 'Jane Doe', email: 'jane@example.com' },
      { name: 'John Doe', email: 'john@example.com', logins: 3 },
      { name: 'Mary Ann', email: 'mary@corp.io' },
    ]).insert(ctx.db);
  });

  // s0
  test('finds rows by a word', async () => {
    const rows = await from(users).where(e.search(users, 'jane')).all(ctx.db);
    sameType<typeof rows, User[]>();

    expect(names(rows)).toEqual(['Jane Doe']);
  });

  // s1
  test('finds rows by part of a word, in any searchable column', async () => {
    expect(await search(ctx.db, 'ohn')).toEqual(['John Doe']);
    expect(await search(ctx.db, 'corp')).toEqual(['Mary Ann']);
  });

  // s2
  test('finds rows that have every word, each in any searchable column', async () => {
    expect(await search(ctx.db, 'doe example')).toEqual(['Jane Doe', 'John Doe']);
    expect(await search(ctx.db, 'doe jane@')).toEqual(['Jane Doe']);
    expect(await search(ctx.db, 'jane corp')).toEqual([]);
  });

  // s3
  test('ignores case and extra spaces', async () => {
    expect(await search(ctx.db, '  JANE   dOe ')).toEqual(['Jane Doe']);
  });

  // s4
  test('takes %, _ and \\ as they are', async () => {
    await into(users).values([
      { name: '100% Real', email: 'real@example.com' },
      { name: 'Under Score', email: 'under_score@example.com' },
      { name: 'Back\\slash', email: 'back@example.com' },
    ]).insert(ctx.db);

    expect(await search(ctx.db, '%')).toEqual(['100% Real']);
    expect(await search(ctx.db, '_')).toEqual(['Under Score']);
    expect(await search(ctx.db, '\\')).toEqual(['Back\\slash']);
    expect(await search(ctx.db, 'ja%e')).toEqual([]);
  });

  // s5
  test('finds every row when there are no words', async () => {
    expect(await search(ctx.db, '')).toEqual(['Jane Doe', 'John Doe', 'Mary Ann']);
    expect(await search(ctx.db, ' \t ')).toEqual(['Jane Doe', 'John Doe', 'Mary Ann']);
  });

  // s6
  test('goes along with other conditions', async () => {
    const either = await from(users).where(e.or([e.search(users, 'mary'), e(users.logins, '>', 2)])).all(ctx.db);
    const both = await from(users).where(e.search(users, 'doe')).where(users.logins, '>', 2).all(ctx.db);

    expect(names(either)).toEqual(['John Doe', 'Mary Ann']);
    expect(names(both)).toEqual(['John Doe']);
  });

  // s7
  test('searches a table under an alias', async () => {
    const people = users.as('people');
    const rows = await from(people).where(e.search(people, 'mary')).all(ctx.db);

    expect(names(rows)).toEqual(['Mary Ann']);
    // @ts-expect-error not part of the query
    expect(() => from(people).where(e.search(users, 'mary'))).toThrow('"users.name" isn\'t part of the query');
  });

  // s8
  test('uses the trigram indexes', async () => {
    const plan = await explain(db => from(users).where(e.search(users, 'jane doe')).all(db));

    expect(plan).toContain('users_name_trgm_idx');
    expect(plan).toContain('users_email_trgm_idx');
  });

  // s9
  test('searches case-insensitive text, with its indexes', async () => {
    await using(handles, async () => {
      await into(handles).values([{ id: 1, handle: 'JaneDoe' }, { id: 2, handle: 'mary_ann' }]).insert(ctx.db);

      expect(await from(handles).where(e.search(handles, 'janed')).select(handles.id).all(ctx.db)).toEqual([1]);

      const plan = await explain(db => from(handles).where(e.search(handles, 'janed')).all(db));

      expect(plan).toContain('handles_handle_trgm_idx');
    });
  });

  // s10
  test('refuses tables with nothing searchable', () => {
    expect(() => e.search(tasks, 'prune')).toThrow('"tasks" has no searchable columns');
    expect(() => e.similarity(tasks, 'prune')).toThrow('"tasks" has no searchable columns');
  });

  // s11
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

  // s12
  test('ranks rows by how similar their most similar column is', async () => {
    await into(users).values([
      { name: 'Janet Jackson', email: 'janet@corp.io' },
      { name: 'Jo', email: 'jo@x.io' },
    ]).insert(ctx.db);

    const ranked = (text: string) => from(users)
      .where(e.search(users, text))
      .orderBy(e.desc(e.similarity(users, text)))
      .select(users.name)
      .all(ctx.db);

    expect(await ranked('jane')).toEqual(['Jane Doe', 'Janet Jackson']);
    expect(await ranked('jo')).toEqual(['Jo', 'John Doe']);
    expect(await ranked('jane do')).toEqual(['Jane Doe']);
  });

  // s13
  test('reads how similar as a number, from 0 to 1', async () => {
    const rows = await from(users)
      .select({ name: users.name, rank: e.similarity(users, 'mary ann') })
      .orderBy(users.name)
      .all(ctx.db);
    sameType<typeof rows, { name: string, rank: number }[]>();

    expect(rows).toEqual([
      { name: 'Jane Doe', rank: 0 },
      { name: 'John Doe', rank: 0 },
      { name: 'Mary Ann', rank: 1 },
    ]);
  });

  // s14
  test('compares how similar', async () => {
    const rows = await from(users).where(e.similarity(users, 'jane'), '>', 0.5).all(ctx.db);

    expect(names(rows)).toEqual(['Jane Doe']);
    // @ts-expect-error not a number
    from(users).where(e.similarity(users, 'jane'), '>', 'very');
  });

  // s15
  test('reads 0 where the columns are null', async () => {
    const bios = table('bios', { id: t('id').integer().primaryKey(), bio: t('bio').text().nullable() }, { searchable: ['bio'] });

    await using(bios, async () => {
      await into(bios).values([{ id: 1, bio: null }, { id: 2, bio: 'jane' }]).insert(ctx.db);

      expect(await from(bios).select({ id: bios.id, rank: e.similarity(bios, 'jane') }).orderBy(bios.id).all(ctx.db))
        .toEqual([{ id: 1, rank: 0 }, { id: 2, rank: 1 }]);
    });
  });

  // s16
  test('ranks case-insensitive text', async () => {
    await using(handles, async () => {
      await into(handles).values([{ id: 1, handle: 'JaneDoe' }, { id: 2, handle: 'Jane' }]).insert(ctx.db);

      expect(await from(handles).orderBy(e.desc(e.similarity(handles, 'JANE'))).select(handles.id).all(ctx.db)).toEqual([2, 1]);
    });
  });

  // s17
  test('ranks a table under an alias', async () => {
    const people = users.as('people');

    expect(await from(people).orderBy(e.desc(e.similarity(people, 'mary'))).select(people.name).limit(1).all(ctx.db)).toEqual(['Mary Ann']);
    // @ts-expect-error not part of the query
    expect(() => from(people).orderBy(e.similarity(users, 'mary'))).toThrow('"users.name" isn\'t part of the query');
  });
});
