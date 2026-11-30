import * as dt from '@reasonable-stack/types';
import { beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod/v4';
import { type Infer, exp, from, into, t, table } from '../src';
import { create } from '../src/experimental-migrations';
import { type Database, type Equals, type RequiredKeys, assert, suite } from './helpers';

const things = table('things', {
  seq: t.integer({ autoIncrement: true }).primaryKey(),
  blob: t.binary().nullable(),
  flag: t.boolean().default(false),
  day: t.date(),
  amount: t.decimal({ precision: 12, scale: 4 }),
  price: t.decimal({ precision: 10, scale: 2 }).nullable(),
  ratio: t.float(),
  count: t.integer(),
  huge: t.bigint().nullable(),
  label: t.string({ caseInsensitive: true }).nullable(),
  code: t.string({ length: 8 }).nullable(),
  body: t.text(),
  doc: t.json(z.object({ a: z.array(z.number()) })),
  meta: t.embeds.one({ huge: t.bigint(), day: t.date(), blob: t.binary(), active: t.boolean() }).nullable(),
});

type Thing = Infer<typeof things>;
type ThingInsert = Infer<typeof things, 'insert'>;

const thing = (overrides: Partial<ThingInsert> = {}): ThingInsert => ({
  day: dt.Date.parse('2026-11-14'),
  amount: dt.Decimal.parse('1.5000'),
  ratio: 0.25,
  count: 7,
  body: 'body',
  doc: { a: [1, 2] },
  ...overrides,
});

const HUGE = 2n ** 60n;

suite('primitive types', (fresh) => {
  let db: Database;
  let sqls: string[];

  beforeEach(async () => {
    ({ db, sqls } = await fresh());
    await create.table(things).run(db);
    sqls.length = 0;
  });

  test('round-trip every type', async () => {
    const row = thing({
      blob: new Uint8Array([0, 1, 255]),
      flag: true,
      price: dt.Decimal.parse('12.34'),
      huge: HUGE,
      label: 'Hello',
      code: 'abcdefgh',
      meta: { huge: HUGE, day: dt.Date.parse('2024-02-29'), blob: new Uint8Array([9, 8]), active: true },
    });

    const [inserted] = await into(things).values(row).insert(db);

    expect(inserted).toEqual({ seq: 1, ...row } as Thing);
    expect(await from(things).all(db)).toEqual([inserted!]);
  });

  test('round-trip every type through a collect', async () => {
    const meta = { huge: HUGE, day: dt.Date.parse('2024-02-29'), blob: new Uint8Array([9, 8]), active: true };
    const inserted = await into(things).values([
      thing({ blob: new Uint8Array([0, 1, 255]), flag: true, price: dt.Decimal.parse('12.34'), huge: HUGE, label: 'Hello', code: 'abcdefgh', meta }),
      thing(),
    ]).insert(db);

    const row = await from(things).select({ all: exp.collect(things) }).one(db);

    expect(row!.all.toSorted((x, y) => x.seq - y.seq)).toEqual(inserted);
  });

  test('fill in nulls and defaults', async () => {
    const [inserted] = await into(things).values(thing()).insert(db);

    expect(inserted).toMatchObject({ blob: null, flag: false, price: null, huge: null, label: null, code: null, meta: null });
  });

  describe('t.integer({ autoIncrement: true })', () => {
    test('is counted up by the database', async () => {
      const inserted = await into(things).values([thing(), thing(), thing()]).insert(db, { returning: ['seq'] });

      expect(inserted).toEqual([{ seq: 1 }, { seq: 2 }, { seq: 3 }]);
      expect(sqls.at(-1)).not.toContain('"seq", ');
    });
  });

  describe('t.boolean()', () => {
    beforeEach(async () => {
      await into(things).values([thing({ flag: true }), thing({ flag: false })]).insert(db);
    });

    const flags = async (op: 'IS' | 'IS NOT', value: boolean) =>
      (await from(things).where(things.flag, op, value).select({ flag: things.flag }).all(db)).map(row => row.flag);

    test('IS TRUE and IS FALSE', async () => {
      expect(await flags('IS', true)).toEqual([true]);
      expect(await flags('IS', false)).toEqual([false]);
    });

    test('IS NOT TRUE and IS NOT FALSE', async () => {
      expect(await flags('IS NOT', true)).toEqual([false]);
      expect(await flags('IS NOT', false)).toEqual([true]);
    });

    test('IS TRUE and IS FALSE on nested fields', async () => {
      const meta = { huge: 1n, day: dt.Date.parse('2026-11-14'), blob: new Uint8Array() };
      await into(things).values([thing({ meta: { ...meta, active: true } }), thing({ meta: { ...meta, active: false } })]).insert(db);

      expect(await from(things).where(things.meta.active, 'IS', true).select({ active: things.meta.active }).all(db)).toEqual([{ active: true }]);
      // unlike `!=`, `IS NOT` matches nulls too
      expect(await from(things).where(things.meta.active, 'IS NOT', true).orderBy([things.seq]).select({ active: things.meta.active }).all(db)).toEqual([{ active: null }, { active: null }, { active: false }]);
    });

    test('rejects anything but null, true and false', async () => {
      expect(() => from(things).where(things.flag, 'IS', JSON.parse('1'))).toThrow('"IS" takes null, true or false, got 1');
    });
  });

  describe('t.bigint()', () => {
    test('keeps values beyond 2^53 exact', async () => {
      await into(things).values([thing({ huge: HUGE }), thing({ huge: HUGE + 1n })]).insert(db);

      const rows = await from(things).where(things.huge, '>', HUGE).select({ huge: things.huge }).all(db);

      expect(rows).toEqual([{ huge: HUGE + 1n }]);
    });
  });

  describe('t.string({ caseInsensitive: true })', () => {
    test('compares case-insensitively', async () => {
      await into(things).values(thing({ label: 'Hello' })).insert(db);

      expect(await from(things).where(things.label, '=', 'HELLO').count(db)).toBe(1);
    });
  });

  describe('t.string()', () => {
    test('rejects values longer than its length', async () => {
      await expect(into(things).values(thing({ code: 'abcdefghi' })).insert(db)).rejects.toThrow();
    });
  });

  describe('t.date()', () => {
    test('orders by date', async () => {
      await into(things).values([thing({ day: dt.Date.parse('2026-11-14') }), thing({ day: dt.Date.parse('2025-01-31') })]).insert(db);

      const rows = await from(things).orderBy([things.day]).select({ day: things.day }).all(db);

      expect(rows).toEqual([{ day: dt.Date.parse('2025-01-31') }, { day: dt.Date.parse('2026-11-14') }]);
    });

    test('rejects impossible dates', async () => {
      await expect(into(things).values(thing({ day: '2026-02-30' })).insert(db)).rejects.toThrow();
    });

    test('takes ISO strings, reading them back as dt.Date', async () => {
      const [row] = await into(things).values(thing({ day: '2024-02-29' })).insert(db, { returning: ['day'] });

      expect(row).toEqual({ day: dt.Date.parse('2024-02-29') });
      expect(row!.day).toBeInstanceOf(dt.Date);
    });

    test('compares with dt.Date values', async () => {
      await into(things).values([thing({ day: dt.Date.parse('2026-11-14') }), thing({ day: dt.Date.parse('2025-01-31') })]).insert(db);

      const rows = await from(things).where(things.day, '>', dt.Date.parse('2026-01-01')).select({ day: things.day }).all(db);

      expect(rows).toEqual([{ day: dt.Date.parse('2026-11-14') }]);
    });

    test('rejects date-times', async () => {
      await expect(into(things).values(thing({ day: dt.nowUTC() as never })).insert(db)).rejects.toThrow();
    });
  });

  describe('t.decimal({ precision, scale })', () => {
    const d = (value: string) => dt.Decimal.parse(value);
    const prices = async () => (await from(things).orderBy([things.seq]).select({ price: things.price }).all(db)).map(row => row.price?.toString());

    test('reads values back as decimals at its scale, trailing zeros included', async () => {
      await into(things).values([thing({ price: '12.3' }), thing({ price: 7 }), thing({ price: d('0.10') })]).insert(db);

      expect(await prices()).toEqual(['12.30', '7.00', '0.10']);
      expect((await from(things).select({ price: things.price }).one(db))!.price).toBeInstanceOf(dt.Decimal);
    });

    test('rounds half up to its scale, and rejects values its precision can\'t hold', async () => {
      await into(things).values([thing({ price: '1.005' }), thing({ price: '-1.005' })]).insert(db);

      expect(await prices()).toEqual(['1.01', '-1.01']);
      await expect(into(things).values(thing({ price: '123456789' })).insert(db)).rejects.toThrow('must have at most 8 digits before the decimal point');
      await expect(into(things).values(thing({ price: 'abc' })).insert(db)).rejects.toThrow('must be a valid decimal');
    });

    test('compares as a number', async () => {
      await into(things).values([thing({ price: d('9.99') }), thing({ price: d('10.01') }), thing({ price: d('100.00') })]).insert(db);

      expect(await from(things).where(things.price, '>', d('10')).orderBy([things.price]).select({ price: things.price }).all(db)).toEqual([{ price: d('10.01') }, { price: d('100.00') }]);
    });

    test('sums and averages exactly', async () => {
      await into(things).values([thing({ price: d('0.10') }), thing({ price: d('0.20') }), thing()]).insert(db);

      const row = await from(things).select({ sum: exp.sum(things.price), avg: exp.avg(things.price), max: exp.max(things.price) }).one(db);

      expect(row!.sum.toString()).toBe('0.30');
      expect(row!.avg!.round(2).toString()).toBe('0.15');
      expect(row!.max!.toString()).toBe('0.20');
      expect((await from(things).where(things.price, 'IS', null).select({ sum: exp.sum(things.price) }).one(db))!.sum.toString()).toBe('0.00');
    });

    test('increments exactly, by a decimal or a number', async () => {
      await into(things).values(thing({ price: d('0.10') })).insert(db);

      await from(things).update(db, { inc: { price: d('0.20') } });
      await from(things).update(db, { inc: { price: 0.05 } });

      expect(await prices()).toEqual(['0.35']);
    });

    test('takes decimals in fragments\' params', async () => {
      await into(things).values([thing({ price: d('9.99') }), thing({ price: d('10.01') })]).insert(db);

      expect(await from(things).where(things.price, '<', d('10.00')).count(db)).toBe(1);
    });

    describe('embedded', () => {
      const orders = table('orders', {
        id: t.integer({ autoIncrement: true }).primaryKey(),
        line: t.embeds.one({ price: t.decimal({ precision: 8, scale: 2 }) }),
      });

      beforeEach(async () => {
        await create.table(orders).run(db);
        await into(orders).values([{ line: { price: '9.5' } }, { line: { price: '10.25' } }, { line: { price: '100' } }]).insert(db);
      });

      test('keeps decimals exact, at their scale', async () => {
        const rows = await from(orders).orderBy([orders.id]).all(db);

        expect(rows.map(row => row.line.price.toString())).toEqual(['9.50', '10.25', '100.00']);
      });

      test('compares and sorts them as numbers', async () => {
        const rows = await from(orders).where(orders.line.price, '>', d('9.99')).orderBy([exp.desc(orders.line.price)]).select({ price: orders.line.price }).all(db);

        expect(rows.map(row => row.price.toString())).toEqual(['100.00', '10.25']);
      });

      test('reads them through a collect', async () => {
        const row = await from(orders).select({ all: exp.collect(orders) }).one(db);

        expect(row!.all.toSorted((x, y) => x.id - y.id).map(order => order.line.price.toString())).toEqual(['9.50', '10.25', '100.00']);
      });
    });

    test('holds precisions beyond 15 digits on postgres only, since sqlite keeps doubles', async () => {
      const wide = table('wide', { n: t.decimal({ precision: 20, scale: 2 }) });

      if (db.dialect.name === 'sqlite') {
        expect(() => create.table(wide).run(db)).toThrow('SQLite keeps decimals exact up to a precision of 15, column "n" has 20');
        return;
      }

      await create.table(wide).run(db);
      await into(wide).values({ n: '123456789012345678.91' }).insert(db);

      expect((await from(wide).one(db))!.n.toString()).toBe('123456789012345678.91');
    });
  });

  describe('t.binary()', () => {
    test('rejects anything but bytes', async () => {
      await expect(into(things).values(thing({ blob: JSON.parse('[1,2]') })).insert(db)).rejects.toThrow();
    });
  });

  describe('t.json()', () => {
    test('validates documents with its schema', async () => {
      await expect(into(things).values(thing({ doc: JSON.parse('{"a":["x"]}') })).insert(db)).rejects.toThrow();
    });
  });

  describe('embedded fields', () => {
    test('can be bigints, dates and binaries', async () => {
      const meta = { huge: HUGE, day: dt.Date.parse('2026-11-14'), blob: new Uint8Array([1, 2, 3]), active: false };
      await into(things).values([thing({ meta }), thing({ meta: { ...meta, huge: 1n } })]).insert(db);

      const rows = await from(things).where(things.meta.huge, '=', HUGE).select({ meta: things.meta, day: things.meta.day }).all(db);

      expect(rows).toEqual([{ meta, day: dt.Date.parse('2026-11-14') }]);
    });
  });
});

// ─── type-level ──────────────────────────────────────────────────────────────

type Bytes = InstanceType<typeof Uint8Array>;

assert<Equals<Thing, {
  seq: number;
  blob: Bytes | null;
  flag: boolean;
  day: dt.Date;
  amount: dt.Decimal;
  price: dt.Decimal | null;
  ratio: number;
  count: number;
  huge: bigint | null;
  label: string | null;
  code: string | null;
  body: string;
  doc: { a: number[] };
  meta: { huge: bigint; day: dt.Date; blob: Bytes; active: boolean } | null;
}>>();

// autoincrement columns are counted up by the database, so they're neither inserted nor updated
assert<Equals<RequiredKeys<ThingInsert>, 'day' | 'amount' | 'ratio' | 'count' | 'body' | 'doc'>>();
assert<Equals<'seq' extends keyof Infer<typeof things, 'update'> ? true : false, false>>();

export const typeChecks = async (db: Database) => {
  // @ts-expect-error autoincrement columns are counted up by the database
  into(things).values({ ...thing(), seq: 1 });

  // @ts-expect-error decimals take a precision and a scale
  t.decimal();

  // @ts-expect-error decimals can't have a scale without a precision
  t.decimal({ scale: 2 });

  // @ts-expect-error decimals can't have a precision without a scale
  t.decimal({ precision: 10 });

  // @ts-expect-error bigints take bigints, not numbers
  from(things).where(things.huge, '>', 1);

  // @ts-expect-error dates are dt.Date, or ISO strings, not native Dates
  into(things).values(thing({ day: new Date() }));

  // `IS` and `IS NOT` take booleans for booleans, and null for nullable values
  from(things).where(things.flag, 'IS', true).where(things.flag, 'IS NOT', false);
  from(things).where(things.label, 'IS', null).where(exp(things.meta.active, 'IS', false));

  // fields nested in an optional column read null when the column is
  const active = await from(things).select({ active: things.meta.active }).all(db);
  assert<Equals<typeof active, { active: boolean | null }[]>>();

  // @ts-expect-error only nullable values can be tested for null
  from(things).where(things.flag, 'IS', null);

  // @ts-expect-error only booleans can be tested for true or false
  from(things).where(things.label, 'IS', true);

  // bigint and decimal columns can be incremented, decimals by decimals too
  from(things).update(db, { inc: { huge: 1, amount: 0.5 } });
  from(things).update(db, { inc: { amount: dt.Decimal.parse('0.5') } });

  // @ts-expect-error only decimals are incremented by decimals
  from(things).update(db, { inc: { count: dt.Decimal.parse('1') } });
};
