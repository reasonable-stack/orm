import { type Task, type User, sameType, tasks, users } from './orm.fixture.js';
import { DateTime, now, z } from '@reasonable-stack/types';
import { describe, expect, test } from 'bun:test';
import { randomUUIDv7 } from 'node:crypto';
import { type ColumnsMapping, columnsMappingOf, from, t, table } from './orm.js';
import { defineType } from '../src/column.js';

const ID = randomUUIDv7();
const AT = DateTime.from('2024-02-29T13:45:30.120Z');

const task: Task = {
  id: ID,
  parentId: null,
  status: 'scheduled',
  payload: { kind: 'Prune', params: { } },
  attempts: 0,
  maxAttempts: 3,
  events: [{ id: ID, kind: 'Scheduled', data: { }, happenedAt: AT }],
  idempotencyKey: null,
  createdAt: AT,
  updatedAt: AT,
  scheduledTo: AT,
  lastAttemptedAt: null,
  __version: 1,
};

describe('table', () => {
  test('infers its rows', () => {
    sameType<User, {
      id: string,
      name: string,
      email: string,
      auth: { kind: 'local', local: { passwordHash: string } }
          | { kind: 'oauth', oauth: { provider: string, accessToken: string, refreshToken?: string | undefined } }
          | null,
      role: 'user' | 'admin',
      logins: number,
      createdAt: DateTime,
      updatedAt: DateTime,
      __version: number,
    }>();

    sameType<Task, {
      id: string,
      parentId: string | null,
      status: 'scheduled' | 'running' | 'succeeded' | 'failed' | 'canceled',
      payload: { kind: string, params: Record<string, any> },
      attempts: number,
      maxAttempts: number,
      events: { id: string, kind: string, data: Record<string, any>, happenedAt: DateTime }[],
      idempotencyKey: string | null,
      createdAt: DateTime,
      updatedAt: DateTime,
      scheduledTo: DateTime,
      lastAttemptedAt: DateTime | null,
      __version: number,
    }>();
  });

  test('spreads into its columns alone', () => {
    const columns = { ...users };

    expect(Reflect.ownKeys(columns)).toEqual(['id', 'name', 'email', 'auth', 'role', 'logins', 'createdAt', 'updatedAt', '__version']);
    sameType<keyof typeof columns, keyof User>();
  });

  test('picks and omits columns', () => {
    expect(Object.keys(users.pick({ id: true, email: true }))).toEqual(['id', 'email']);
    expect(Object.keys(users.omit({ id: true, email: true }))).toEqual(['name', 'auth', 'role', 'logins', 'createdAt', 'updatedAt', '__version']);

    sameType<typeof picked.infer, Pick<User, 'id' | 'email'>>();
    sameType<typeof omitted.infer, Omit<User, 'id' | 'email'>>();
    const picked = users.pick({ id: true, email: true });
    const omitted = users.omit({ id: true, email: true });
  });

  test.each(['as', 'pick', 'omit', 'schema', 'create', 'validate', 'infer'])('refuses a column called %p', (key) => {
    expect(() => table('things', { [key]: t('thing').string() } as never)).toThrow(`"${key}" is reserved`);
  });

  test('refuses embedded fields that only make sense as columns', () => {
    expect(() => table('things', { a: t('a').embedsOne({ b: t('b').uuidv7().generated({ on: 'insert' }) }) })).toThrow('"b"');
    expect(() => table('things', { a: t('a').embedsOne({ b: t('b').integer().autoincrement() }) })).toThrow('"b"');
    expect(() => table('things', { a: t('a').embedsOne({ b: t('b').citext() }) })).toThrow('"b"');
  });

  test.each(['$name', 'na"me', 'na\\me'])('takes an embedded field named %p', (name) => {
    expect(() => table('things', { a: t('a').embedsOne({ b: t(name).string() }) })).not.toThrow();
  });

  test('refuses columns and embedded fields without a name', () => {
    expect(() => table('things', { a: t.string() })).toThrow('"a" has no name');
    expect(() => table('things', { a: t('a').embedsOne({ b: t.string() }) })).toThrow('"b" has no name');
  });

  test('refuses searchable columns that aren\'t text', () => {
    expect(() => table('things', { n: t('n').integer() }, { searchable: { language: 'english', columns: ['n'] as never } })).toThrow('"n" can\'t be searchable, only text can');
    expect(() => table('things', { a: t('a').embedsOne({ b: t('b').string() }) }, { searchable: { language: 'english', columns: ['a'] as never } })).toThrow('"a" can\'t be searchable, only text can');
    expect(() => table('things', { a: t('a').string(), b: t('b').text(), c: t('c').citext() }, { searchable: { language: 'english', columns: ['a', 'b', 'c'] } })).not.toThrow();
  });

  test('refuses a column named as what searchable tables keep their words in', () => {
    expect(() => table('things', { a: t('a').text(), words: t('searchable').text() }, { searchable: { language: 'english', columns: ['a'] } }))
      .toThrow('"words" is named "searchable", which searchable tables keep the words of their searchable columns in');
    expect(() => table('things', { words: t('searchable').text() })).not.toThrow();
  });

  test('refuses an embedded field called "parse"', () => {
    expect(() => table('things', { a: t('a').embedsOne({ parse: t('parse').string() }) })).toThrow('"parse" is reserved');
  });
});

describe('columnsMappingOf', () => {
  test('maps the keys of the columns to their names in the database', () => {
    const mapping = columnsMappingOf(users);

    expect(mapping).toEqual({
      id: 'id',
      name: 'name',
      email: 'email',
      auth: 'auth',
      role: 'role',
      logins: 'logins',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      __version: '__version',
    });

    sameType<typeof mapping, ColumnsMapping<typeof users>>();
    sameType<ColumnsMapping<typeof users>, {
      id: 'id',
      name: 'name',
      email: 'email',
      auth: 'auth',
      role: 'role',
      logins: 'logins',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      __version: '__version',
    }>();
  });

  test('maps only the columns picked, or not omitted', () => {
    const picked = users.pick({ id: true, createdAt: true });
    const omitted = users.omit({ id: true, name: true, email: true, auth: true, role: true, logins: true });

    expect(columnsMappingOf(picked)).toEqual({ id: 'id', createdAt: 'created_at' });
    expect(columnsMappingOf(omitted)).toEqual({ createdAt: 'created_at', updatedAt: 'updated_at', __version: '__version' });

    sameType<ColumnsMapping<typeof picked>, { id: 'id', createdAt: 'created_at' }>();
    sameType<ColumnsMapping<typeof omitted>, { createdAt: 'created_at', updatedAt: 'updated_at', __version: '__version' }>();
  });

  test('is the same under an alias', () => {
    const aliased = users.as('u');

    expect(columnsMappingOf(aliased)).toEqual(columnsMappingOf(users));
    sameType<ColumnsMapping<typeof aliased>, ColumnsMapping<typeof users>>();
  });
});

describe('Table#schema', () => {
  const RequestBody = tasks.schema().pick({
    parentId: true,
    payload: true,
    maxAttempts: true,
    idempotencyKey: true,
    scheduledTo: true,
  });

  test('is a zod schema that coerces values and fills in defaults', () => {
    const body = RequestBody.parse({ payload: { kind: 'Prune' }, scheduledTo: '2024-02-29T13:45:30.120Z' });

    expect(body).toEqual({ parentId: null, payload: { kind: 'Prune', params: { } }, maxAttempts: 3, idempotencyKey: null, scheduledTo: AT });
    sameType<typeof body, Pick<Task, 'parentId' | 'payload' | 'maxAttempts' | 'idempotencyKey' | 'scheduledTo'>>();
  });

  test('takes what goes in an insert', () => {
    sameType<z.input<typeof RequestBody>, {
      parentId?: string | null | undefined,
      payload: { kind: string, params?: Record<string, any> | undefined },
      maxAttempts?: number | undefined,
      idempotencyKey?: string | null | undefined,
      scheduledTo?: DateTime | string | undefined,
    }>();
  });

  test('outputs what\'s written of rows', () => {
    const schema = users.schema();
    const user = schema.parse({ id: ID, name: 'Jane Foster', email: 'jane.foster@example.com', createdAt: AT.toString(), updatedAt: AT });

    expect(user).toEqual({ id: ID, name: 'Jane Foster', email: 'jane.foster@example.com', auth: null, role: 'user', logins: 0, createdAt: AT, updatedAt: AT });
    sameType<typeof user, Omit<User, '__version'>>();
  });

  test('requires values that inserts generate', () => {
    const things = table('things', {
      id:       t('id').integer().primaryKey().autoincrement(),
      uuid:     t('uuid').uuidv7().generated({ on: 'insert' }),
      at:       t('at').timestamp().generated({ on: 'update' }),
      nullable: t('nullable').timestamp().nullable().generated({ on: 'insert' }),
    });
    const result = things.schema().safeParse({ });
    sameType<z.input<ReturnType<typeof things.schema>>, { id: number, uuid: string, at: DateTime | string, nullable: DateTime | string | null }>();

    expect(result.error?.issues.map(issue => issue.path)).toEqual([['id'], ['uuid'], ['at'], ['nullable']]);
    expect(things.schema().parse({ id: 1, uuid: ID, at: AT, nullable: null })).toEqual({ id: 1, uuid: ID, at: AT, nullable: null });
  });

  test('fills in defaults of values that inserts generate', () => {
    const things = table('things', { at: t('at').timestamp().generated({ on: 'insert' }).default(AT) });
    sameType<z.input<ReturnType<typeof things.schema>>, { at?: DateTime | string | undefined }>();

    expect(things.schema().parse({ })).toEqual({ at: AT });
  });

  test.each([
    ['a missing field',       { }],
    ['an invalid field',      { payload: { kind: 'Prune' }, parentId: 'nope' }],
    ['null in a required one', { payload: null }],
    ['an invalid embed',      { payload: { kind: 1 } }],
    ['a negative unsigned',   { payload: { kind: 'Prune' }, maxAttempts: -1 }],
    ['a fractional integer',  { payload: { kind: 'Prune' }, maxAttempts: 1.5 }],
    ['an invalid timestamp',  { payload: { kind: 'Prune' }, scheduledTo: 'tomorrow' }],
    ['a string too long',     { payload: { kind: 'Prune' }, idempotencyKey: 'x'.repeat(256) }],
  ])('refuses %s', (_, body) => {
    expect(RequestBody.safeParse(body).success).toBe(false);
  });

  test('checks both the column and its refinement', () => {
    const email = users.schema().pick({ email: true });

    expect(email.safeParse({ email: 'jane.foster@example.com' }).success).toBe(true);
    expect(email.safeParse({ email: 'jane.foster' }).success).toBe(false);
    expect(email.safeParse({ email: `${'x'.repeat(255)}@example.com` }).success).toBe(false);
  });

  test('refuses empty strings in nonempty columns alone', () => {
    const things = table('things', {
      string: t('string').string({ length: 3 }).nonempty(),
      text:   t('text').text().nonempty(),
      citext: t('citext').citext().nonempty(),
      any:    t('any').string(),
    });
    const valid = { string: 'abc', text: 'a', citext: 'a', any: '' };

    expect(things.schema().safeParse(valid).success).toBe(true);
    expect(things.schema().safeParse({ ...valid, string: '' }).success).toBe(false);
    expect(things.schema().safeParse({ ...valid, string: 'abcd' }).success).toBe(false);
    expect(things.schema().safeParse({ ...valid, text: '' }).success).toBe(false);
    expect(things.schema().safeParse({ ...valid, citext: '' }).success).toBe(false);
  });

  test('refuses empty strings whether refined before or after nonempty', () => {
    const before = table('things', { email: t('email').string().refine(z.email().or(z.literal(''))).nonempty() });
    const after  = table('things', { email: t('email').string().nonempty().refine(z.email()) });

    for (const things of [before, after]) {
      expect(things.schema().safeParse({ email: 'jane.foster@example.com' }).success).toBe(true);
      expect(things.schema().safeParse({ email: '' }).success).toBe(false);
    }
  });

  test('never shares defaults', () => {
    const a = RequestBody.parse({ payload: { kind: 'Prune' } });
    const b = RequestBody.parse({ payload: { kind: 'Prune' } });

    expect(a.payload.params).not.toBe(b.payload.params);
  });
});

describe('Table#validate', () => {
  test('is true for a row', () => {
    const value: unknown = task;

    expect(tasks.validate(value)).toBe(true);
    if (tasks.validate(value)) sameType<typeof value, Task>();
  });

  test.each([
    ['nothing',               { }],
    ['null',                  null],
    ['a missing field',       { ...task, id: undefined }],
    ['a missing default',     { ...task, attempts: undefined }],
    ['an uncoerced field',    { ...task, createdAt: AT.toString() }],
    ['an incomplete embed',   { ...task, payload: { kind: 'Prune' } }],
    ['an invalid field',      { ...task, status: 'nope' }],
    ['an unknown field',      { ...task, nope: true }],
  ])('is false for %s', (_, value) => {
    expect(tasks.validate(value)).toBe(false);
  });
});

describe('embedded columns', () => {
  test('parse an item of embedsMany', () => {
    const event = tasks.events.parse({ kind: 'Scheduled' });

    expect(event).toEqual({ id: expect.any(String), kind: 'Scheduled', data: { }, happenedAt: expect.any(DateTime) });
    sameType<typeof event, Task['events'][number]>();
    expect(() => tasks.events.parse({ })).toThrow();
  });

  test('read null fields when they\'re null themselves', () => {
    const things = table('things', { doc: t('doc').embedsOne({ name: t('name').string(), deep: t('deep').embedsOne({ n: t('n').integer() }) }).nullable() });
    const query = from(things).select({ name: things.doc.name, n: things.doc.deep.n });

    sameType<Awaited<ReturnType<typeof query.all>>, { name: string | null, n: number | null }[]>();
  });

  test('parse the value of embedsOne', () => {
    const payload = tasks.payload.parse({ kind: 'Prune' });

    expect(payload).toEqual({ kind: 'Prune', params: { } });
    sameType<typeof payload, Task['payload']>();
  });
});

describe('defineType', () => {
  const slug = defineType({
    primitive: 'STRING',
    schema: z.string().regex(/^[a-z-]{1,}$/),
    features: { unique: true, generated: () => 'a-slug' },
    embed: (value: string) => value,
  });

  test('defines columns with the features it lists', () => {
    const things = table('things', { slug: slug('slug').unique().generated({ on: 'insert' }) });

    sameType<typeof things.infer, { slug: string, __version: number }>();
    expect(things.schema().safeParse({ slug: 'a-slug' }).success).toBe(true);
    expect(things.schema().safeParse({ slug: 'A Slug' }).success).toBe(false);
  });

  test('takes options', () => {
    const code = defineType(({ digits }: { digits: number }) => ({
      primitive: 'STRING',
      schema: z.string().length(digits),
      features: { },
      embed: (value: string) => value,
    }));
    const things = table('things', { code: code('code', { digits: 4 }) });

    expect(things.schema().safeParse({ code: '1234' }).success).toBe(true);
    expect(things.schema().safeParse({ code: '123' }).success).toBe(false);
  });

  test('doesn\'t typecheck other features', () => {
    const rejected = () => {
      // @ts-expect-error not one of its features
      slug('slug').nullable();
      // @ts-expect-error not one of its features
      slug('slug').primaryKey();
      // @ts-expect-error not one of its features
      t('at').timestamp().refine(z.string());
      // @ts-expect-error not one of its features
      t('n').integer().nonempty();
      // @ts-expect-error only strings can be nonempty
      defineType({ primitive: 'INTEGER', schema: z.int(), features: { nonempty: true }, embed: (value: number) => value });
      // @ts-expect-error types that autoincrement can't be generated
      t('id').bigint().generated({ on: 'insert' });
      // @ts-expect-error generated on insert or update
      t('id').uuidv7().generated({ on: 'delete' });
      // @ts-expect-error a refinement has to take the column's values
      t('name').string().refine(z.number());
      // @ts-expect-error not a value of the enum
      t('role').enum(['user', 'admin']).default('nope');
      // @ts-expect-error not a timestamp
      t('at').timestamp().default(() => 1);
      // @ts-expect-error reserved
      table('things', { pick: t('pick').string() });
      // @ts-expect-error not a column of the table
      table('things', { name: t('name').string() }, { searchable: { language: 'english', columns: ['nope'] } });
      // @ts-expect-error not text
      table('things', { n: t('n').integer() }, { searchable: { language: 'english', columns: ['n'] } });
      // @ts-expect-error no columns to search
      table('things', { name: t('name').string() }, { searchable: { language: 'english', columns: [] } });
      // @ts-expect-error no language
      table('things', { name: t('name').string() }, { searchable: { columns: ['name'] } });
      // @ts-expect-error autoincrementing types can't be generated
      defineType({ primitive: 'BIGINT', schema: z.bigint(), features: { autoincrement: true, generated: () => 1n }, embed: (value: bigint) => value });
      // @ts-expect-error embeds something the schema doesn't take
      defineType({ primitive: 'BIGINT', schema: z.bigint(), features: { }, embed: (value: bigint) => String(value) });
    };

    expect(rejected).toBeFunction();
  });

  test('accepts documents as defaults, whatever is in them', () => {
    const things = table('things', { doc: t('doc').embedsOne({ at: t('at').timestamp(), tags: t('tags').json() }).default({ at: AT, tags: [{ a: 1 }] }) });
    const [a, b] = [things.schema().parse({ }), things.schema().parse({ })];

    expect(a).toEqual({ doc: { at: AT, tags: [{ a: 1 }] } });
    expect(a.doc.at).toBeInstanceOf(DateTime);
    expect(a.doc.tags).not.toBe(b.doc.tags);
    expect((a.doc.tags as object[])[0]).not.toBe((b.doc.tags as object[])[0]);
  });

  test('accepts defaults given as a function', () => {
    const things = table('things', { at: t('at').timestamp().default(now) });

    expect(things.schema().parse({ }).at).toBeInstanceOf(DateTime);
  });
});
