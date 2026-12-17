import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { type IDatabase, defineDatabase, from, into, t, table } from './orm.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { sameType, sample, suite } from './orm.fixture.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Decimal, now } from '@reasonable-stack/types';
import { basename, dirname, join } from 'node:path';
import { client } from '../src/clients/bun-postgres.js';
import { randomUUIDv7 } from 'node:crypto';
import { tmpdir } from 'node:os';
import { SQL } from 'bun';

type Definition = Parameters<typeof defineDatabase>[0];
type Schema = Definition['schema'];

const TABLES = ['things', 'others', 'people', 'spec_migrations'];

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// CATALOGS                                                                   //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const list = TABLES.slice(0, -1).map(name => `'${name}'`).join(', ');

const catalogOf = async (db: IDatabase) => ({
  columns: await db.exec(`
    SELECT table_name, column_name, data_type, character_maximum_length, numeric_precision, numeric_scale, is_nullable, column_default, is_identity, identity_generation, is_generated, generation_expression
    FROM information_schema.columns WHERE table_schema = current_schema() AND table_name IN (${list}) ORDER BY table_name, column_name`, []),
  constraints: await db.exec(`
    SELECT r.relname, c.conname, pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid WHERE r.relname IN (${list}) ORDER BY 1, 2`, []),
  indexes: await db.exec(`
    SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename IN (${list}) ORDER BY 1`, []),
});

const dropAll = async (db: IDatabase) => {
  for (const name of TABLES) await db.exec(`DROP TABLE IF EXISTS "${name}"`, []);
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// SPECS                                                                      //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const id = () => t('id').integer().primaryKey();
const name = () => t('name').string();

const things = table('things', { id: id(), name: name() });

suite('migrations', (ctx) => {
  let tmp: string;
  let dir: URL; // doesn't exist yet, and has no trailing slash

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'stack migrations-'));
    dir = pathToFileURL(join(tmp, 'priv/db'));
    await dropAll(ctx.db);
    ctx.sqls.length = 0;
  });

  afterEach(async () => {
    await dropAll(ctx.db);
    rmSync(tmp, { recursive: true });
  });

  const using = (schema: Schema) => defineDatabase({
    client: ctx.db.client,
    schema,
    migrations: { dir, table: 'spec_migrations' },
  });

  const nameOf = (url: URL) => basename(fileURLToPath(url), '.sql');
  const contents = (urls: URL[]) => urls.map(url => readFileSync(url, 'utf8'));
  const files = () => existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter(file => file !== 'migrations').toSorted() : [];
  const applied = async () => (await ctx.db.exec('SELECT id FROM spec_migrations ORDER BY id', [])).map(row => row['id']);
  const handwrite = (file: string, sql: string) => {
    const path = join(fileURLToPath(dir), file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, sql);
  };

  const migrateTo = async (schema: Schema) => {
    const { snapshot, migrate } = using(schema);
    const urls = await snapshot();
    await migrate(ctx.db);

    return urls;
  };

  // migrating ends up with the same database as creating it from scratch
  const expectSameAsFromScratch = async (schema: Schema) => {
    expect(await using(schema).snapshot()).toEqual([]);

    const migrated = await catalogOf(ctx.db);
    await dropAll(ctx.db);
    for (const sql of using(schema).genSchemaDDL()) await ctx.db.exec(sql, []);

    expect(migrated).toEqual(await catalogOf(ctx.db) as never);
  };

  const rows = async (from: string) => Array.from(await ctx.db.exec(`SELECT * FROM ${from}`, []), row => ({ ...row }));

  describe('snapshot', () => {
    const others = table('others', { id: id() }, { indexes: [{ columns: ['id'] }] });

    test('starts with the whole schema, a migration per table', async () => {
      const { snapshot, genSchemaDDL } = using({ things, others });
      const result = snapshot();
      sameType<typeof result, Promise<URL[]>>();
      const urls = await result;
      const [createThings, createOthers, indexOthers] = genSchemaDDL();

      expect(urls).toEqual([expect.any(URL), expect.any(URL)]);
      expect(urls.map(nameOf)).toEqual([expect.stringMatching(/^\d{14}_create_things$/), expect.stringMatching(/^\d{14}_create_others$/)]);
      expect(contents(urls)).toEqual([`${createThings};\n`, `${createOthers};\n\n${indexOthers};\n`]);
      expect(files()).toEqual([...urls.map(url => `migrations/${nameOf(url)}.sql`), 'schema.json']);
    });

    test('goes on with what changed', async () => {
      await using({ things, others }).snapshot();
      const urls = await using({ others, things: table('things', { id: id(), name: name(), note: t('note').text().nullable() }, { indexes: [{ columns: ['name'] }] }) }).snapshot();

      expect(urls.map(nameOf)).toEqual([expect.stringMatching(/^\d{14}_alter_things$/)]);
      expect(contents(urls)).toEqual(['ALTER TABLE "things" ADD COLUMN "note" TEXT;\n\nCREATE INDEX "things_name_idx" ON "things" ("name");\n']);
    });

    test('makes types available first, where columns come to be of them', async () => {
      const extended = (urls: URL[]) => contents(urls).map(sql => sql.startsWith('CREATE EXTENSION IF NOT EXISTS citext;\n\n'));
      const people = table('people', { id: id(), email: t('email').citext() });
      const retyped = table('things', { id: id(), name: t('name').citext() });
      const added = table('things', { id: id(), name: t('name').citext(), n: t('n').citext().nullable() });

      expect(extended(await using({ things, people }).snapshot())).toEqual([false, true]);
      expect(extended(await using({ people, things: retyped }).snapshot())).toEqual([true]);
      expect(extended(await using({ people, things: added }).snapshot())).toEqual([true]);
      expect(extended(await using({ things: added, people: table('people', { id: id(), email: t('email').citext(), note: t('note').text().nullable() }) }).snapshot())).toEqual([false]);
    });

    const searchableBy = (language: string, columns: ['name', ...'name'[]] | ['name', 'note'] = ['name']) => ({
      things: table('things', { id: id(), name: name(), note: t('note').text().nullable() }, { searchable: { language, columns } }),
    });
    const unsearchable = { things: table('things', { id: id(), name: name(), note: t('note').text().nullable() }) };

    test('makes tables searchable, words already there and all', async () => {
      await migrateTo(unsearchable);
      await ctx.db.exec('INSERT INTO things (id, name) VALUES (1, \'Running shoes\')', []);

      expect(contents(await migrateTo(searchableBy('english')))).toEqual([
        'ALTER TABLE "things" ADD COLUMN "searchable" TSVECTOR GENERATED ALWAYS AS (to_tsvector(\'english\', COALESCE("name", \'\'))) STORED;\n\n'
        + 'CREATE INDEX "things_searchable_idx" ON "things" USING gin ("searchable");\n',
      ]);
      expect(await ctx.db.exec('SELECT id FROM things WHERE searchable @@ websearch_to_tsquery(\'english\', \'run\')', [])).toEqual([{ id: 1 }]);
      await expectSameAsFromScratch(searchableBy('english'));
    });

    test('makes tables unsearchable', async () => {
      await migrateTo(searchableBy('english'));

      expect(contents(await migrateTo(unsearchable))).toEqual([
        'DROP INDEX "things_searchable_idx";\n\nALTER TABLE "things" DROP COLUMN "searchable";\n',
      ]);
      await expectSameAsFromScratch(unsearchable);
    });

    test('generates the words anew when the language or the columns change', async () => {
      await migrateTo(searchableBy('english'));
      await ctx.db.exec('INSERT INTO things (id, name, note) VALUES (1, \'Running shoes\', \'trail\')', []);
      const found = (query: string) => ctx.db.exec(`SELECT id FROM things WHERE searchable @@ websearch_to_tsquery('simple', '${query}')`, []);

      expect(contents(await migrateTo(searchableBy('simple', ['name', 'note'])))).toEqual([
        'DROP INDEX "things_searchable_idx";\n\n'
        + 'ALTER TABLE "things" DROP COLUMN "searchable";\n\n'
        + 'ALTER TABLE "things" ADD COLUMN "searchable" TSVECTOR GENERATED ALWAYS AS (to_tsvector(\'simple\', COALESCE("name", \'\')) || to_tsvector(\'simple\', COALESCE("note", \'\'))) STORED;\n\n'
        + 'CREATE INDEX "things_searchable_idx" ON "things" USING gin ("searchable");\n',
      ]);
      expect(await found('running')).toEqual([{ id: 1 }]);
      expect(await found('trail')).toEqual([{ id: 1 }]);
      await expectSameAsFromScratch(searchableBy('simple', ['name', 'note']));
    });

    test('trades the trigram indexes of searchable columns for words', async () => {
      // what 0.8.0 made of `searchable: ['name']`
      await migrateTo({ things: table('things', { id: id(), name: name(), note: t('note').text().nullable() }, {
        indexes: [{ name: 'things_name_trgm_idx', columns: ['name gin_trgm_ops'], using: 'gin' }],
      }) });

      expect(contents(await migrateTo(searchableBy('english')))).toEqual([
        'DROP INDEX "things_name_trgm_idx";\n\n'
        + 'ALTER TABLE "things" ADD COLUMN "searchable" TSVECTOR GENERATED ALWAYS AS (to_tsvector(\'english\', COALESCE("name", \'\'))) STORED;\n\n'
        + 'CREATE INDEX "things_searchable_idx" ON "things" USING gin ("searchable");\n',
      ]);
      await expectSameAsFromScratch(searchableBy('english'));
    });

    test('creates searchable tables along with what searches them', async () => {
      const people = table('people', { id: id(), name: name() }, { searchable: { language: 'english', columns: ['name'] } });
      const [created] = contents(await migrateTo({ people }));

      expect(created).toStartWith('CREATE TABLE "people"');
      expect(created).toContain('"searchable" TSVECTOR GENERATED ALWAYS AS (to_tsvector(\'english\', COALESCE("name", \'\'))) STORED');
      expect(created).toEndWith('CREATE INDEX "people_searchable_idx" ON "people" USING gin ("searchable");\n');
    });

    test('goes on with many changes', async () => {
      await using({ things, others }).snapshot();
      const people = table('people', { id: id() });
      const urls = await using({ people, others, things: table('things', { id: id() }) }).snapshot();

      expect(urls.map(nameOf)).toEqual([expect.stringMatching(/_alter_things$/), expect.stringMatching(/_create_people$/)]);
    });

    test('goes on with what\'s gone', async () => {
      await using({ things, others }).snapshot();
      const urls = await using({ things }).snapshot();

      expect(urls.map(nameOf)).toEqual([expect.stringMatching(/^\d{14}_drop_others$/)]);
      expect(contents(urls)).toEqual(['DROP TABLE "others";\n']);
    });

    test('does nothing when nothing changed', async () => {
      await using({ things }).snapshot();
      const before = files();

      expect(await using({ things }).snapshot()).toEqual([]);
      expect(files()).toEqual(before);
    });

    test('does nothing when there\'s nothing', async () => {
      expect(await using({ }).snapshot()).toEqual([]);
      expect(files()).toEqual([]);
    });

    test('doesn\'t mind the order of columns, indexes nor tables', async () => {
      const a = { things: table('things', { id: id(), name: name() }, { indexes: [{ columns: ['name'] }, { columns: ['id', 'name'] }] }), others };
      const b = { others, things: table('things', { name: name(), id: id() }, { indexes: [{ columns: ['id', 'name'] }, { columns: ['name'] }] }) };
      await using(a).snapshot();

      expect(await using(b).snapshot()).toEqual([]);
    });

    test('keeps migrations in the order they were generated', async () => {
      await using({ things, others }).snapshot();
      await using({ others }).snapshot();
      await using({ things, others }).snapshot();

      expect(files().map(file => file.replace(/\d{1,}_/, ''))).toEqual(['migrations/create_things.sql', 'migrations/create_others.sql', 'migrations/drop_things.sql', 'migrations/create_things.sql', 'schema.json']);
    });

    test('keeps them in order even when the clock is behind', async () => {
      handwrite('migrations/99981231235959_future.sql', '');
      handwrite('schema.json', JSON.stringify({ tables: [] }));
      await using({ things, others }).snapshot();

      expect(files()).toEqual(['migrations/99981231235959_future.sql', 'migrations/99981231235960_create_things.sql', 'migrations/99981231235961_create_others.sql', 'schema.json']);
    });

    test.each([['Some Things', 'create_some_things'], ['../things"', 'create_things'], ['coisas_é', 'create_coisas'], ['日本', 'create']])('names a migration after %p', async (name, expected) => {
      const [url] = await using({ weird: table(name, { id: id() }) }).snapshot();

      expect(nameOf(url!)).toMatch(new RegExp(`^\\d{14}_${expected}$`));
    });

    test('takes a directory that ends in a slash', async () => {
      dir = new URL(`${dir.href}/`);
      await using({ things }).snapshot();

      expect(files()).toHaveLength(2);
    });

    test('refuses to start over when the snapshot is missing', async () => {
      const [url] = await using({ things }).snapshot();
      rmSync(join(fileURLToPath(dir), 'schema.json'));

      await expect(using({ things }).snapshot()).rejects.toThrow('schema.json');
      expect(files()).toEqual([`migrations/${basename(fileURLToPath(url!))}`]);
    });

    test('refuses a schema that can\'t be created', async () => {
      const twice = table('things', { id: id() }, { indexes: [{ columns: ['id'] }, { columns: ['id'], unique: true }] });

      await expect(using({ twice }).snapshot()).rejects.toThrow('"things_id_idx"');
      expect(existsSync(dir)).toBe(false);
    });

    test('refuses migrations of another database', async () => {
      handwrite('schema.json', JSON.stringify({ dialect: 'sqlite', tables: [] }));

      await expect(using({ things }).snapshot()).rejects.toThrow('sqlite');
    });

    test('goes on from a snapshot that tells it\'s for postgres', async () => {
      handwrite('schema.json', JSON.stringify({ dialect: 'postgres', tables: [] }));
      await using({ things }).snapshot();

      expect(JSON.parse(readFileSync(join(fileURLToPath(dir), 'schema.json'), 'utf8'))).not.toHaveProperty('dialect');
    });
  });

  describe('migrate', () => {
    test('runs what\'s pending, once', async () => {
      const { snapshot, migrate } = using({ things });
      const [url] = await snapshot();
      const result = migrate(ctx.db);
      sameType<typeof result, Promise<void>>();
      await result;
      await into(things).values({ id: 1, name: 'a' }).insert(ctx.db);
      await migrate(ctx.db);

      expect(await applied()).toEqual([basename(fileURLToPath(url!), '.sql')]);
      expect(await from(things).count(ctx.db)).toBe(1);

      const [row] = await ctx.db.exec('SELECT applied_at FROM spec_migrations', []);
      expect(row!['applied_at']).not.toBeNull();
    });

    test('runs them in order', async () => {
      handwrite('migrations/2_b.sql', 'INSERT INTO things VALUES (2)');
      handwrite('migrations/1_a.sql', 'CREATE TABLE things (id INTEGER)');
      handwrite('migrations/3_c.sql', 'INSERT INTO things SELECT id + 1 FROM things');
      await using({ }).migrate(ctx.db);

      expect(await applied()).toEqual(['1_a', '2_b', '3_c']);
      expect((await rows('things')).map(row => Number(row['id']))).toEqual([2, 3]);
    });

    test('runs those that came in late', async () => {
      handwrite('migrations/1_a.sql', 'CREATE TABLE things (id INTEGER)');
      handwrite('migrations/3_c.sql', 'INSERT INTO things VALUES (3)');
      await using({ }).migrate(ctx.db);
      handwrite('migrations/2_b.sql', 'INSERT INTO things VALUES (2)');
      await using({ }).migrate(ctx.db);

      expect(await applied()).toEqual(['1_a', '2_b', '3_c']);
    });

    test('runs each once, even when run many times at once', async () => {
      handwrite('migrations/1_a.sql', 'CREATE TABLE things (id INTEGER)');
      handwrite('migrations/2_b.sql', 'INSERT INTO things VALUES (1)');
      handwrite('migrations/3_c.sql', 'INSERT INTO things VALUES (2)');
      await Promise.all(Array.from({ length: 5 }, () => using({ }).migrate(ctx.db)));

      expect(await rows('things')).toHaveLength(2);
    });

    test('takes many statements, comments and odd characters', async () => {
      handwrite('migrations/1_a.sql', `-- first; things
CREATE TABLE things (name TEXT);
/* then; some */ INSERT INTO things VALUES ('a;b'), ('$1 ?1 {name}'); -- done`);
      await using({ }).migrate(ctx.db);

      expect((await rows('things')).map(row => row['name'])).toEqual(['a;b', '$1 ?1 {name}']);
    });

    test.each([['nothing', ''], ['comments', '-- nothing; here\n'], ['a comment that doesn\'t end', '-- nothing'], ['a trailing semicolon', 'SELECT 1;\n']])('takes %s', async (_, sql) => {
      handwrite('migrations/1_a.sql', sql);
      await using({ }).migrate(ctx.db);

      expect(await applied()).toEqual(['1_a']);
    });

    test('undoes the one that fails, and stops there', async () => {
      handwrite('migrations/1_a.sql', 'CREATE TABLE things (id INTEGER)');
      handwrite('migrations/2_b.sql', 'INSERT INTO things VALUES (1); CREATE TABLE others (id INTEGER); SELECT nope;');
      handwrite('migrations/3_c.sql', 'INSERT INTO things VALUES (3)');
      await expect(using({ }).migrate(ctx.db)).rejects.toThrow('2_b');

      expect(await applied()).toEqual(['1_a']);
      expect(await rows('things')).toEqual([]);
      await expect(rows('others')).rejects.toThrow();

      handwrite('migrations/2_b.sql', 'INSERT INTO things VALUES (1)');
      await using({ }).migrate(ctx.db);
      expect(await applied()).toEqual(['1_a', '2_b', '3_c']);
    });

    test('says why one failed', async () => {
      handwrite('migrations/1_a.sql', 'SELECT nope');

      await expect(using({ }).migrate(ctx.db)).rejects.toMatchObject({ message: expect.stringContaining('nope'), cause: expect.any(Error) });
    });

    test('runs inside a transaction', async () => {
      handwrite('migrations/1_a.sql', 'CREATE TABLE things (id INTEGER)');
      await ctx.db.transaction(async (tx) => {
        await using({ }).migrate(tx);
        throw new Error('oops');
      }).catch(() => { });

      await expect(rows('things')).rejects.toThrow();
    });

    test('refuses a directory that isn\'t there', async () => {
      await expect(using({ }).migrate(ctx.db)).rejects.toThrow('ENOENT');
    });

    test('names its table as told, or else after what it is', async () => {
      handwrite('migrations/1_a.sql', '');
      await ctx.db.exec('DROP TABLE IF EXISTS schema_migrations', []);
      await defineDatabase({ client: ctx.db.client, schema: { }, migrations: { dir } }).migrate(ctx.db);

      expect(await rows('schema_migrations')).toHaveLength(1);
      await ctx.db.exec('DROP TABLE schema_migrations', []);
    });
  });

  // // // // // // // // // // // // // // // // // // // // // // // // // //
  // CHANGES                                                                 //
  // // // // // // // // // // // // // // // // // // // // // // // // // //

  type Case = [what: string, before: Schema, after: Schema];

  const others = table('others', { id: id(), n: t('n').integer({ unsigned: true }) }, { indexes: [{ columns: ['n'] }] });
  const withN = (n: any) => ({ things: table('things', { id: id(), name: name(), n }) });

  // each also goes the other way around
  const both: Case[] = [
    ['a table',                    { things },                            { things, others }],
    ['a nullable column',          { things },                            withN(t('n').integer().nullable())],
    ['a required column',          { things },                            withN(t('n').integer().default(7))],
    ['an unsigned column',         { things },                            withN(t('n').integer({ unsigned: true }).default(7))],
    ['a unique column',            { things },                            withN(t('n').integer().nullable().unique())],
    ['a case-insensitive column', { things },                           withN(t('n').citext().nullable())],
    ['a case-insensitive table',  { things },                           { things, others: table('others', { id: id(), name: t('name').citext() }) }],
    ['case-insensitivity',        { things },                           { things: table('things', { id: id(), name: t('name').citext() }) }],
    ['an index',                   { things },                            { things: table('things', { id: id(), name: name() }, { indexes: [{ columns: ['name'] }] }) }],
    ['an index and its column',    { things },                            { things: table('things', { id: id(), name: name(), n: t('n').integer().nullable() }, { indexes: [{ columns: ['n'] }] }) }],
    ['what an index is like',      { things: table('things', { id: id(), name: name() }, { indexes: [{ columns: ['name'] }] }) }, { things: table('things', { id: id(), name: name() }, { indexes: [{ columns: ['name'], unique: true, where: 'id > 0' }] }) }],
    ['uniqueness',                 { things },                            { things: table('things', { id: id(), name: name().unique() }) }],
    ['nullability',                { things },                            { things: table('things', { id: id(), name: name().nullable() }) }],
    ['nullability and indexes',    { things: table('things', { id: id(), name: name() }, { indexes: [{ columns: ['name'] }] }) }, { things: table('things', { id: id(), name: name().nullable() }, { indexes: [{ columns: ['name'] }] }) }],
    ['signedness',                 withN(t('n').integer().default(7)),    withN(t('n').integer({ unsigned: true }).default(7))],
    ['length',                     { things },                            { things: table('things', { id: id(), name: t('name').string({ length: 300 }) }) }],
    ['a numeric type',             withN(t('n').integer().default(7)),    withN(t('n').float().default(7))],
    ['an integer type',            withN(t('n').integer().default(7)),    withN(t('n').bigint().default(7n))],
    ['precision',                  withN(t('n').decimal({ precision: 5, scale: 2 }).default(Decimal.from('7.00'))), withN(t('n').decimal({ precision: 9, scale: 3 }).default(Decimal.from('7.000')))],
    ['whether it autoincrements',  { things },                            { things: table('things', { id: id().autoincrement(), name: name() }) }],
    ['the primary key',            { things },                            { things: table('things', { id: id(), name: t('name').string().primaryKey() }) }],
    ['whether there\'s a primary key', { things },                        { things: table('things', { id: t('id').integer(), name: name() }) }],
    ['a part of the primary key',  { things },                            { things: table('things', { id: id(), name: name(), n: t('n').integer().primaryKey().default(7) }) }],
    ['the order of the primary key', { things: table('things', { id: id(), name: name().primaryKey() }) }, { things: table('things', { name: name().primaryKey(), id: id() }) }],
    ['many things', { things }, { others, things: table('things', {
      id: id().autoincrement(),
      name: t('name').string({ length: 300 }).nullable(),
      n: t('n').integer({ unsigned: true }).default(7),
      m: t('m').text().nullable().unique(),
    }, { indexes: [{ columns: ['name', 'n'], where: 'n > 0' }] }) }],
  ];

  const cases = [...both, ...both.map(([what, before, after]): Case => [`${what}, the other way around`, after, before])];

  describe('changes', () => {
    test.each(cases)('%s', async (_, before, after) => {
      await migrateTo(before);
      // every column but these has a default, or is nullable
      await into(before['things'] as any).values({ id: 1, name: 'a' }).insert(ctx.db);
      await migrateTo(after);

      const row = await from(after['things']!).one(ctx.db) as Record<string, unknown>;
      expect(row).toMatchObject({ id: 1, name: 'a' });
      if ('n' in row && 'n' in before['things']! && row['n'] !== null) expect(Number(row['n'])).toBe(7);

      await expectSameAsFromScratch(after);
    });

    test('a type that values don\'t fit in fails, rather than change them', async () => {
      await migrateTo({ things });
      await into(things).values({ id: 1, name: 'a name' }).insert(ctx.db);

      await expect(migrateTo({ things: table('things', { id: id(), name: t('name').integer() }) })).rejects.toThrow('alter_things');
      expect(await rows('things')).toHaveLength(1);
    });

    test('a length that values don\'t fit in fails, rather than cut them', async () => {
      await migrateTo({ things });
      await into(things).values({ id: 1, name: 'a name' }).insert(ctx.db);
      await expect(migrateTo({ things: table('things', { id: id(), name: t('name').string({ length: 3 }) }) })).rejects.toThrow();

      expect(await rows('things')).toMatchObject([{ name: 'a name' }]);
    });

    test('counts up from what\'s there once it autoincrements', async () => {
      const after = table('things', { id: id().autoincrement(), name: name() });
      await migrateTo({ things });
      await into(things).values([{ id: 1, name: 'a' }, { id: 5, name: 'b' }]).insert(ctx.db);
      await migrateTo({ things: after });

      expect(await into(after).values({ name: 'c' } as never).insert(ctx.db)).toMatchObject([{ id: 6 }]);
    });

    test('numbers existing rows when adding a column that autoincrements', async () => {
      const before = table('things', { name: name() });
      const after = table('things', { name: name(), id: id().autoincrement() });
      await migrateTo({ before });
      await into(before).values([{ name: 'a' }, { name: 'b' }]).insert(ctx.db);
      await migrateTo({ after });

      expect((await from(after).orderBy(after.id).all(ctx.db)).map(row => row.id)).toEqual([1, 2]);
      await expectSameAsFromScratch({ after });
    });

    test('takes any name', async () => {
      const weird = (extra: object) => table('th"ing\'s', { id: t('i"d').integer().primaryKey(), n: t('n\'"').integer({ unsigned: true }).default(1), ...extra });
      await ctx.db.exec('DROP TABLE IF EXISTS "th""ing\'s"', []);
      await migrateTo({ weird: weird({ }) });
      await migrateTo({ weird: weird({ m: t('m"\'').string().default('it\'s "m"') }) });
      await migrateTo({ weird: weird({ m: t('m"\'').string().nullable() }) });
      await migrateTo({ weird: table('th"ing\'s', { id: t('i"d').integer().primaryKey().autoincrement(), n: t('n\'"').integer() }) });
      await ctx.db.exec('DROP TABLE "th""ing\'s"', []);
    });
  });

  describe('required columns', () => {
    const { binary: _, ...plain } = sample;

    const defaults = {
      bigint:    t('a_bigint').bigint().default(plain.bigint),
      boolean:   t('a_boolean').boolean().default(plain.boolean),
      date:      t('a_date').date().default(plain.date),
      decimal:   t('a_decimal').decimal({ precision: 12, scale: 2 }).default(plain.decimal),
      enum:      t('an_enum').enum(['a', 'b']).default(plain.enum),
      float:     t('a_float').float().default(plain.float),
      integer:   t('an_integer').integer().default(plain.integer),
      json:      t('a_json').json().default(plain.json),
      record:    t('a_record').record().default(plain.record),
      string:    t('a_string').string().default(plain.string),
      text:      t('a_text').text().default('a\\b\n\'c\''),
      timestamp: t('a_timestamp').timestamp().default(plain.timestamp),
      uuid:      t('a_uuid').uuidv7().default(plain.uuid),
      embed:     t('an_embed').embedsOne({ at: t('happened_at').timestamp() }).default({ at: plain.timestamp }),
      list:      t('a_list').embedsMany({ at: t('happened_at').timestamp() }).default([]),
    };

    test('are filled in by their default', async () => {
      const after = table('things', { id: id(), name: name(), ...defaults });
      await migrateTo({ things });
      await into(things).values({ id: 1, name: 'a' }).insert(ctx.db);
      await migrateTo({ after });

      expect(await from(after).one(ctx.db)).toEqual({ id: 1, name: 'a', ...plain, text: 'a\\b\n\'c\'', embed: { at: plain.timestamp }, list: [], __version: 1 });
      await expectSameAsFromScratch({ after });
    });

    test('are filled in by their default where they were null', async () => {
      const before = withN(t('n').integer().nullable());
      const after = withN(t('n').integer().default(7));
      await migrateTo(before);
      await into(before.things).values([{ id: 1, name: 'a', n: null }, { id: 2, name: 'b', n: 2 }] as never).insert(ctx.db);
      await migrateTo(after);

      expect((await from(after.things).orderBy(after.things.id).all(ctx.db)).map(row => row['n'])).toEqual([7, 2]);
    });

    test('fail where they were null and have no default', async () => {
      const before = withN(t('n').integer().nullable());
      await migrateTo(before);
      await into(before.things).values({ id: 1, name: 'a', n: null } as never).insert(ctx.db);

      await expect(migrateTo(withN(t('n').integer()))).rejects.toThrow();
      expect(await rows('things')).toMatchObject([{ n: null }]);
    });

    test.each([
      ['no default',          t('n').integer()],
      ['a generated value',   t('n').timestamp().generated({ on: 'insert' })],
      ['a function',          t('n').timestamp().default(now)],
      ['another function',    t('n').uuidv7().default(randomUUIDv7)],
      ['a binary',            t('n').binary().default(sample.binary)],
    ])('are refused given %s', async (_, n) => {
      await using({ things }).snapshot();
      const before = [files(), readFileSync(join(fileURLToPath(dir), 'schema.json'), 'utf8')];

      await expect(using(withN(n)).snapshot()).rejects.toThrow('"things.n" is required');
      expect([files(), readFileSync(join(fileURLToPath(dir), 'schema.json'), 'utf8')]).toEqual(before);
    });

    test('need no default in a new table', async () => {
      expect(await using(withN(t('n').timestamp().default(now))).snapshot()).toHaveLength(1);
    });
  });

  describe('tables from before rows had versions', () => {
    const column = (name: string, type: string, rest: object = { }) => ({ name, type, ...rest });

    // as they were left by the last migration written back then
    const unversioned = async () => {
      handwrite('migrations/1_create_things.sql', 'CREATE TABLE "things" ("id" INTEGER NOT NULL PRIMARY KEY, "name" VARCHAR(255) NOT NULL);\n');
      handwrite('schema.json', JSON.stringify({ tables: [
        { name: 'things', columns: [column('id', 'INTEGER', { primaryKey: true }), column('name', 'VARCHAR(255)')], indexes: [] },
      ] }));
      await using({ things }).migrate(ctx.db);
      await ctx.db.exec('INSERT INTO things (id, name) VALUES (1, \'a\')', []);
    };

    test('gain them, and existing rows are at their first', async () => {
      await unversioned();

      expect(contents(await migrateTo({ things }))).toEqual(['ALTER TABLE "things" ADD COLUMN "__version" INTEGER NOT NULL DEFAULT 1;\n']);
      expect(await from(things).all(ctx.db)).toEqual([{ id: 1, name: 'a', __version: 1 }]);
      await expectSameAsFromScratch({ things });
    });

    test('still take inserts that don\'t know of them', async () => {
      await unversioned();
      await migrateTo({ things });
      await ctx.db.exec('INSERT INTO things (id, name) VALUES (2, \'b\')', []);

      expect(await from(things).where(things.id, '=', 2).one(ctx.db)).toEqual({ id: 2, name: 'b', __version: 1 });
    });

    test('can lose a column at the same time', async () => {
      const less = table('things', { id: id() });
      await unversioned();
      await migrateTo({ less });

      expect(await from(less).all(ctx.db)).toEqual([{ id: 1, __version: 1 }]);
      await expectSameAsFromScratch({ less });
    });

    test('still can\'t rename a column', async () => {
      await unversioned();
      const renamed = table('things', { id: id(), title: t('title').string().nullable() });

      await expect(using({ renamed }).snapshot()).rejects.toThrow('"things" gains "title" and loses "name"');
    });

    test('leave the one that tracks migrations out of it', async () => {
      await migrateTo({ things });
      const columns = await ctx.db.exec('SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = \'spec_migrations\'', []);

      expect(columns.map(row => row['column_name']).toSorted()).toEqual(['applied_at', 'id']);
    });
  });

  describe('losing and gaining at once', () => {
    const renamed = table('things', { id: id(), title: t('title').string().nullable() });

    test('is refused for columns', async () => {
      await using({ things }).snapshot();
      const before = [files(), readFileSync(join(fileURLToPath(dir), 'schema.json'), 'utf8')];

      await expect(using({ renamed }).snapshot()).rejects.toThrow('"things" gains "title" and loses "name"');
      expect([files(), readFileSync(join(fileURLToPath(dir), 'schema.json'), 'utf8')]).toEqual(before);
    });

    test('is refused for tables', async () => {
      await using({ things }).snapshot();

      await expect(using({ others }).snapshot()).rejects.toThrow('The schema gains "others" and loses "things"');
    });

    test('is fine in different tables', async () => {
      const more = table('others', { id: id(), n: t('n').integer({ unsigned: true }), m: t('m').text().nullable() }, { indexes: [{ columns: ['n'] }] });
      const less = table('things', { id: id() });
      await migrateTo({ things, others });
      await migrateTo({ less, more });

      await expectSameAsFromScratch({ less, more });
    });

    test('is done by expanding, and then contracting', async () => {
      const expanded = table('things', { id: id(), name: name(), title: t('title').string().nullable() });
      const contracted = table('things', { id: id(), title: t('title').string() });
      await migrateTo({ things });
      await into(things).values({ id: 1, name: 'a' }).insert(ctx.db);
      await migrateTo({ expanded });
      handwrite('migrations/99981231235959_fill_in_titles.sql', 'UPDATE things SET title = name');
      await using({ expanded }).migrate(ctx.db);
      await migrateTo({ contracted });

      expect(await from(contracted).all(ctx.db)).toEqual([{ id: 1, title: 'a', __version: 1 }]);
      await expectSameAsFromScratch({ contracted });
    });
  });
});

describe('defineDatabase', () => {
  test('refuses migrations without a directory for them', async () => {
    const { harness, snapshot, migrate } = defineDatabase({ client, schema: { things } });
    const db = await harness(new SQL('postgres://postgres:postgres@localhost:5432/stack_test'));

    await expect(snapshot()).rejects.toThrow('migrations');
    await expect(migrate(db)).rejects.toThrow('migrations');
    await db.close();
  });
});
