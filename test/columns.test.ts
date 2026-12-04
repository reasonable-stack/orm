import { randomUUIDv7 } from 'bun';
import { beforeEach, describe, expect, test } from 'bun:test';
import { Decimal } from '@reasonable-stack/types';
import { z } from 'zod/v4';
import { type Infer, ValidationError, exp, from, into, parse, t, table } from '../src';
import { create } from '../src/experimental-migrations';
import { type Database, type Equals, type OptionalKeys, type RequiredKeys, assert, suite } from './helpers';

// ─── schema ──────────────────────────────────────────────────────────────────

const tc = {
  email: () => t.custom({ primitive: 'STRING', schema: z.email(), caseInsensitive: true, length: 20 }),
};

const people = table('people', {
  id: t.uuid().default(randomUUIDv7).primaryKey(),
  email: tc.email().unique(),
  backup: tc.email().nullable(),
  tags: t.embeds.many({ name: t.string() }).default([]),
});

const counters = table('counters', {
  id: t.bigint({ autoIncrement: true }).primaryKey(),
  label: t.string({ length: 8 }),
});

const embeddings = table('embeddings', {
  id: t.integer({ autoIncrement: true }).primaryKey(),
  label: t.string(),
  vec: t.vector({ dimensions: 3 }),
  alt: t.custom({ primitive: 'VECTOR', schema: z.array(z.number()).length(2), dimensions: 2 }).nullable(),
});

// a generated column that isn't the primary key, and a counter of generations
let minted = 0;

const tokens = table('tokens', {
  id: t.uuid().primaryKey().generated(randomUUIDv7),
  code: t.string({ length: 8 }).generated(() => `code-${++minted}`).unique(),
  label: t.string(),
});

const ddlOf = (sqls: string[], name: string) => sqls.find(sql => sql.startsWith(`CREATE TABLE "${name}"`))!;

// ─── suites ──────────────────────────────────────────────────────────────────

suite('columns', (fresh, adapter) => {
  let db: Database;
  let sqls: string[];

  const isPostgres = adapter.name === 'bun-postgres';

  beforeEach(async () => {
    ({ db, sqls } = await fresh({ migrate: false }));
  });

  describe('t.custom()', () => {
    beforeEach(async () => {
      await create.table(people).run(db);
    });

    test('stores its values as the primitive, with its options', () => {
      const ddl = ddlOf(sqls, 'people');

      expect(ddl).toContain(isPostgres ? '"email" CITEXT NOT NULL UNIQUE' : '"email" TEXT COLLATE NOCASE NOT NULL UNIQUE');
    });

    test('validates values with its schema', async () => {
      await expect(into(people).values({ email: 'nope' }).insert(db)).rejects.toThrow(ValidationError);
    });

    test('replaces the primitive\'s schema, so its options only shape the column', async () => {
      const long = `${'a'.repeat(20)}@example.com`;
      const [row] = await into(people).values({ email: long }).insert(db);

      expect(row!.email).toBe(long);
    });

    test('compares case-insensitively when the STRING is', async () => {
      await into(people).values({ email: 'Jane@Example.com' }).insert(db);

      expect(await from(people).where(people.email, '=', 'jane@example.COM').count(db)).toBe(1);
    });

    test('is a column builder its modifiers leave as it is', () => {
      const email = t.custom({ primitive: 'STRING', schema: z.email() });

      expect(email.unique()).not.toBe(email);
      expect(email.nullable().props).toHaveProperty('nullable', true);
      expect(email.props).not.toHaveProperty('unique');
      expect(email.props).not.toHaveProperty('nullable');
    });
  });

  describe('t.uuid().default(randomUUIDv7)', () => {
    beforeEach(async () => {
      await create.table(people).run(db);
    });

    test('fills in an id, or takes one of its own', async () => {
      const id = randomUUIDv7();
      const [a, b] = await into(people).values([{ email: 'a@example.com' }, { id, email: 'b@example.com' }]).insert(db);

      expect(a!.id).toBeString();
      expect(a!.id).not.toBe(id);
      expect(b!.id).toBe(id);
    });
  });

  describe('t.embeds.many().default([])', () => {
    beforeEach(async () => {
      await create.table(people).run(db);
    });

    test('fills in an empty list, a new one for each row', async () => {
      const [a, b] = await into(people).values([{ email: 'a@example.com' }, { email: 'b@example.com' }]).insert(db);

      expect(a!.tags).toEqual([]);
      expect(a!.tags).not.toBe(b!.tags);
      expect(await from(people).select({ tags: people.tags }).all(db)).toEqual([{ tags: [] }, { tags: [] }]);
    });
  });

  describe('t.string({ length })', () => {
    test('is a VARCHAR of that length on postgres, TEXT on sqlite', async () => {
      await create.table(counters).run(db);

      expect(ddlOf(sqls, 'counters')).toContain(isPostgres ? '"label" VARCHAR(8) NOT NULL' : '"label" TEXT NOT NULL');
    });
  });

  describe('{ autoIncrement: true }', () => {
    test('counts bigints up, read as bigints', async () => {
      await create.table(counters).run(db);

      const rows = await into(counters).values([{ label: 'a' }, { label: 'b' }]).insert(db);

      expect(rows).toEqual([{ id: 1n, label: 'a' }, { id: 2n, label: 'b' }]);
      expect(ddlOf(sqls, 'counters')).toContain(isPostgres ? '"id" BIGINT PRIMARY KEY GENERATED ALWAYS AS IDENTITY' : '"id" INTEGER PRIMARY KEY AUTOINCREMENT');
    });

    test('takes no value on insert', async () => {
      await create.table(counters).run(db);

      await expect(into(counters).values({ id: 7n, label: 'a' } as never).insert(db)).rejects.toThrow('unknown field');
    });

    test(isPostgres ? 'works on any column on postgres' : 'only works on primary keys on sqlite', async () => {
      const tickets = table('tickets', { id: t.uuid().primaryKey(), number: t.integer({ autoIncrement: true }) });

      if (!isPostgres) {
        expect(() => create.table(tickets).run(db)).toThrow('SQLite can only autoincrement primary keys, column "number" isn\'t one');
        return;
      }

      await create.table(tickets).run(db);
      const rows = await into(tickets).values([{ id: randomUUIDv7() }, { id: randomUUIDv7() }]).insert(db, { returning: ['number'] });

      expect(rows).toEqual([{ number: 1 }, { number: 2 }]);
    });
  });

  describe('.generated(fn)', () => {
    beforeEach(async () => {
      await create.table(tokens).run(db);
    });

    test('calls fn for each row inserted', async () => {
      const before = minted;
      const rows = await into(tokens).values([{ label: 'a' }, { label: 'b' }]).insert(db);

      expect(rows.map(row => row.code)).toEqual([`code-${before + 1}`, `code-${before + 2}`]);
      expect(rows[0]!.id).toBeString();
      expect(rows[0]!.id).not.toBe(rows[1]!.id);
      expect(await from(tokens).orderBy([exp.asc(tokens.label)]).all(db)).toEqual(rows);
    });

    test('takes no value on insert', async () => {
      await expect(into(tokens).values({ code: 'mine', label: 'a' } as never).insert(db)).rejects.toThrow('unknown field');
    });

    test('isn\'t updated, on update or on conflict', async () => {
      await into(tokens).values({ label: 'a' }).insert(db);

      await expect(from(tokens).update(db, { set: { code: 'mine' } as never })).rejects.toThrow('unknown field');
      await expect(into(tokens).values({ label: 'b' }).insert(db, {
        conflict: { on: ['label'], do: { set: { code: 'mine' } as never } },
      })).rejects.toThrow('unknown field');
    });

    test('validates what fn returns', async () => {
      const bad = table('bad', { id: t.uuid().primaryKey().generated(() => 'not-a-uuid') });
      await create.table(bad).run(db);

      await expect(into(bad).values({}).insert(db)).rejects.toThrow(ValidationError);
    });

    test('is a plain column in the database', () => {
      expect(ddlOf(sqls, 'tokens')).toContain(isPostgres ? '"code" VARCHAR(8) NOT NULL UNIQUE' : '"code" TEXT NOT NULL UNIQUE');
    });
  });

  describe('t.vector()', () => {
    test('rejects values without exactly its dimensions', async () => {
      await expect(into(embeddings).values({ label: 'a', vec: [1, 2] }).insert(db)).rejects.toThrow('must have exactly 3 dimensions, got 2');
      await expect(into(embeddings).values({ label: 'a', vec: [1, 2, 3], alt: [1, 2, 3] }).insert(db)).rejects.toThrow(ValidationError);
    });

    if (!isPostgres) {
      test('throws on sqlite, which has no vector type', async () => {
        expect(() => create.table(embeddings).run(db)).toThrow('SQLite has no vector type, column "vec" can\'t be one');
        await expect(into(embeddings).values({ label: 'a', vec: [1, 2, 3] }).insert(db)).rejects.toThrow('SQLite has no vector type');
      });

      return;
    }

    beforeEach(async () => {
      await create.table(embeddings).run(db);
    });

    test('is a VECTOR of its dimensions on postgres', () => {
      expect(ddlOf(sqls, 'embeddings')).toContain('"vec" VECTOR(3) NOT NULL');
      expect(ddlOf(sqls, 'embeddings')).toContain('"alt" VECTOR(2)');
    });

    test('round-trips vectors, directly and through a collect', async () => {
      const inserted = await into(embeddings).values([
        { label: 'a', vec: [1, 2.5, -3], alt: [0.5, 1] },
        { label: 'b', vec: [0, 0, 1] },
      ]).insert(db);

      expect(inserted).toEqual([
        { id: 1, label: 'a', vec: [1, 2.5, -3], alt: [0.5, 1] },
        { id: 2, label: 'b', vec: [0, 0, 1], alt: null },
      ]);
      expect(await from(embeddings).orderBy([embeddings.id]).all(db)).toEqual(inserted);

      const row = await from(embeddings).select({ all: exp.collect(embeddings) }).one(db);
      expect(row!.all.toSorted((x, y) => x.id - y.id)).toEqual(inserted);
    });

    test('compares vectors', async () => {
      await into(embeddings).values([{ label: 'a', vec: [1, 2, 3] }, { label: 'b', vec: [3, 2, 1] }]).insert(db);

      expect(await from(embeddings).where(embeddings.vec, '=', [3, 2, 1]).select({ label: embeddings.label }).all(db)).toEqual([{ label: 'b' }]);
    });
  });
});

// ─── options ─────────────────────────────────────────────────────────────────

describe('column options', () => {
  test('are checked when the type is defined', () => {
    expect(() => t.custom({ primitive: 'INTEGER', schema: z.int(), length: 3 } as never)).toThrow('INTEGER columns take "unsigned", "autoIncrement", got "length"');
    expect(() => t.custom({ primitive: 'TEXT', schema: z.string(), length: 3 } as never)).toThrow('TEXT columns take no options, got "length"');
    expect(() => t.custom({ primitive: 'STRING', schema: z.string(), size: 3 } as never)).toThrow('STRING columns take "length", "caseInsensitive", got "size"');
    expect(() => t.custom({ primitive: 'VECTOR', schema: z.array(z.number()) } as never)).toThrow('The "dimensions" of a VECTOR column must be an integer of at least 1, got undefined');
    expect(() => t.string({ length: 0 })).toThrow('The "length" of a STRING column must be an integer of at least 1, got 0');
    expect(() => t.vector({ dimensions: 1.5 })).toThrow('The "dimensions" of a VECTOR column must be an integer of at least 1, got 1.5');
    expect(() => t.decimal({ precision: 2, scale: 3 })).toThrow('The "scale" of a DECIMAL column can\'t be greater than its "precision", got 3 and 2');
    expect(() => t.decimal({ precision: 10 } as never)).toThrow('The "scale" of a DECIMAL column must be an integer of at least 0, got undefined');
  });

  test('flags are true, or left out', () => {
    expect(() => t.integer({ unsigned: false } as never)).toThrow('The "unsigned" of a INTEGER column must be true, got false');
    expect(() => t.string({ caseInsensitive: 1 } as never)).toThrow('The "caseInsensitive" of a STRING column must be true, got 1');
  });

  test('only integers and bigints are unsigned or autoincrement', () => {
    expect(() => t.string({ autoIncrement: true } as never)).toThrow('STRING columns take "length", "caseInsensitive", got "autoIncrement"');
    expect(() => t.custom({ primitive: 'FLOAT', schema: z.number(), unsigned: true } as never)).toThrow('FLOAT columns take no options, got "unsigned"');
  });

  test('unsigned integers and bigints reject negatives', () => {
    const counts = table('counts', { n: t.integer({ unsigned: true }), big: t.bigint({ unsigned: true }) });

    expect(parse(counts, { n: 0, big: 0n })).toEqual({ n: 0, big: 0n });
    expect(() => parse(counts, { n: -1, big: 0n })).toThrow('must be greater than or equal to 0');
    expect(() => parse(counts, { n: 0, big: -1n })).toThrow('must be greater than or equal to 0');
  });

  test('embedded fields can\'t autoincrement', () => {
    expect(() => t.embeds.one({ n: t.integer({ autoIncrement: true }) })).toThrow('"n" is an embedded field, which can\'t autoincrement');
  });

  test('embedded fields can\'t be generated', () => {
    expect(() => t.embeds.many({ id: t.uuid().generated(randomUUIDv7) })).toThrow('"id" is an embedded field, which can\'t be generated');
  });

  test('a generated column has no default, and doesn\'t autoincrement', () => {
    expect(() => t.uuid().default(randomUUIDv7).generated(randomUUIDv7)).toThrow('A column with a default can\'t be generated');
    expect(() => t.uuid().generated(randomUUIDv7).default(randomUUIDv7)).toThrow('A generated column can\'t have a default');
    expect(() => t.integer({ autoIncrement: true }).generated(() => 1)).toThrow('An autoincrement column can\'t be generated');
  });
});

// ─── type-level ──────────────────────────────────────────────────────────────

type Person = Infer<typeof people>;
type PersonInsert = Infer<typeof people, 'insert'>;
type Counter = Infer<typeof counters>;
type CounterInsert = Infer<typeof counters, 'insert'>;
type CounterUpdate = Infer<typeof counters, 'update'>;
type Embedding = Infer<typeof embeddings>;

assert<Equals<Person, { id: string; email: string; backup: string | null; tags: { name: string }[] }>>();
assert<Equals<RequiredKeys<PersonInsert>, 'email'>>();
assert<Equals<OptionalKeys<PersonInsert>, 'id' | 'backup' | 'tags'>>();

// autoincrement columns are neither inserted nor updated
assert<Equals<Counter, { id: bigint; label: string }>>();
assert<Equals<keyof CounterInsert, 'label'>>();
assert<Equals<keyof CounterUpdate, 'label'>>();

// generated columns are neither inserted nor updated
type Token = Infer<typeof tokens>;
type TokenInsert = Infer<typeof tokens, 'insert'>;
type TokenUpdate = Infer<typeof tokens, 'update'>;

assert<Equals<Token, { id: string; code: string; label: string }>>();
assert<Equals<keyof TokenInsert, 'label'>>();
assert<Equals<keyof TokenUpdate, 'label'>>();

assert<Equals<Embedding, { id: number; label: string; vec: number[]; alt: number[] | null }>>();

export const typeChecks = () => {
  // @ts-expect-error only integers and bigints autoincrement
  t.string({ autoIncrement: true });

  // @ts-expect-error fn returns the column's values
  t.uuid().generated(() => 1);

  // @ts-expect-error only integers and bigints are unsigned
  t.float({ unsigned: true });

  // @ts-expect-error vectors take their dimensions
  t.custom({ primitive: 'VECTOR', schema: z.array(z.number()) });

  // @ts-expect-error decimals take their precision and scale
  t.custom({ primitive: 'DECIMAL', schema: z.instanceof(Decimal) });

  // @ts-expect-error primitives take only their own options
  t.custom({ primitive: 'INTEGER', schema: z.int(), length: 3 });

  // @ts-expect-error strings take a length, not a size
  t.string({ size: 3 });

  // @ts-expect-error only `t.custom` takes a schema, even next to options it does take
  t.string({ schema: z.string(), length: 36 });

  // @ts-expect-error integers take only their own options
  t.integer({ unsigned: true, length: 3 });

  // @ts-expect-error a custom schema reads values as the primitive stores them
  t.custom({ primitive: 'DECIMAL', schema: z.number(), precision: 10, scale: 2 });

  // @ts-expect-error timestamps are DateTimes, not strings
  t.custom({ primitive: 'TIMESTAMP', schema: z.iso.datetime() });

  // options a primitive can do without are optional
  t.custom({ primitive: 'STRING', schema: z.string() });
  t.custom({ primitive: 'DECIMAL', schema: z.instanceof(Decimal), precision: 10, scale: 2 });

  // a custom schema types the column
  const id = table('ids', { id: t.custom({ primitive: 'UUID', schema: z.uuidv7() }) });
  assert<Equals<Infer<typeof id>, { id: string }>>();
};
