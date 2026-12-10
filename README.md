# @reasonable-stack/orm

A reasonably good ORM for SQL databases on TypeScript.

It's a type-safe query builder for PostgreSQL and SQLite, on Bun or Node, that
writes its own migrations.

```ts
import { defineDatabase, from, into, t, table } from '@reasonable-stack/orm';
import { dialect } from '@reasonable-stack/orm/dialects/postgres';
import { client } from '@reasonable-stack/orm/clients/pg';
import { Pool } from 'pg';

const users = table('users', {
  id:        t('id').uuidv7().primaryKey().generated({ on: 'insert' }),
  name:      t('name').string({ length: 64 }),
  email:     t('email').string().unique(),
  createdAt: t('created_at').timestamp().generated({ on: 'insert' }),
});

const { harness } = defineDatabase({ dialect, client, schema: { users } });
const db = harness(new Pool({ connectionString: 'postgres://localhost:5432/app' }));

await into(users)
  .values({ name: 'Jane Foster', email: 'jane@example.com' })
  .insert(db);

const jane = await from(users)
  .where(users.email, '=', 'jane@example.com')
  .select({ id: users.id, name: users.name })
  .one(db);
// → { id: string, name: string } | null
```

- Columns, operators and values are type-checked and autocompleted.
- Values are validated before any SQL runs.
- No singletons: you always pass the database explicitly.


## Contents

- [Install](#install)
- [Connecting](#connecting)
- [Tables](#tables)
  - [Column types](#column-types)
  - [Modifiers](#modifiers)
  - [Embedded documents](#embedded-documents)
  - [Refinements](#refinements)
  - [Indexes](#indexes)
  - [Types and schemas](#types-and-schemas)
- [Insert](#insert)
  - [On conflict](#on-conflict)
- [Select](#select)
  - [Where](#where)
  - [Picking columns](#picking-columns)
  - [Order, limit and offset](#order-limit-and-offset)
- [Joins](#joins)
- [Aggregates](#aggregates)
- [Update](#update)
- [Delete](#delete)
- [Transactions](#transactions)
- [Migrations](#migrations)
- [Raw SQL](#raw-sql)
- [License](#license)


## Install

```sh
bun add @reasonable-stack/orm
```

Then pick a client for your database and runtime, which is what talks to the
database's driver. Drivers that aren't built into Bun need their own package:

| database   | client                                         | harnesses                      | runs on   | needs                    |
| :--------- | :--------------------------------------------- | :----------------------------- | :-------- | :----------------------- |
| PostgreSQL | `@reasonable-stack/orm/clients/bun-postgres`   | `SQL` of `bun`                 | Bun       |                          |
| PostgreSQL | `@reasonable-stack/orm/clients/pg`             | `Pool` of `pg`                 | Node, Bun | `bun add pg`             |
| SQLite     | `@reasonable-stack/orm/clients/bun-sqlite`     | `Database` of `bun:sqlite`     | Bun       |                          |
| SQLite     | `@reasonable-stack/orm/clients/better-sqlite3` | `Database` of `better-sqlite3` | Node, Bun | `bun add better-sqlite3` |

Requires Bun 1.4.4 or later, or Node 22 or later, and TypeScript 6.0 or later
for the types. Timestamps are read as `DateTime`s, dates as `Date`s and
decimals as `Decimal`s of
[`@reasonable-stack/types`](https://www.npmjs.com/package/@reasonable-stack/types),
which is installed along with it.


## Connecting

A database is set up once, with the SQL dialect it speaks, the client that
talks to it, and the tables it has:

```ts
import { defineDatabase } from '@reasonable-stack/orm';
import { dialect } from '@reasonable-stack/orm/dialects/postgres';
import { client } from '@reasonable-stack/orm/clients/pg';

export const { harness, snapshot, migrate } = defineDatabase({
  dialect,
  client,
  schema: { users, tasks },
  migrations: { dir: new URL('../db/', import.meta.url) }, // see Migrations
});
```

`harness()` readies a connection of the driver's for the ORM, and returns the
database that queries take. You make the connection, so you can share it with
other libraries, but the ORM takes it over: closing the database closes the
connection, once the transactions underway are over:

```ts
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = harness(pool);

const rows = await from(schools).all(db);
betterAuth({ database: pool });

await db.close(); // ends the pool
```

Transactions get a database that can't be closed, since the connection under
them isn't theirs.

Readying a connection changes it, for the ORM to work as it should:

- SQLite has no `base64()` nor `unbase64()` functions, so they're added to it.
- SQLite waits 5 seconds for other processes to let go of the database, unless
  it's been told how long to wait already (`PRAGMA busy_timeout`).
- SQLite writes ahead to a log, so that readers don't wait for writers, nor
  writers for readers, unless it's been told to journal otherwise
  (`PRAGMA journal_mode`). It's kept in the database's file, for every process
  that opens it, and in-memory databases have no such thing.
- A `pg` pool would crash the process when an idle connection is lost, unless
  something handles its `'error'` events, so errors are handled when nothing
  else does.

SQLite has a single connection, so whatever else uses it while an ORM
transaction is open is part of that transaction.

```ts
import { Database } from 'bun:sqlite';
import { dialect } from '@reasonable-stack/orm/dialects/sqlite';
import { client } from '@reasonable-stack/orm/clients/bun-sqlite';

const { harness } = defineDatabase({ dialect, client, schema: { users, tasks } });

const db = harness(new Database('./app.sqlite'));
```

Loggers are told of every statement, and of every error, but never of the
values that go with a statement. A logger is anything with `debug(sql)` and
`error(error)` methods, such as `console`:

```ts
const db = harness(pool, { loggers: [console] });
```


## Tables

```ts
import { randomUUIDv7 } from 'node:crypto';
import { now, z } from '@reasonable-stack/types';
import { table, t } from '@reasonable-stack/orm';

const tasks = table('tasks', {
  id:             t('id').uuidv7().primaryKey().generated({ on: 'insert' }),
  parentId:       t('parent_id').uuidv7().nullable(),
  status:         t('status').enum(['scheduled', 'running', 'succeeded', 'failed']).default('scheduled'),
  payload:        t('payload').embedsOne({
    kind:         t('kind').string(),
    params:       t('params').record().default({}),
  }),
  attempts:       t('attempts').integer({ unsigned: true }).default(0),
  maxAttempts:    t('max_attempts').integer({ unsigned: true }).default(3),
  events:         t('events').embedsMany({
    id:           t('id').uuidv7().default(randomUUIDv7),
    kind:         t('kind').string(),
    happenedAt:   t('happened_at').timestamp().default(now),
  }).default([]),
  idempotencyKey: t('idempotency_key').string().nullable(),
  createdAt:      t('created_at').timestamp().generated({ on: 'insert' }),
  updatedAt:      t('updated_at').timestamp().generated({ on: 'update' }),
  scheduledTo:    t('scheduled_to').timestamp().default(now),
});

const users = table('users', {
  id:        t('id').uuidv7().primaryKey().generated({ on: 'insert' }),
  name:      t('name').string({ length: 64 }),
  email:     t('email').string().refine(z.email()).unique(),
  role:      t('role').enum(['user', 'admin']).default('user'),
  logins:    t('logins').integer({ unsigned: true }).default(0),
  createdAt: t('created_at').timestamp().generated({ on: 'insert' }),
});
```

`t()` takes a column's name in the database, and its key is its name in
TypeScript (`scheduledTo` → `scheduled_to`). A table's columns are its
properties: `tasks.status` is the `status` column, for queries to use.

### Column types

| builder                          | TS type                  | postgres           | sqlite                |
| :------------------------------- | :----------------------- | :----------------- | :-------------------- |
| `.bigint({ unsigned? })`         | `bigint`                 | `BIGINT`           | `INTEGER`             |
| `.binary()`                      | `Uint8Array`             | `BYTEA`            | `BLOB`                |
| `.boolean()`                     | `boolean`                | `BOOLEAN`          | `INTEGER`             |
| `.citext()`                      | `string`                 | `CITEXT`           | `TEXT COLLATE NOCASE` |
| `.date()`                        | `Date`                   | `DATE`             | `TEXT`                |
| `.decimal({ precision, scale })` | `Decimal`                | `NUMERIC(p, s)`    | `REAL`                |
| `.enum([...values])`             | a union of the values    | `VARCHAR(n)`       | `TEXT`                |
| `.float()`                       | `number`                 | `DOUBLE PRECISION` | `REAL`                |
| `.integer({ unsigned? })`        | `number`                 | `INTEGER`          | `INTEGER`             |
| `.json()`                        | `unknown`, until refined | `JSONB`            | `TEXT`                |
| `.record()`                      | `Record<string, any>`    | `JSONB`            | `TEXT`                |
| `.string({ length? })`           | `string`                 | `VARCHAR(length)`  | `TEXT`                |
| `.text()`                        | `string`                 | `TEXT`             | `TEXT`                |
| `.timestamp()`                   | `DateTime`               | `TIMESTAMPTZ`      | `INTEGER`             |
| `.uuidv7()`                      | `string`                 | `UUID`             | `TEXT`                |
| `.embedsOne({ ... })`            | an object                | `JSONB`            | `TEXT`                |
| `.embedsMany({ ... })`           | a list of objects        | `JSONB`            | `TEXT`                |

SQLite tables are `STRICT`, so each column only takes values of its type.

`.citext()` is text that compares without regard to case, in queries, unique
keys and indexes alike: `'Jane@Example.com'` equals `'jane@example.com'`, and
reads back as it was written. On PostgreSQL it comes from the `citext`
extension, which the schema and migrations create where it's needed. SQLite
only ignores the case of ASCII letters (`'É'` doesn't equal `'é'`). Embedded
fields can't be `.citext()`.

`.string()` holds up to 255 characters, unless given a `length`, and
`.enum()`'s `n` is its longest value's length. `unsigned` numbers can't go
below zero, which the database checks too. `.uuidv7()` only takes version 7
UUIDs, which sort by when they were made.

`.timestamp()` values are `DateTime`s, which are always in UTC, to the
millisecond, so the database's time zone never matters: SQLite keeps them as
epoch milliseconds. `.date()` values are `Date`s, which have no time or time
zone to them.

`.decimal()` values are `Decimal`s, which are exact. They're kept at the
column's `scale` (`12.3` is read back as `12.30` at a scale of 2), and values
with more decimal places than `scale`, or more digits in all than `precision`,
are refused. SQLite keeps them as `REAL`s, which are exact up to 15 digits.

### Modifiers

Columns are required, unless they're told otherwise:

| modifier             | effect                                                         |
| :------------------- | :------------------------------------------------------------- |
| `.nullable()`        | takes `null`, which it is when left out of an insert           |
| `.default(value)`    | what it is when left out of an insert                          |
| `.primaryKey()`      | part of the primary key, which updates can't change            |
| `.unique()`          | no two rows have the same value                                |
| `.autoincrement()`   | counted up by the database, when left out of an insert         |
| `.generated({ on })` | made up by its type, when left out of an insert                |
| `.refine(schema)`    | validated by a zod schema too, see [Refinements](#refinements) |

A default that's a function is called for each row, and any other is copied
for each row. Many columns that are `.primaryKey()` make a composite key.

`.generated()` columns make up a value of their own when they're given none: a
new UUID for `.uuidv7()`, the current time for `.timestamp()`, and today for
`.date()`. With `on: 'insert'`, they do so when a row is inserted, and with
`on: 'update'`, whenever it's updated too. `.autoincrement()` columns are counted up by the database, and
are given a value for all rows of an insert, or for none.

Only the modifiers that make sense for a type are there, and TypeScript won't
let you call others:

| type                                          | `.primaryKey()` | `.unique()` | `.autoincrement()` | `.generated()` | `.refine()` |
| :-------------------------------------------- | :-------------- | :---------- | :----------------- | :------------- | :---------- |
| `.bigint()`, `.integer()`                     | yes             | yes         | yes                |                | yes         |
| `.string()`, `.text()`, `.enum()`             | yes             | yes         |                    |                | yes         |
| `.uuidv7()`                                   | yes             | yes         |                    | yes            | yes         |
| `.date()`, `.timestamp()`                     | yes             | yes         |                    | yes            |             |
| `.decimal()`, `.float()`                      |                 | yes         |                    |                | yes         |
| `.binary()`                                   |                 | yes         |                    |                |             |
| `.json()`, `.record()`                        |                 |             |                    |                | yes         |
| `.boolean()`, `.embedsOne()`, `.embedsMany()` |                 |             |                    |                |             |

All of them take `.nullable()` and `.default()`.

### Embedded documents

`.embedsOne()` and `.embedsMany()` columns keep a document, or a list of them,
whose fields are columns too: they take any type and modifier, and are
validated just the same.

```ts
const event = tasks.events.parse({ kind: 'Scheduled' });
// → { id: string, kind: string, happenedAt: DateTime }

const payload = tasks.payload.parse({ kind: 'Prune' });
// → { kind: string, params: Record<string, any> }
```

`parse()` validates a document, and fills in its defaults. The fields of an
`.embedsOne()` column are its properties, so queries can use them like any
other column (`tasks.payload.kind`). Those of an `.embedsMany()` column aren't,
but updates can [`push`](#update) documents onto its list.

Fields are stored under their name in the database (`happened_at`), and can't
be generated, nor autoincrement. Their names can't start with `$`, nor have
`"` or `\` in them, and none can be called `parse`.

### Refinements

`.refine()` validates a column with a [zod](https://zod.dev) schema, on top of
its type, which makes its values whatever the schema outputs. The schema has to
take the column's values: a `.string()` can be refined by `z.email()`, but not
by `z.number()`.

```ts
import { z } from '@reasonable-stack/types';

const Auth = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local'), passwordHash: z.string() }),
  z.object({ kind: z.literal('oauth'), provider: z.string(), accessToken: z.string() }),
]);

const accounts = table('accounts', {
  id:    t('id').uuidv7().primaryKey().generated({ on: 'insert' }),
  email: t('email').string().refine(z.email()),
  auth:  t('auth').json().refine(Auth).nullable(),
});
```

`z` of `@reasonable-stack/types` is zod 4, along with schemas for its own
types. `.enum()` and `.record()` are refinements themselves: of a `.string()`
and of a `.json()` column.

### Indexes

```ts
const tasks = table('tasks', { ... }, {
  indexes: [
    { columns: ['parent_id'], where: 'parent_id IS NOT NULL' },
    { columns: ['status', 'scheduled_to'], where: "status = 'scheduled'" },
    { columns: ['payload'], using: 'gin' },
    { columns: ['scheduled_to DESC'], name: 'tasks_latest_idx' },
    { columns: ['idempotency_key'], unique: true, where: 'idempotency_key IS NOT NULL' },
  ],
});
```

`columns` are names of columns in the database, or SQL. An index is named after
its table and columns (`tasks_status_scheduled_to_idx`), unless it's given a
`name`, and names have to be unique in the whole database. SQLite only has
B-tree indexes, so it leaves out those `using` anything else. `.unique()`
columns have a unique index of their own.

### Types and schemas

```ts
type Task = typeof tasks.infer;
```

`infer` is the type of a table's rows, as they're read: there's no value to it.

`schema()` is the zod schema of a table's rows, which coerces values and fills
in defaults, e.g. to validate a request's body:

```ts
const TaskRequest = tasks.schema().pick({ payload: true, scheduledTo: true });

const body = TaskRequest.parse({ payload: { kind: 'Prune' }, scheduledTo: '2026-12-09T13:45:00Z' });
// → { payload: { kind: 'Prune', params: {} }, scheduledTo: DateTime }
```

It requires the values that inserts make up, such as `.generated()` and
`.autoincrement()` columns, since rows always have them.

`validate()` tells whether a value is one of the table's rows, as it's read from
the database:

```ts
if (tasks.validate(value)) value.status; // value: Task
```

`columnsMappingOf()` maps the keys of a table's columns to their names in the
database, and `ColumnsMapping` is its type:

```ts
import { type ColumnsMapping, columnsMappingOf } from '@reasonable-stack/orm';

const mapping = columnsMappingOf(users.pick({ id: true, createdAt: true }));
// → { id: 'id', createdAt: 'created_at' }

type UserColumns = ColumnsMapping<typeof users>; // { id: 'id', …, createdAt: 'created_at' }
```

`as()` is the same table under an alias, for [joins](#joins). `pick()` and
`omit()` are the same table, read as some of its columns, for
[selecting](#picking-columns). A table spreads into its columns
(`{ ...tasks }`), and none of its columns can be called `as`, `create`,
`infer`, `omit`, `pick`, `schema` or `validate`.


## Insert

```ts
import { into } from '@reasonable-stack/orm';

const rows = await into(tasks)
  .values({ payload: { kind: 'Prune' } })
  .values([{ payload: { kind: 'Purge' } }, { payload: { kind: 'Email' }, maxAttempts: 5 }])
  .insert(db);
// → Task[]
```

Inserts return the rows they inserted, unless they're told otherwise:

```ts
await into(tasks).values(values).insert(db, { returning: false });
// → undefined

await into(tasks).values(values).insert(db, { returning: { id: tasks.id, kind: tasks.payload.kind } });
// → { id: string, kind: string }[]

await into(tasks).values(values).insert(db, { returning: tasks.pick({ id: true }) });
// → { id: string }[]
```

All values are validated, coerced and filled in before the statement runs, so
nothing is inserted when any of them is invalid: zod's `ZodError` is thrown
instead. An insert with no values runs no SQL.

`create()` inserts a single row, and returns it:

```ts
const user = await users.create(db, { name: 'Jane Foster', email: 'jane@example.com' });
// → User
```

### On conflict

Inserting a row that conflicts with another, over a primary key or a unique
column or index, throws, unless it's told what to do instead:

```ts
await into(users).values(jane).insert(db, {
  conflict: { on: ['email'], do: 'nothing' },
});

await into(users).values(jane).insert(db, {
  conflict: {
    on: ['email'],
    do: {
      set: { role: 'admin' },
      inc: { logins: 1 },
      replace: ['name'],
    },
  },
});
```

`on` are the keys of the columns that conflict. `do` is either `'throw'`, which
is the default, `'nothing'`, which leaves the row that's there alone, or how to
update it: it takes the same `set`, `inc` and `push` as [updates](#update), and
`replace`, the columns to take the value of the row that was to be inserted.
Rows that were left alone aren't returned. When the columns only have a
partial unique index, its `where` is added for the database to tell which one
it is.

`create()` takes a `conflict` too, as long as it updates the row: there must be
a row to return.

```ts
const user = await users.create(db, jane, {
  conflict: { on: ['email'], do: { replace: ['name'] } },
});
```


## Select

```ts
import { from } from '@reasonable-stack/orm';
import { now } from '@reasonable-stack/types';

const due = from(tasks)
  .where(tasks.status, '=', 'scheduled')
  .where(tasks.scheduledTo, '<=', now());

await due.all(db);    // → Task[]
await due.one(db);    // → Task | null
await due.count(db);  // → number
await due.exists(db); // → boolean
```

Queries are immutable: each method returns a new query, which leaves the one
it's called on as it was. Nothing runs until they're given a database.

### Where

`where()` takes a column, an operator and a value, or an expression. A query's
`where()`s must all be true:

| operator                                   | takes                                              |
| :----------------------------------------- | :------------------------------------------------- |
| `=`, `!=`, `<`, `<=`, `>`, `>=`            | a value of the column's, or another column         |
| `IS DISTINCT FROM`, `IS NOT DISTINCT FROM` | a value of the column's, `null`, or another column |
| `IS`, `IS NOT`                             | `null`, `true` or `false`                          |
| `IN`, `NOT IN`                             | a list of values                                   |
| `BETWEEN`, `NOT BETWEEN`                   | a `[low, high]` pair                               |
| `LIKE`, `NOT LIKE`, `ILIKE`, `NOT ILIKE`   | a pattern, for text                                |

```ts
import { e } from '@reasonable-stack/orm';

from(tasks).where(tasks.payload.kind, 'IN', ['Prune', 'Purge']);
from(tasks).where(tasks.attempts, '<', tasks.maxAttempts);
from(tasks).where(tasks.parentId, 'IS', null);

from(tasks).where(e.or([
  e(tasks.status, '=', 'failed'),
  e.and([
    e(tasks.status, '=', 'running'),
    e(tasks.attempts, '>=', tasks.maxAttempts),
  ]),
]));
```

`e()` takes the same as `where()`, and makes an expression of it: `e.and()`
is true when all of its expressions are, and `e.or()` when any is. An empty
`e.and()` is always true, and an empty `e.or()` never is. Likewise, nothing is
`IN` an empty list.

Values are checked against their column, like `'nope'` for `tasks.status`, and
so are operators: `IS null` is only for columns that are nullable, and `LIKE`
for those that hold text. `ILIKE` ignores case, which on SQLite it only does
for ASCII letters.

### Picking columns

Queries read whole rows, unless they're told what to read instead:

```ts
from(tasks).select({ id: tasks.id, kind: tasks.payload.kind });
// → { id: string, kind: string }[]

from(tasks).select({ id: tasks.id, retries: { done: tasks.attempts, max: tasks.maxAttempts } });
// → { id: string, retries: { done: number, max: number } }[]

from(tasks).select(tasks.pick({ id: true, status: true }));
// → Pick<Task, 'id' | 'status'>[]

from(tasks).select(tasks.omit({ events: true }));
// → Omit<Task, 'events'>[]

from(tasks).select(tasks.id);
// → string[]
```

A projection is an object whose values are columns, expressions, tables, or
more projections. A single column is read as its values.

### Order, limit and offset

```ts
from(tasks).orderBy(tasks.scheduledTo);
from(tasks).orderBy([tasks.status, e.desc(tasks.scheduledTo)]);
from(tasks).select({ kind: tasks.payload.kind }).orderBy(e.asc('kind'));

from(tasks).orderBy(tasks.id).limit(20).offset(40);
```

The order is ascending, unless it's `e.desc()`. `e.asc()` and `e.desc()` also
take the keys of what's selected. `limit()` and `offset()` take non-negative
integers, and `count()` and `exists()` keep to them.


## Joins

A table that's part of a query twice needs an alias, for the other one:

```ts
const parent = tasks.as('parent');
const child = tasks.as('child');

const rows = await from(child)
  .leftJoin(parent, e(parent.id, '=', child.parentId))
  .select({ ...child, parent })
  .all(db);
// → (Task & { parent: Task | null })[]
```

`innerJoin()` only reads rows that have a match in the other table, `leftJoin()`
all rows of the tables so far, and `rightJoin()` all rows of the joined one.
The types say what a join may leave out: columns of such a table may be
`null`, and so may such a table, when it's selected as a whole. Columns are
only part of a query once their table is.

```ts
const rows = await from(parent)
  .leftJoin(child, e(child.parentId, '=', parent.id))
  .select({ id: parent.id, childId: child.id, childKind: child.payload.kind })
  .all(db);
// → ({ id: string, childId: string, childKind: string }
//   | { id: string, childId: null, childKind: null })[]
```


## Aggregates

```ts
const rows = await from(tasks)
  .groupBy(tasks.status)
  .select({
    status:   tasks.status,
    count:    e.count(tasks.id),
    attempts: e.sum(tasks.attempts),
    oldest:   e.min(tasks.createdAt),
  })
  .having('count', '>', 1)
  .orderBy(e.desc('count'))
  .all(db);
// → { status: Task['status'], count: number, attempts: number, oldest: DateTime }[]
```

| aggregate                        | reads                                        | of no rows |
| :------------------------------- | :------------------------------------------- | :--------- |
| `e.count(column)`                | `number`                                     | `0`        |
| `e.sum(column)`                  | the column's `number`, `bigint` or `Decimal` | `0`        |
| `e.avg(column)`                  | `number`, or `Decimal` for decimals          | `null`     |
| `e.min(column)`, `e.max(column)` | the column's value                           | `null`     |
| `e.collect(table)`               | a list of rows                               | `[]`       |

`groupBy()` takes a column, or a list of them, and `having()` takes the same as
`where()`, or the keys of what's selected. Selecting columns next to
aggregates takes a `groupBy()`.

Each aggregate takes a `filter()`, with the same arguments as `where()`, to
only aggregate the rows for which it's true. `e.collect()` reads a table's
rows, or a projection's, as a list, and leaves out those that a join did:

```ts
const families = await from(parent)
  .leftJoin(child, e(child.parentId, '=', parent.id))
  .where(parent.parentId, 'IS', null)
  .groupBy(parent.id)
  .select({
    ...parent,
    children: e.collect(child),
    failed:   e.count(child.id).filter(child.status, '=', 'failed'),
  })
  .all(db);
// → (Task & { children: Task[], failed: number })[]
```


## Update

```ts
const rows = await from(tasks)
  .where(tasks.status, '=', 'scheduled')
  .where(tasks.scheduledTo, '<=', now())
  .update(db, {
    set:  { status: 'running' },
    inc:  { attempts: 1 },
    push: { events: { kind: 'Started' } },
  });
// → Task[]
```

`set` takes new values, `inc` how much to add to numeric columns, and `push`
documents to add to the end of an `.embedsMany()` column's list. Each column
can only change once, and primary keys can't change at all. Columns generated
`on: 'update'` get a new value, unless they're given one. Updates return the
rows they updated, and take `returning` like [inserts](#insert) do.

Updates and deletes only take `where()`: they refuse queries that join,
select, group, order or limit, as databases disagree on what those do. A query
without a `where()` updates every row.


## Delete

```ts
await from(tasks).where(tasks.status, '=', 'failed').delete(db);
// → undefined

await from(tasks).where(tasks.status, '=', 'failed').delete(db, { returning: true });
// → Task[]
```

Deletes return nothing, unless they're told to return rows, or a projection.


## Transactions

```ts
const user = await db.transaction(async (tx) => {
  const user = await users.create(tx, jane);
  await into(tasks).values({ payload: { kind: 'Welcome', params: { userId: user.id } } }).insert(tx);

  return user;
});
```

A transaction is committed when its function resolves, and rolled back when it
throws, which `transaction()` throws again. Everything that's part of it takes
`tx`, rather than `db`. Transactions inside of others are savepoints: when one
throws, only what it did is undone, as long as the error is caught.

SQLite has a single connection, so its transactions take turns, even between
databases that harness the same connection.


## Migrations

Migrations are written for you, out of what changed in the schema since the
last ones, as plain SQL files. Once `defineDatabase()` is given a directory to
keep them in:

```ts
const { snapshot, migrate } = defineDatabase({
  dialect,
  client,
  schema: { users, tasks },
  migrations: { dir: new URL('../db/', import.meta.url) },
});

await snapshot(); // e.g. in a script, whenever the schema changes
await migrate(db); // e.g. as the app starts
```

`snapshot()` writes a migration for each table that changed, and returns their
URLs:

```
db/
├── migrations/
│   ├── 20261209134500_create_users.sql
│   ├── 20261209134501_create_tasks.sql
│   └── 20261214090000_alter_tasks.sql
└── schema.json
```

`schema.json` is the schema as of the last migration, which is what the next
ones are made out of: commit it, along with the migrations. Migrations can be
edited, and more can be written by hand, such as to move data around. Their
names set the order they run in.

`migrate()` runs those that haven't run yet, in the order of their names, each
in a transaction of its own, and keeps track of them in the `schema_migrations`
table (`migrations: { table }` names it otherwise). It runs them once, even
when many processes run it at the same time. When one fails, it's rolled back,
and the ones after it don't run.

Changes that would lose data are refused:

- A table or column can't be lost while another one is gained, since it might
  be a rename. Add the new one first, move the data over in a migration of your
  own, and drop the old one once nothing uses it.
- A required column can't be added to a table that's there, unless it has a
  default that's a value, as opposed to a function, which the rows that are
  there get. Otherwise, make it nullable until they're filled in. The same
  default fills in the nulls of a column that stops being nullable.
- Changing a column's type fails, rather than changes values that don't fit.

SQLite can't alter columns, so its tables are rebuilt and copied over instead.


## Raw SQL

```ts
const rows = await db.exec('SELECT id FROM tasks WHERE status = $1', ['failed']);

await db.script(`
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE EXTENSION IF NOT EXISTS unaccent;
`);
```

`exec()` runs a statement, with parameters numbered as `$1` on PostgreSQL and
`?1` on SQLite, and returns its rows as the driver reads them. `script()` runs
any number of statements, without parameters.


## License

[MIT](LICENSE)
