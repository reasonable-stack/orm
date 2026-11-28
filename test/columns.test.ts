import { randomUUIDv7 } from 'bun';
import { beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod/v4';
import { type Infer, ValidationError, exp, from, into, t, table } from '../src';
import { create } from '../src/experimental-migrations';
import { type Database, type Equals, type OptionalKeys, type RequiredKeys, assert, suite } from './helpers';

// ─── schema ──────────────────────────────────────────────────────────────────

const tc = {
  email: () => t.custom({
    primitive: 'STRING',
    schema: z.email(),
    options: { caseInsensitive: true, length: 20 },
  }),
};

const people = table('people', {
  id: t.uuid().default(randomUUIDv7).primaryKey(),
  email: tc.email().unique(),
  backup: tc.email().nullable(),
  tags: t.embeds.many({ name: t.string() }).default([]),
});

const counters = table('counters', {
  id: t.bigint().autoincrement().primaryKey(),
  label: t.string({ length: 8 }),
});

const embeddings = table('embeddings', {
  id: t.integer().autoincrement().primaryKey(),
  label: t.string(),
  vec: t.vector({ dimensions: 3 }),
  alt: t.custom({ primitive: 'VECTOR', schema: z.array(z.number()), options: { dimensions: 2 } }).nullable(),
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

    test('keeps values within the length of a STRING, whatever its schema takes', async () => {
      const long = `${'a'.repeat(20)}@example.com`;
      expect(z.email().safeParse(long).success).toBe(true);

      await expect(into(people).values({ email: long }).insert(db)).rejects.toThrow('must be at most 20 characters long');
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

  describe('autoincrement()', () => {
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
      const tickets = table('tickets', { id: t.uuid().primaryKey(), number: t.integer().autoincrement() });

      if (!isPostgres) {
        expect(() => create.table(tickets).run(db)).toThrow('SQLite can only autoincrement primary keys, column "number" isn\'t one');
        return;
      }

      await create.table(tickets).run(db);
      const rows = await into(tickets).values([{ id: randomUUIDv7() }, { id: randomUUIDv7() }]).insert(db, { returning: ['number'] });

      expect(rows).toEqual([{ number: 1 }, { number: 2 }]);
    });
  });

  describe('t.vector()', () => {
    test('rejects values without exactly its dimensions', async () => {
      await expect(into(embeddings).values({ label: 'a', vec: [1, 2] }).insert(db)).rejects.toThrow('must have exactly 3 dimensions, got 2');
      await expect(into(embeddings).values({ label: 'a', vec: [1, 2, 3], alt: [1, 2, 3] }).insert(db)).rejects.toThrow('must have exactly 2 dimensions, got 3');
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
    expect(() => t.custom({ primitive: 'INTEGER', schema: z.int(), options: { length: 3 } as never })).toThrow('INTEGER columns take no options, got "length"');
    expect(() => t.custom({ primitive: 'STRING', schema: z.string(), options: { size: 3 } as never })).toThrow('STRING columns take "length", "caseInsensitive", got "size"');
    expect(() => t.custom({ primitive: 'VECTOR', schema: z.array(z.number()) } as never)).toThrow('The "dimensions" of a VECTOR column must be an integer of at least 1, got undefined');
    expect(() => t.string({ length: 0 })).toThrow('The "length" of a STRING column must be an integer of at least 1, got 0');
    expect(() => t.vector({ dimensions: 1.5 })).toThrow('The "dimensions" of a VECTOR column must be an integer of at least 1, got 1.5');
    expect(() => t.decimal({ precision: 2, scale: 3 })).toThrow('The "scale" of a DECIMAL column can\'t be greater than its "precision", got 3 and 2');
  });

  test('only integers autoincrement, and only integers are unsigned', () => {
    expect(() => (t.string() as never as ReturnType<typeof t.integer>).autoincrement()).toThrow('Only integer and bigint columns can autoincrement, got a STRING column');
    expect(() => (t.bigint() as never as ReturnType<typeof t.integer>).unsigned()).toThrow('Only integer columns can be unsigned, got a BIGINT column');
  });

  test('embedded fields can\'t autoincrement', () => {
    expect(() => t.embeds.one({ n: t.integer().autoincrement() })).toThrow('"n" is an embedded field, which can\'t autoincrement');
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

assert<Equals<Embedding, { id: number; label: string; vec: number[]; alt: number[] | null }>>();

export const typeChecks = () => {
  // @ts-expect-error only integers and bigints autoincrement
  t.string().autoincrement();

  // @ts-expect-error only integers are unsigned
  t.bigint().unsigned();

  // @ts-expect-error vectors take their dimensions
  t.custom({ primitive: 'VECTOR', schema: z.array(z.number()) });

  // @ts-expect-error primitives without options take none
  t.custom({ primitive: 'INTEGER', schema: z.int(), options: { length: 3 } });

  // @ts-expect-error strings take a length, not a size
  t.string({ size: 3 });

  // options a primitive can do without are optional
  t.custom({ primitive: 'DECIMAL', schema: z.number() });
  t.custom({ primitive: 'STRING', schema: z.string() });
};
