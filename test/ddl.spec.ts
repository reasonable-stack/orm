import { type IDatabase, defineDatabase, from, into, t, table } from './orm.js';
import { client } from '../src/clients/bun-postgres.js';
import { type Decimal, z } from '@reasonable-stack/types';
import { suite, tasks, users } from './orm.fixture.js';
import { describe, expect, test } from 'bun:test';
import { defineType } from '../src/column.js';

type Schema = Parameters<typeof defineDatabase>[0]['schema'];

const ddl = (schema: Schema) => defineDatabase({ client, schema }).genSchemaDDL();

const anything = { columns: ['n'] };

describe('genSchemaDDL', () => {
  test('creates tables and indexes', () => {
    expect(ddl({ users, tasks })).toEqual([
      `CREATE TABLE "users" (
  "id" UUID NOT NULL PRIMARY KEY,
  "name" VARCHAR(64) NOT NULL,
  "email" VARCHAR(255) NOT NULL,
  "auth" JSONB,
  "role" VARCHAR(5) NOT NULL,
  "logins" INTEGER NOT NULL CHECK ("logins" >= 0),
  "created_at" TIMESTAMPTZ NOT NULL,
  "updated_at" TIMESTAMPTZ NOT NULL,
  "__version" INTEGER NOT NULL DEFAULT 1,
  "searchable" TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', COALESCE("name", '')) || to_tsvector('english', COALESCE("email", ''))) STORED
)`,
      'CREATE UNIQUE INDEX "users_email_idx" ON "users" ("email")',
      'CREATE INDEX "users_searchable_idx" ON "users" USING gin ("searchable")',
      `CREATE TABLE "tasks" (
  "id" UUID NOT NULL PRIMARY KEY,
  "parent_id" UUID,
  "status" VARCHAR(9) NOT NULL,
  "payload" JSONB NOT NULL,
  "attempts" INTEGER NOT NULL CHECK ("attempts" >= 0),
  "max_attempts" INTEGER NOT NULL CHECK ("max_attempts" >= 0),
  "events" JSONB NOT NULL,
  "idempotency_key" VARCHAR(255),
  "created_at" TIMESTAMPTZ NOT NULL,
  "updated_at" TIMESTAMPTZ NOT NULL,
  "scheduled_to" TIMESTAMPTZ NOT NULL,
  "last_attempted_at" TIMESTAMPTZ,
  "__version" INTEGER NOT NULL DEFAULT 1
)`,
      'CREATE INDEX "tasks_parent_id_idx" ON "tasks" ("parent_id") WHERE parent_id IS NOT NULL',
      'CREATE INDEX "tasks_status_scheduled_to_idx" ON "tasks" ("status", "scheduled_to") WHERE status = \'scheduled\'',
      'CREATE INDEX "tasks_payload_idx" ON "tasks" USING gin ("payload")',
      'CREATE UNIQUE INDEX "tasks_idempotency_key_idx" ON "tasks" ("idempotency_key") WHERE idempotency_key IS NOT NULL',
    ]);
  });

  test('creates nothing out of nothing', () => {
    expect(ddl({ })).toEqual([]);
  });

  test('has a type for each primitive', () => {
    const everything = table('everything', {
      a: t('a').bigint(),
      b: t('b').binary(),
      c: t('c').boolean(),
      d: t('d').date(),
      e: t('e').decimal({ precision: 12, scale: 2 }),
      f: t('f').float(),
      g: t('g').integer(),
      h: t('h').json(),
      i: t('i').string(),
      j: t('j').text(),
      k: t('k').timestamp(),
      l: t('l').uuidv7(),
      m: t('m').citext(),
    });
    const types = () => ddl({ everything }).find(sql => sql.startsWith('CREATE TABLE'))!.split('\n').slice(1, -2).map(line => /"\w" (.{1,}) NOT NULL/.exec(line)![1]);

    expect(types()).toEqual(['BIGINT', 'BYTEA', 'BOOLEAN', 'DATE', 'NUMERIC(12, 2)', 'DOUBLE PRECISION', 'INTEGER', 'JSONB', 'VARCHAR(255)', 'TEXT', 'TIMESTAMPTZ', 'UUID', 'CITEXT']);
  });

  test('creates the extensions its types need, once and first', () => {
    const emails = table('emails', { address: t('address').citext().primaryKey() });
    const names = table('names', { name: t('name').citext() });
    const extensions = (statements: string[]) => statements.filter(sql => sql.startsWith('CREATE EXTENSION'));

    expect(ddl({ emails, names })[0]).toBe('CREATE EXTENSION IF NOT EXISTS citext');
    expect(extensions(ddl({ emails, names }))).toHaveLength(1);
    expect(extensions(ddl({ tasks }))).toEqual([]);
  });

  test('keeps the words of searchable columns in a column of their own, which it indexes', () => {
    const people = table('people', {
      name:   t('full_name').string(),
      bio:    t('bio').text().nullable(),
      handle: t('handle').citext(),
    }, { searchable: { language: 'simple', columns: ['name', 'bio', 'handle'] } });

    expect(ddl({ people })).toEqual([
      'CREATE EXTENSION IF NOT EXISTS citext',
      `CREATE TABLE "people" (
  "full_name" VARCHAR(255) NOT NULL,
  "bio" TEXT,
  "handle" CITEXT NOT NULL,
  "__version" INTEGER NOT NULL DEFAULT 1,
  "searchable" TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', COALESCE("full_name", '')) || to_tsvector('simple', COALESCE("bio", '')) || to_tsvector('simple', COALESCE("handle"::text, ''))) STORED
)`,
      'CREATE INDEX "people_searchable_idx" ON "people" USING gin ("searchable")',
    ]);
  });

  test('still makes trigram indexes available', () => {
    const people = table('people', { name: t('name').string() }, { indexes: [{ columns: ['name gin_trgm_ops'], using: 'gin' }] });

    expect(ddl({ people })[0]).toBe('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  });

  test('leaves out options that types don\'t have', () => {
    const slug = defineType({ primitive: 'STRING', schema: z.string(), features: { }, embed: (value: string) => value });
    const price = defineType({ primitive: 'DECIMAL', schema: z.coerce.decimal(), features: { }, embed: (value: Decimal) => value.toString() });
    const things = table('things', { slug: slug('slug'), price: price('price') });

    expect(ddl({ things })).toEqual(['CREATE TABLE "things" (\n  "slug" VARCHAR NOT NULL,\n  "price" NUMERIC NOT NULL,\n  "__version" INTEGER NOT NULL DEFAULT 1\n)']);
  });

  test('names tables after themselves, whatever their key or alias', () => {
    const things = table('things', { n: t('n').integer() }, { indexes: [anything] });

    expect(ddl({ whatever: things.as('alias').pick({ n: true }) })).toEqual(ddl({ things }));
  });

  test('creates all columns, even when only some are picked', () => {
    const things = table('things', { a: t('a').integer(), b: t('b').integer() });

    expect(ddl({ things: things.pick({ a: true }) })).toEqual(ddl({ things }));
  });

  test('takes SQL for an index\'s columns', () => {
    const things = table('things', { name: t('name').string(), at: t('created_at').timestamp() }, {
      indexes: [{ columns: ['lower(name)', 'created_at DESC'] }, { columns: ['(lower(name))'] }],
    });

    expect(ddl({ things })[1]).toBe('CREATE INDEX "things_lower_name_created_at_DESC_idx" ON "things" (lower(name), created_at DESC)');
    expect(ddl({ things })[2]).toBe('CREATE INDEX "things_lower_name_idx" ON "things" ((lower(name)))');
  });

  test('takes a name for an index', () => {
    const things = table('things', { n: t('n').integer() }, { indexes: [{ ...anything, name: 'my "idx"' }] });

    expect(ddl({ things })[1]).toBe('CREATE INDEX "my ""idx""" ON "things" ("n")');
  });

  test('takes an index method', () => {
    const things = table('things', { n: t('n').integer() }, { indexes: [{ ...anything, using: 'btree' }] });

    expect(ddl({ things })[1]).toBe('CREATE INDEX "things_n_idx" ON "things" USING btree ("n")');
  });

  test('refuses two indexes of the same name', () => {
    const things = table('things', { n: t('n').integer() }, { indexes: [anything, { ...anything, where: 'n > 0' }] });
    const others = table('others', { n: t('n').integer() }, { indexes: [{ ...anything, name: 'things_n_idx' }] });
    const fixed = table('things', { n: t('n').integer() }, { indexes: [anything, { ...anything, where: 'n > 0', name: 'things_n_positive_idx' }] });

    expect(() => ddl({ things })).toThrow('"things_n_idx"');
    expect(() => ddl({ fixed, others })).toThrow('"things_n_idx"');
    expect(ddl({ fixed })).toHaveLength(3);
  });
});

suite('genSchemaDDL, when run', (ctx) => {
  // creates the table, for as long as the test takes
  const creating = async (schema: Schema, fn: (db: IDatabase) => Promise<void>, before?: (db: IDatabase) => Promise<void>) => {
    const oops = new Error('undo it all');

    const undone = ctx.db.transaction(async (tx) => {
      await before?.(tx);
      for (const sql of ddl(schema)) await tx.exec(sql, []);
      await fn(tx);
      throw oops;
    });

    await undone.catch((error) => { if (error !== oops) throw error; });
  };

  test('keeps unsigned numbers from going below zero', async () => {
    await users.create(ctx.db, { name: 'Jane Foster', email: 'jane.foster@example.com', logins: 1 });

    expect(await from(users).update(ctx.db, { inc: { logins: -1 } })).toMatchObject([{ logins: 0 }]);
    await expect(from(users).update(ctx.db, { inc: { logins: -1 } })).rejects.toThrow();
  });

  test('keeps values of other types out', async () => {
    const insert = ctx.db.exec(`INSERT INTO samples (an_integer) VALUES ('nope')`, []);

    await expect(insert).rejects.toThrow();
  });

  test('compares case-insensitive text without regard to case', async () => {
    const emails = table('emails', { address: t('address').citext().primaryKey(), n: t('n').integer().default(0) });

    // undone along with the rest, so that the schema has to create it
    const uninstalled = async (db: IDatabase) => { await db.exec('DROP EXTENSION IF EXISTS citext', []); };

    await creating({ emails }, async (db) => {
      await into(emails).values({ address: 'Jane@Example.com' }).insert(db);

      expect(await from(emails).where(emails.address, '=', 'jane@example.COM').one(db)).toEqual({ address: 'Jane@Example.com', n: 0, __version: 1 });
      expect(await from(emails).where(emails.address, 'IN', ['JANE@example.com']).count(db)).toBe(1);
      // unique, whatever the case
      await expect(into(emails).values({ address: 'JANE@EXAMPLE.COM' }).insert(db)).rejects.toThrow();
    }, uninstalled);
  });

  test('takes many primary keys', async () => {
    const pairs = table('pairs', { a: t('a').integer().primaryKey(), b: t('b').integer().primaryKey(), n: t('n').integer().default(0) });

    await creating({ pairs }, async (db) => {
      await into(pairs).values([{ a: 1, b: 1 }, { a: 1, b: 2 }]).insert(db);
      const rows = await into(pairs).values({ a: 1, b: 2 }).insert(db, { conflict: { on: ['a', 'b'], do: { inc: { n: 1 } } } });

      expect(rows).toEqual([{ a: 1, b: 2, n: 1, __version: 2 }]);
    });
  });

  test('takes unique columns', async () => {
    const things = table('things', { key: t('key').string().unique() });

    await creating({ things }, async (db) => {
      await into(things).values({ key: 'a' }).insert(db);

      expect(await into(things).values({ key: 'a' }).insert(db, { conflict: { on: ['key'], do: 'nothing' } })).toEqual([]);
    });
  });

  test.each(['integer', 'bigint'] as const)('takes a %s that autoincrements, or is given', async (type) => {
    const things = table('things', { id: t('id')[type]().primaryKey().autoincrement(), n: t('n').integer() });

    await creating({ things }, async (db) => {
      expect(await into(things).values([{ n: 1 }, { n: 2 }]).insert(db)).toHaveLength(2);
      expect(await into(things).values({ id: 10, n: 3 } as never).insert(db)).toMatchObject([{ id: type === 'bigint' ? 10n : 10 }]);
    });
  });

  test('takes any name', async () => {
    const weird = table('we"ird ta\'ble', { key: t('sel"ect $1 {name}').string() }, { indexes: [{ columns: ['sel"ect $1 {name}'] }] });

    await creating({ weird }, async (db) => {
      expect(await into(weird).values({ key: 'a' }).insert(db)).toEqual([{ key: 'a', __version: 1 }]);
    });
  });

  test('takes SQL for an index\'s columns', async () => {
    const things = table('things', { name: t('name').string(), doc: t('doc').json() }, {
      indexes: [{ columns: ['lower(name)'], unique: true }, { columns: ["(doc ->> 'key')", 'name DESC'] }],
    });

    await creating({ things }, async (db) => {
      await into(things).values({ name: 'a', doc: { } }).insert(db);
      await expect(db.transaction(tx => into(things).values({ name: 'A', doc: { } }).insert(tx))).rejects.toThrow();
    });
  });
});
