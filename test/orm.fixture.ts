import { type IDatabase, defineDatabase, t, table } from '../src/index.js';
import { client as betterSqlite3 } from '../src/clients/better-sqlite3.js';
import { Date, DateTime, Decimal, now, z } from '@reasonable-stack/types';
import { client as bunPostgres } from '../src/clients/bun-postgres.js';
import { client as bunSqlite } from '../src/clients/bun-sqlite.js';
import { dialect as postgres } from '../src/dialects/postgres.js';
import { dialect as sqlite } from '../src/dialects/sqlite.js';
import { afterAll, beforeEach, describe } from 'bun:test';
import { client as pg } from '../src/clients/pg.js';
import { randomUUIDv7 } from 'node:crypto';
import BetterSqlite3 from 'better-sqlite3';
import { Database } from 'bun:sqlite';
import { Pool } from 'pg';
import { SQL } from 'bun';

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// TABLES                                                                     //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const Auth = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('local'),
    local: z.object({ passwordHash: z.string() }),
  }),
  z.object({
    kind: z.literal('oauth'),
    oauth: z.object({ provider: z.string(), accessToken: z.string(), refreshToken: z.string().optional() }),
  }),
]);

export type User = typeof users.infer;

export const users = table('users', {
  id:        t('id').uuidv7().primaryKey().generated({ on: 'insert' }),
  name:      t('name').string({ length: 64 }),
  email:     t('email').string({ length: 255 }).refine(z.email()),
  auth:      t('auth').json().refine(Auth).nullable(),
  role:      t('role').enum(['user', 'admin']).default('user'),
  logins:    t('logins').integer({ unsigned: true }).default(0),
  createdAt: t('created_at').timestamp().generated({ on: 'insert' }),
  updatedAt: t('updated_at').timestamp().generated({ on: 'update' }),
}, {
  searchable: ['name', 'email'],
  indexes: [
    { columns: ['email'], unique: true },
  ],
});

export type Task = typeof tasks.infer;

export const tasks = table('tasks', {
  id:              t('id').uuidv7().primaryKey().generated({ on: 'insert' }),
  parentId:        t('parent_id').uuidv7().nullable(),
  status:          t('status').enum(['scheduled', 'running', 'succeeded', 'failed', 'canceled']).default('scheduled'),
  payload:         t('payload').embedsOne({
    kind:          t('kind').string(),
    params:        t('params').record().default({ }),
  }),
  attempts:        t('attempts').integer({ unsigned: true }).default(0),
  maxAttempts:     t('max_attempts').integer({ unsigned: true }).default(3),
  events:          t('events').embedsMany({
    id:            t('id').uuidv7().default(randomUUIDv7),
    kind:          t('kind').string(),
    data:          t('data').record().default({ }),
    happenedAt:    t('happened_at').timestamp().default(now),
  }),
  idempotencyKey:  t('idempotency_key').string().nullable(),
  createdAt:       t('created_at').timestamp().generated({ on: 'insert' }),
  updatedAt:       t('updated_at').timestamp().generated({ on: 'update' }),
  scheduledTo:     t('scheduled_to').timestamp().default(now),
  lastAttemptedAt: t('last_attempted_at').timestamp().nullable(),
}, {
  indexes: [
    { columns: ['parent_id'], where: 'parent_id IS NOT NULL' },
    { columns: ['status', 'scheduled_to'], where: "status = 'scheduled'" },
    { columns: ['payload'], using: 'gin' },
    { columns: ['idempotency_key'], where: 'idempotency_key IS NOT NULL', unique: true },
  ],
});

// every type there is, both as columns and as embedded fields
const types = () => ({
  bigint:    t('a_bigint').bigint().nullable(),
  binary:    t('a_binary').binary().nullable(),
  boolean:   t('a_boolean').boolean().nullable(),
  date:      t('a_date').date().nullable(),
  decimal:   t('a_decimal').decimal({ precision: 12, scale: 2 }).nullable(),
  enum:      t('an_enum').enum(['a', 'b']).nullable(),
  float:     t('a_float').float().nullable(),
  integer:   t('an_integer').integer().nullable(),
  json:      t('a_json').json().nullable(),
  record:    t('a_record').record().nullable(),
  string:    t('a_string').string().nullable(),
  text:      t('a_text').text().nullable(),
  timestamp: t('a_timestamp').timestamp().nullable(),
  uuid:      t('a_uuid').uuidv7().nullable(),
});

export type Sample = typeof samples.infer;

export const samples = table('samples', {
  id:       t('id').integer().primaryKey().autoincrement(),
  ...types(),
  embedded: t('embedded').embedsOne(types()).nullable(),
  list:     t('list').embedsMany(types()).nullable(),
});

export const sample = {
  bigint:    9007199254740993n, // 2^53 + 1
  binary:    new Uint8Array([0, 1, 127, 128, 255]),
  boolean:   true,
  date:      Date.from('2024-02-29'),
  decimal:   Decimal.from('1234567890.10'),
  enum:      'a' as const,
  float:     0.1,
  integer:   -42,
  json:      { nested: [1, 'two', { three: null }] },
  record:    { key: 'it\'s a "value"' },
  string:    'it\'s a "string"',
  text:      'línea\nuno 🦔',
  timestamp: DateTime.from('2024-02-29T13:45:30.120Z'),
  uuid:      '0190163d-8694-739b-aea5-966c26f8ad91',
};

export const nulls = {
  bigint: null, binary: null, boolean: null, date: null, decimal: null, enum: null, float: null,
  integer: null, json: null, record: null, string: null, text: null, timestamp: null, uuid: null,
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// DATABASES                                                                  //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

// specs empty their tables, so they only ever run on a database of their own
const SERVER = 'postgres://postgres:postgres@localhost:5432';
const DATABASE = 'stack_test';

const createDatabase = async () => {
  const sql = new SQL(`${SERVER}/postgres`, { max: 1 });

  try {
    const found = await sql`SELECT 1 FROM pg_database WHERE datname = ${DATABASE}`;
    if (found.length === 0) await sql.unsafe(`CREATE DATABASE ${DATABASE}`);
  } finally {
    await sql.close();
  }
};

type Logger = IDatabase['loggers'][number];

// a database, along with what closes its connection
type Connected = { db: IDatabase, close: () => Promise<void> };

type Engine = {
  name: 'postgres' | 'sqlite';
  driver: string;
  database: { genSchemaDDL: () => string[] };
  connect: (loggers: Logger[]) => Promise<Connected>;
};

const schema = { users, tasks, samples };

const onSqlite = defineDatabase({ dialect: sqlite, client: bunSqlite, schema });
const onBetterSqlite3 = defineDatabase({ dialect: sqlite, client: betterSqlite3, schema });
const onPostgres = defineDatabase({ dialect: postgres, client: bunPostgres, schema });
const onPg = defineDatabase({ dialect: postgres, client: pg, schema });

const engines: Engine[] = [
  {
    name: 'sqlite',
    driver: 'sqlite',
    database: onSqlite,
    connect: async (loggers) => {
      const handle = new Database(':memory:');
      return { db: onSqlite.harness(handle, { loggers }), close: async () => handle.close() };
    },
  },
  {
    name: 'sqlite',
    driver: 'better-sqlite3',
    database: onBetterSqlite3,
    connect: async (loggers) => {
      const handle = new BetterSqlite3(':memory:');
      return { db: onBetterSqlite3.harness(handle, { loggers }), close: async () => { handle.close(); } };
    },
  },
  {
    name: 'postgres',
    driver: 'postgres',
    database: onPostgres,
    connect: async (loggers) => {
      await createDatabase();
      const handle = new SQL(`${SERVER}/${DATABASE}`);
      return { db: onPostgres.harness(handle, { loggers }), close: () => handle.close() };
    },
  },
  {
    name: 'postgres',
    driver: 'pg',
    database: onPg,
    connect: async (loggers) => {
      await createDatabase();
      const handle = new Pool({ connectionString: `${SERVER}/${DATABASE}` });
      return { db: onPg.harness(handle, { loggers }), close: () => handle.end() };
    },
  },
];

const recreate = async (db: IDatabase, { database }: Engine) => {
  for (const name of ['users', 'tasks', 'samples']) await db.exec(`DROP TABLE IF EXISTS ${name}`, []);
  for (const sql of database.genSchemaDDL()) await db.exec(sql, []);
};

const empty = async (db: IDatabase) => {
  for (const name of ['users', 'tasks', 'samples']) await db.exec(`DELETE FROM ${name}`, []);
};

type Context = {
  db: IDatabase;
  engine: Engine['name'];
  sqls: string[];            // every statement the test ran so far
  errors: (string | Error)[]; // every error logged so far
};

// runs the suite once per database, emptied before each test
export const suite = (name: string, fn: (ctx: Context) => void) => {
  for (const engine of engines) {
    describe(`${name} [${engine.driver}]`, () => {
      const ctx: Context = { db: undefined as never, engine: engine.name, sqls: [], errors: [] };
      const logger: Logger = { debug: (sql) => { ctx.sqls.push(sql); }, error: (error) => { ctx.errors.push(error); } };
      let connected: Connected | undefined;

      beforeEach(async () => {
        if (connected) {
          await empty(ctx.db);
        } else {
          connected = await engine.connect([logger]);
          ctx.db = connected.db;
          await recreate(ctx.db, engine);
        }

        ctx.sqls.length = 0;
        ctx.errors.length = 0;
      });

      afterAll(async () => { await connected?.close(); });

      fn(ctx);
    });
  }
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// ASSERTIONS                                                                 //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;

// flattens objects, so that `A & B` equals `{ ...A, ...B }`
type Flat<T> = T extends Date | DateTime | Decimal | Uint8Array ? T
             : T extends object ? { [K in keyof T]: Flat<T[K]> }
             : T;

// doesn't typecheck unless both types are the same, e.g. `sameType<typeof rows, Task[]>()`
export const sameType = <A, B>(..._: Equals<Flat<A>, Flat<B>> extends true ? [] : [error: 'types differ', a: Flat<A>, b: Flat<B>]) => { };

export const byId = <T extends { id: string }>(rows: T[]): T[] => rows.toSorted((a, b) => a.id < b.id ? -1 : 1);
