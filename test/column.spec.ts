import { type Sample, nulls, sample, sameType, samples, suite } from './orm.fixture.js';
import { Date, DateTime, Decimal } from '@reasonable-stack/types';
import { e, from, into } from './orm.js';
import { expect, test } from 'bun:test';

const keys = Object.keys(sample) as (keyof typeof sample)[];

// JSON documents and booleans have no order, and neither compares across databases
const comparable = keys.filter(key => !['json', 'record', 'binary'].includes(key));

suite('column types', (ctx) => {
  test('infers the values they read', () => {
    sameType<Omit<Sample, 'embedded' | 'list'>, {
      id: number,
      bigint: bigint | null,
      binary: Uint8Array | null,
      boolean: boolean | null,
      date: Date | null,
      decimal: Decimal | null,
      enum: 'a' | 'b' | null,
      float: number | null,
      integer: number | null,
      json: unknown,
      record: Record<string, any> | null,
      string: string | null,
      text: string | null,
      timestamp: DateTime | null,
      uuid: string | null,
      __version: number,
    }>();
  });

  test('survive a round trip', async () => {
    const [created] = await into(samples).values({ ...sample, embedded: sample, list: [sample, sample] }).insert(ctx.db);
    const read = await from(samples).one(ctx.db);

    expect(created).toEqual({ id: expect.any(Number), ...sample, embedded: sample, list: [sample, sample], __version: 1 });
    expect(read).toEqual(created!);
  });

  test('survive a round trip as null', async () => {
    const [created] = await into(samples).values([{ }, { embedded: { }, list: [{ }] }]).insert(ctx.db);
    const [first, second] = await from(samples).orderBy(samples.id).all(ctx.db);

    expect(first).toEqual({ id: expect.any(Number), ...nulls, embedded: null, list: null, __version: 1 });
    expect(first).toEqual(created!);
    expect(second).toEqual({ id: expect.any(Number), ...nulls, embedded: nulls, list: [nulls], __version: 1 });
  });

  test('survive a round trip through a collect', async () => {
    const rows = await into(samples).values([{ ...sample, embedded: sample, list: [sample] }, { }]).insert(ctx.db);
    const [collected] = await from(samples).select(e.collect(samples)).all(ctx.db);

    expect(collected!.toSorted((a, b) => a.id - b.id)).toEqual(rows);
    sameType<typeof collected, Sample[] | undefined>();
  });

  test.each([false, true])('read %p booleans', async (value) => {
    await into(samples).values({ boolean: value, embedded: { boolean: value } }).insert(ctx.db);

    const read = { column: samples.boolean, field: samples.embedded.boolean, collected: e.collect({ boolean: samples.boolean }) };

    expect(await from(samples).select({ column: read.column, field: read.field }).one(ctx.db)).toEqual({ column: value, field: value });
    expect(await from(samples).select(read.collected).one(ctx.db)).toEqual([{ boolean: value }]);
  });

  test.each(keys)('read an embedded %s', async (key) => {
    await into(samples).values([{ embedded: sample }]).insert(ctx.db);

    expect(await from(samples).select(samples.embedded[key]).one(ctx.db)).toEqual(sample[key] as never);
  });

  test.each(keys)('read an embedded %s that\'s null', async (key) => {
    await into(samples).values([{ embedded: { } }, { }]).insert(ctx.db);

    expect(await from(samples).select(samples.embedded[key]).all(ctx.db)).toEqual([null, null]);
  });

  test.each(comparable)('compare a %s', async (key) => {
    await into(samples).values([{ ...sample, embedded: sample }, { embedded: { } }]).insert(ctx.db);

    expect(await from(samples).where(samples[key] as any, '=', sample[key]).count(ctx.db)).toBe(1);
    expect(await from(samples).where(samples.embedded[key] as any, '=', sample[key]).count(ctx.db)).toBe(1);
    expect(await from(samples).where(samples[key] as any, 'IN', [sample[key]]).count(ctx.db)).toBe(1);
    expect(await from(samples).where(samples[key], '=', samples.embedded[key] as any).count(ctx.db)).toBe(1);
  });

  test('order timestamps, dates and numbers by value', async () => {
    const at = ['2024-01-01T00:00:01Z', '2024-01-01T00:00:01.5Z', '2024-01-01T00:00:10Z'].map(value => DateTime.from(value));
    const numbers = [2, 10, 9];

    await into(samples).values(at.map((timestamp, i) => ({
      embedded: { timestamp, decimal: Decimal.from(numbers[i]!), bigint: BigInt(numbers[i]!), integer: numbers[i]! },
    }))).insert(ctx.db);

    expect(await from(samples).orderBy(samples.embedded.timestamp).select(samples.embedded.timestamp).all(ctx.db)).toEqual(at);
    expect(await from(samples).orderBy(samples.embedded.decimal).select(samples.embedded.integer).all(ctx.db)).toEqual([2, 9, 10]);
    expect(await from(samples).orderBy(samples.embedded.bigint).select(samples.embedded.integer).all(ctx.db)).toEqual([2, 9, 10]);
  });

  test.each([
    ['a string', 'abc'], ['a number', 42], ['a boolean', false], ['a list', [1, 2]], ['a numeric string', '42'],
  ])('store %s as JSON', async (_, json) => {
    await into(samples).values({ json, embedded: { json } }).insert(ctx.db);

    expect(await from(samples).select({ json: samples.json, field: samples.embedded.json }).one(ctx.db)).toEqual({ json, field: json });
  });

  test('coerce what they\'re given', async () => {
    const [row] = await into(samples).values({
      bigint: '9007199254740993',
      date: '2024-02-29',
      decimal: '12.3',
      timestamp: '2024-02-29T13:45:30.120Z',
    }).insert(ctx.db);

    expect(row).toMatchObject({ bigint: 9007199254740993n, date: sample.date, timestamp: sample.timestamp });
    expect(String(row!.decimal)).toBe('12.30');
  });

  test.each([
    ['a decimal past its scale',     { decimal: '1.234' }],
    ['a decimal past its precision', { decimal: '12345678901.00' }],
    ['an invalid decimal',           { decimal: 'nope' }],
    ['an invalid date',              { date: '2024-02-30' }],
    ['an invalid bigint',            { bigint: 'nope' }],
    ['an invalid uuid',              { uuid: 'nope' }],
    ['a uuid of another version',    { uuid: '6e8bc430-9c3a-4d7b-8f5e-2a1b3c4d5e6f' }],
    ['a value outside the enum',     { enum: 'c' }],
    ['a number as boolean',          { boolean: 1 }],
    ['not a number',                 { float: Number.NaN }],
  ])('refuse %s', async (_, values) => {
    await expect(into(samples).values(values as never).insert(ctx.db)).rejects.toThrow();
    expect(ctx.sqls).toEqual([]);
  });

  test('autoincrement', async () => {
    const [a, b] = await into(samples).values([{ }, { }]).insert(ctx.db);

    expect(b!.id).toBe(a!.id + 1);
  });
});
