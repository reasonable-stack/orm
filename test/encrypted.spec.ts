import { type Account, SECRET, accounts, sameType, suite, users } from './orm.fixture.js';
import { type Schema, genSchemaDDL } from '../src/ddl.js';
import { type Secret, defineDatabase, e, f, from, into, t, table } from './orm.js';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { client as pg } from '../src/clients/pg.js';
import { z } from '@reasonable-stack/types';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';

const URL_OF = (database: string) => `postgres://postgres:postgres@localhost:5432/${database}`;

const github = { id: 1, provider: 'github', accessToken: 'gho_línea\nuno 🦔', refreshToken: 'ghr_1' };
const gitlab = { id: 2, provider: 'gitlab', accessToken: 'glpat', refreshToken: null };

const newKey = () => randomBytes(32).toString('base64');

suite('encrypted columns', (ctx) => {
  const stored = async (id = 1) => {
    const [row] = await ctx.db.exec('SELECT access_token, refresh_token FROM accounts WHERE id = $1', [id]);

    return { access: row!['access_token'] as Uint8Array, refresh: row!['refresh_token'] as Uint8Array | null };
  };

  test('are read as they were written', async () => {
    const created = await into(accounts).values([github, gitlab]).insert(ctx.db);
    const rows = await from(accounts).orderBy(accounts.id).all(ctx.db);
    sameType<typeof rows, Account[]>();
    sameType<Account, { id: number, userId: string | null, provider: string, accessToken: string, refreshToken: string | null, __version: number }>();

    expect(created).toEqual([{ ...github, userId: null, __version: 1 }, { ...gitlab, userId: null, __version: 1 }]);
    expect(rows).toEqual(created);
  });

  test.each(['', ' ', 'a', '\0', '🦔'.repeat(5000)])('take any text', async (accessToken) => {
    await into(accounts).values({ ...github, accessToken }).insert(ctx.db, { returning: false });

    expect(await from(accounts).select(accounts.accessToken).one(ctx.db)).toBe(accessToken);
  });

  test('are binaries the text isn\'t in, never the same twice', async () => {
    await into(accounts).values([{ ...github, refreshToken: github.accessToken }, { ...gitlab, accessToken: github.accessToken }]).insert(ctx.db);
    const first = await stored(1);
    const second = await stored(2);

    const all = [first.access, first.refresh!, second.access].map(value => Buffer.from(value));
    expect(all.map(value => value.length)).toEqual(all.map(() => Buffer.byteLength(github.accessToken) + 33));
    expect(all.some(value => value.includes('gho_'))).toBe(false);
    expect(new Set(all.map(value => value.toString('hex'))).size).toBe(3);
    expect(second.refresh).toBeNull();
  });

  test('are updated', async () => {
    await into(accounts).values(github).insert(ctx.db);
    const query = from(accounts).where(accounts.id, '=', 1);

    expect(await query.update(ctx.db, { set: { accessToken: 'b' } })).toEqual([{ ...github, userId: null, accessToken: 'b', __version: 2 }]);
    expect(await query.update(ctx.db, { set: { refreshToken: null }, returning: { token: accounts.refreshToken } })).toEqual([{ token: null }]);
    expect(await query.one(ctx.db)).toMatchObject({ accessToken: 'b', refreshToken: null });
  });

  test('are upserted', async () => {
    await into(accounts).values(github).insert(ctx.db);
    const upsert = (accessToken: string, changes: object) =>
      accounts.create(ctx.db, { ...github, accessToken }, { conflict: { on: ['provider'], do: changes } });

    expect(await upsert('b', { replace: ['accessToken'] })).toMatchObject({ accessToken: 'b', __version: 2 });
    expect(await upsert('c', { set: { accessToken: 'd' } })).toMatchObject({ accessToken: 'd', __version: 3 });
  });

  test('are read from aliases, joins, lists and transactions', async () => {
    const user = await users.create(ctx.db, { name: 'Jane', email: 'jane@example.com' });
    const lonely = await users.create(ctx.db, { name: 'Thor', email: 'thor@example.com' });
    await into(accounts).values([{ ...github, userId: user.id }, { ...gitlab, userId: user.id }]).insert(ctx.db);
    const a = accounts.as('a');
    const joined = from(users).leftJoin(a, e(a.userId, '=', users.id));

    const rows = await joined.orderBy([users.name, a.id]).select({ name: users.name, token: a.accessToken }).all(ctx.db);
    sameType<typeof rows, ({ name: string, token: string | null })[]>();
    expect(rows).toEqual([{ name: 'Jane', token: github.accessToken }, { name: 'Jane', token: 'glpat' }, { name: lonely.name, token: null }]);

    const lists = await joined.groupBy(users.id).orderBy(users.name).select({ whole: e.collect(a), some: e.collect({ refresh: a.refreshToken }).filter(a.refreshToken, 'IS NOT', null) }).all(ctx.db);
    expect(lists[0]!.whole.map(row => row.accessToken).toSorted()).toEqual([github.accessToken, 'glpat'].toSorted());
    expect(lists[0]!.some).toEqual([{ refresh: 'ghr_1' }]);
    expect(lists[1]).toEqual({ whole: [], some: [] });

    const within = await ctx.db.transaction(tx => tx.transaction(tx => from(accounts).where(accounts.id, '=', 1).one(tx)));
    expect(within?.accessToken).toBe(github.accessToken);
  });

  test('are counted and compared to null', async () => {
    await into(accounts).values([github, gitlab]).insert(ctx.db);
    const tokenless = from(accounts).where(accounts.refreshToken, 'IS', null);

    expect(await tokenless.select(accounts.id).all(ctx.db)).toEqual([2]);
    expect(await from(accounts).where(e(accounts.refreshToken, 'IS NOT', null)).select(accounts.id).all(ctx.db)).toEqual([1]);
    expect(await from(accounts).select(e.count(accounts.refreshToken)).one(ctx.db)).toBe(1);
    expect(await tokenless.count(ctx.db)).toBe(1);
  });

  test('are still validated', async () => {
    const Token = z.string().startsWith('gho_');
    const strict = table('accounts', {
      id: t('id').integer().primaryKey(),
      provider: t('provider').string(),
      accessToken: t('access_token').text().encrypted().nonempty().refine(Token),
      refreshToken: t('refresh_token').text().nonempty().nullable().encrypted(),
    });
    const insert = (values: object) => into(strict).values({ id: 1, provider: 'github', accessToken: 'gho_1', ...values }).insert(ctx.db);

    await expect(insert({ accessToken: 'nope' })).rejects.toThrow();
    await expect(insert({ accessToken: '' })).rejects.toThrow();
    await expect(insert({ refreshToken: '' })).rejects.toThrow();
    await expect(insert({ accessToken: null })).rejects.toThrow();
    expect(ctx.sqls).toEqual([]);
    expect(await insert({ })).toEqual([{ id: 1, provider: 'github', accessToken: 'gho_1', refreshToken: null, __version: 1 }]);
  });

  test('are refused where they\'d have to be made sense of', async () => {
    const { accessToken: token, refreshToken: refresh, id, provider } = accounts;
    const all = from(accounts);
    const refused = 'is encrypted, so it can only be selected, collected, counted, or compared to null';

    const queries = [
      // @ts-expect-error
      all.where(token, '=', 'a'),
      // @ts-expect-error
      all.where(token, 'LIKE', 'a'),
      // @ts-expect-error
      all.where(token, 'IN', ['a']),
      // @ts-expect-error
      all.where(token, 'BETWEEN', ['a', 'b']),
      // @ts-expect-error
      all.where(refresh, 'IS DISTINCT FROM', 'a'),
      // @ts-expect-error
      all.where(e(token, '=', 'a')),
      // @ts-expect-error
      all.where(token, '=', refresh),
      // @ts-expect-error
      all.where(provider, '=', token),
      // @ts-expect-error
      all.where(e(provider, '=', token)),
      // @ts-expect-error
      all.orderBy(token),
      // @ts-expect-error
      all.orderBy(e.desc(token)),
      // @ts-expect-error
      all.groupBy(token).select(e.count(id)),
      // @ts-expect-error
      all.select(e.max(token)),
      // @ts-expect-error
      all.select(e.count(id).filter(token, '=', 'a')),
      all.where(e(f`length(${token}) > 1`)),
      all.select({ token }).orderBy(e.asc('token')),
      all.groupBy(id).select({ id, token }).having('token', '=', 'a'),
      all.where(f`${id}`.as(t.text().encrypted()), '=', 'a'),
    ];

    for (const query of queries) await expect((query as typeof all).all(ctx.db)).rejects.toThrow(refused);
    await expect(all.where(token as never, '=', 'a' as never).update(ctx.db, { set: { provider: 'b' } })).rejects.toThrow(refused);
    await expect(all.where(token as never, '=', 'a' as never).delete(ctx.db)).rejects.toThrow('"accounts.accessToken" is encrypted');
    // @ts-expect-error
    await expect(into(accounts).values(github).insert(ctx.db, { conflict: { on: ['accessToken'], do: 'nothing' } })).rejects.toThrow('"accessToken" is encrypted, so rows can\'t conflict on it');

    expect(ctx.sqls).toEqual([]);
  });

  test('aren\'t in what\'s logged, nor in errors', async () => {
    await into(accounts).values(github).insert(ctx.db);
    const failure = await into(accounts).values(github).insert(ctx.db).catch(error => error);
    const told = [...ctx.sqls, ...ctx.errors, failure].map(it => Bun.inspect(it)).join('\n');

    expect(ctx.errors).toHaveLength(1);
    expect(told).not.toContain('gho_');
    expect(told).not.toContain(SECRET);
  });

  test('aren\'t read once tampered with', async () => {
    await into(accounts).values(github).insert(ctx.db);
    const { access } = await stored();
    const read = async (value: Uint8Array) => {
      await ctx.db.exec('UPDATE accounts SET access_token = $1', [value]);

      return from(accounts).one(ctx.db);
    };
    const flipped = (at: number) => Buffer.from(access).map((byte, i) => i === at ? byte ^ 1 : byte);

    for (const at of [5, 17, access.length - 1]) await expect(read(flipped(at))).rejects.toThrow('"access_token" can\'t be decrypted, it isn\'t as it was when encrypted');
    await expect(read(flipped(1))).rejects.toThrow('encrypted with a key that isn\'t in `secret`');
    for (const value of [flipped(0), Buffer.of(), Buffer.from(access).subarray(0, 32)]) await expect(read(value)).rejects.toThrow('it isn\'t an encrypted value');
    expect(await read(access)).toMatchObject({ accessToken: github.accessToken });
  });
});

describe('encrypted()', () => {
  test('leaves little else to tell the column', () => {
    const column = t('a').text().encrypted();
    sameType<Extract<keyof typeof column, string>, 'nullable' | 'nonempty' | 'refine'>();

    // @ts-expect-error
    expect(() => column.default('a')).toThrow('"a" is encrypted, so it can\'t have a default');
    // @ts-expect-error
    expect(() => column.unique()).toThrow('"a" is encrypted, so it can\'t be unique');
    // @ts-expect-error
    expect(() => column.primaryKey()).toThrow('"a" is encrypted, so it can\'t be a primary key');
    // @ts-expect-error
    expect(() => t('a').text().default('a').encrypted()).toThrow('can\'t have a default');
    // @ts-expect-error
    expect(() => t('a').text().primaryKey().encrypted()).toThrow('can\'t be a primary key');
    expect(() => t('a').text().unique().encrypted()).toThrow('can\'t be unique');
  });

  test('is only for text', () => {
    // @ts-expect-error
    expect(() => t('a').string().encrypted()).toThrow('"a" can\'t be encrypted, only text() can');
    // @ts-expect-error
    expect(() => t('a').binary().encrypted()).toThrow('"a" can\'t be encrypted, only text() can');
  });

  test('isn\'t for embedded fields, indexes nor searches', () => {
    const columns = { id: t('id').integer().primaryKey(), token: t('a_token').text().encrypted() };

    expect(() => t('a').embedsOne({ token: t('token').text().encrypted() })).toThrow('"token" is an embedded field, which can\'t be encrypted');
    expect(() => table('things', columns, { indexes: [{ columns: ['a_token'] }] })).toThrow('"a_token" is encrypted, so it can\'t be indexed');
    // @ts-expect-error
    expect(() => table('things', columns, { searchable: { language: 'simple', columns: ['token'] } })).toThrow('"token" can\'t be searchable');
  });

  test('makes schemas of text', () => {
    const { id, provider, accessToken } = github;

    expect(accounts.schema().parse({ id, userId: null, provider, accessToken })).toEqual({ id, userId: null, provider, accessToken, refreshToken: null });
    expect(accounts.validate({ ...github, userId: null, __version: 1 })).toBe(true);
  });
});

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// KEYS AND MIGRATIONS, whichever the client                                  //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const opened: { close(): Promise<void> }[] = [];
afterAll(async () => { for (const db of opened) await db.close(); });

const open = async (schema: Schema, secret?: Secret) => {
  const db = await defineDatabase({ client: pg, schema }).harness(new Pool({ connectionString: URL_OF('stack_test'), max: 1 }), { experimental: { secret } });
  opened.push(db);

  return db;
};

const plain = table('vault', { id: t('id').integer().primaryKey(), token: t('token').text() });
const vault = table('vault', { id: t('id').integer().primaryKey(), token: t('token').text().encrypted() });

describe('secret', () => {
  const [OLD, NEW] = [newKey(), newKey()];

  const refused = async (secret: unknown, message: string) => {
    const pool = new Pool({ connectionString: URL_OF('stack_test_never_created') });
    const error = await defineDatabase({ client: pg, schema: { vault, accounts } }).harness(pool, { experimental: { secret: secret as Secret } }).catch(error => error);

    expect(error.message).toContain(message);
    expect(pool.totalCount).toBe(0);
    await pool.end();

    return error.message as string;
  };

  beforeEach(async () => {
    const db = await open({ });
    await db.exec('DROP TABLE IF EXISTS vault', []);
    for (const sql of genSchemaDDL({ vault })) await db.exec(sql, []);
  });

  test('is needed as soon as there are encrypted columns, before connecting', async () => {
    await refused(undefined, '"vault.token", "accounts.access_token", "accounts.refresh_token" can\'t be encrypted without an `experimental.secret`');
    await open({ plain });
  });

  test('is needed by tables that aren\'t in the schema too', async () => {
    const db = await open({ });

    await expect(into(vault).values({ id: 1, token: 'a' }).insert(db)).rejects.toThrow('"token" can\'t be encrypted without an `experimental.secret`');
  });

  test.each([
    ['empty',              ''],
    ['a password',         'correct horse battery staple'],
    ['too short',          randomBytes(16).toString('base64')],
    ['too long',           randomBytes(33).toString('base64')],
    ['in hex',             randomBytes(32).toString('hex')],
    ['followed by a line', `${newKey()}\n`],
    ['null',               null],
  ])('takes no key that\'s %s', async (_, key) => {
    const messages = [
      await refused({ key }, '`secret.key` isn\'t a key'),
      await refused({ key: NEW, readonly: [OLD, key] }, '`secret.readonly[1]` isn\'t a key'),
      ...typeof key === 'string' ? [await refused(key, '`secret` isn\'t a key')] : [],
    ];

    if (key) messages.forEach(message => expect(message).not.toContain(key));
  });

  test('takes no key twice', async () => {
    await refused({ key: NEW, readonly: [NEW] }, '`secret` has the same key twice');
  });

  test('is rotated without anything being unreadable along the way', async () => {
    const before = await open({ vault }, OLD);
    const ready = await open({ vault }, { key: OLD, readonly: [NEW] });
    const rotating = await open({ vault }, { key: NEW, readonly: [OLD] });
    const after = await open({ vault }, NEW);
    const readBy = (db: typeof before) => from(vault).orderBy(vault.id).select(vault.token).all(db);

    await into(vault).values({ id: 1, token: 'a' }).insert(before);
    await into(vault).values({ id: 2, token: 'b' }).insert(ready);
    expect(await readBy(before)).toEqual(['a', 'b']);

    await into(vault).values({ id: 3, token: 'c' }).insert(rotating);
    expect(await readBy(ready)).toEqual(['a', 'b', 'c']);
    expect(await readBy(rotating)).toEqual(['a', 'b', 'c']);
    await expect(readBy(before)).rejects.toThrow('"token" can\'t be decrypted, it was encrypted with a key that isn\'t in `secret`');
    await expect(readBy(after)).rejects.toThrow('a key that isn\'t in `secret`');

    for (const { id, token, __version } of await from(vault).all(rotating)) {
      await from(vault).where(vault.id, '=', id).where(vault.__version, '=', __version).update(rotating, { set: { token } });
    }

    expect(await readBy(after)).toEqual(['a', 'b', 'c']);
  });
});

describe('migrations', () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach(dir => rmSync(dir, { recursive: true, force: true })));

  // runs migrations from one schema to the next, on tables of their own
  const migrating = async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orm-encrypted-'));
    dirs.push(dir);
    const db = await open({ }, SECRET);
    await db.exec('DROP TABLE IF EXISTS vault, vault_migrations', []);
    const using = (schema: Schema) => defineDatabase({ client: pg, schema, migrations: { dir: pathToFileURL(`${dir}/`), table: 'vault_migrations' } });

    return {
      db,
      snapshot: (table: Schema[string]) => using({ table }).snapshot(),
      files: () => readdirSync(join(dir, 'migrations')),
      to: async (table: Schema[string]) => {
        const urls = await using({ table }).snapshot();
        await using({ table }).migrate(db);
        expect(await using({ table }).snapshot()).toEqual([]);

        return urls.map(url => readFileSync(url, 'utf8')).join('');
      },
    };
  };

  const id = t('id').integer().primaryKey();

  test('create them as binaries', async () => {
    const { to } = await migrating();

    expect(await to(vault)).toBe('CREATE TABLE "vault" (\n  "id" INTEGER NOT NULL PRIMARY KEY,\n  "token" BYTEA NOT NULL,\n  "__version" INTEGER NOT NULL DEFAULT 1\n);\n');
  });

  test('move a text column over, one step at a time', async () => {
    const { db, to } = await migrating();
    const token = t('token').text();
    const sealed = t('sealed').text().encrypted();
    const moving = table('vault', { id, token, sealed: sealed.nullable() });
    const moved = table('vault', { id, token: token.nullable(), sealed });
    const done = table('vault', { id, sealed });

    await to(plain);
    await into(plain).values([{ id: 1, token: 'a' }, { id: 2, token: 'b' }]).insert(db);

    expect(await to(moving)).toBe('ALTER TABLE "vault" ADD COLUMN "sealed" BYTEA;\n');
    for (const { id, token } of await from(moving).where(moving.sealed, 'IS', null).all(db)) {
      await from(moving).where(moving.id, '=', id).update(db, { set: { sealed: token } });
    }

    expect(await to(moved)).toBe('ALTER TABLE "vault" ALTER COLUMN "token" DROP NOT NULL;\n\nALTER TABLE "vault" ALTER COLUMN "sealed" SET NOT NULL;\n');
    await into(moved).values({ id: 3, sealed: 'c' }).insert(db);

    expect(await to(done)).toBe('ALTER TABLE "vault" DROP COLUMN "token";\n');
    expect(await from(done).orderBy(done.id).all(db)).toEqual([{ id: 1, sealed: 'a', __version: 2 }, { id: 2, sealed: 'b', __version: 2 }, { id: 3, sealed: 'c', __version: 1 }]);
  });

  test('make them required only once they\'re filled in, and nullable again', async () => {
    const { db, to } = await migrating();
    const nullable = table('vault', { id, token: t('token').text().encrypted().nullable() });
    await to(nullable);
    await into(nullable).values({ id: 1 }).insert(db);

    await expect(to(vault)).rejects.toThrow('contains null values');
    expect(await from(nullable).all(db)).toEqual([{ id: 1, token: null, __version: 1 }]);

    await from(nullable).update(db, { set: { token: 'a' } });
    await defineDatabase({ client: pg, schema: { vault }, migrations: { dir: pathToFileURL(`${dirs.at(-1)}/`), table: 'vault_migrations' } }).migrate(db);
    await expect(db.exec('INSERT INTO vault (id) VALUES (2)', [])).rejects.toThrow('null value in column "token"');

    expect(await to(nullable)).toBe('ALTER TABLE "vault" ALTER COLUMN "token" DROP NOT NULL;\n');
    expect(await from(nullable).all(db)).toEqual([{ id: 1, token: 'a', __version: 2 }]);
  });

  test('can\'t add them to existing rows when they\'re required', async () => {
    const { to, snapshot, files } = await migrating();
    await to(table('vault', { id }));

    await expect(snapshot(vault)).rejects.toThrow('"vault.token" is required, yet there\'s no value for the rows that already exist. Make it nullable until they\'re filled in');
    expect(files()).toHaveLength(1);
  });

  test.each([
    ['text',     plain],
    ['a binary', table('vault', { id, token: t('token').binary() })],
  ])('can\'t turn %s into one, nor back', async (_, other) => {
    const there = await migrating();
    await there.to(other);
    await expect(there.snapshot(vault)).rejects.toThrow('"vault.token" can\'t become encrypted, since migrations have no key');

    const back = await migrating();
    await back.to(vault);
    await expect(back.snapshot(other)).rejects.toThrow('"vault.token" can\'t stop being encrypted');
  });
});
