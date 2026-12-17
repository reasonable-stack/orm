import { type Schema, type TableState, createTable, stateOf, statesOf } from './ddl.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import type { Client, IDatabase } from './database.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { now } from '@reasonable-stack/types';
import { VERSION, t } from './column.js';
import type { Table } from './expression.js';
import { basename, join } from 'node:path';
import { literal } from './sql.js';
import { into } from './insert.js';
import { table } from './table.js';
import { from } from './query.js';
import { diff } from './diff.js';
import { u } from './utils.js';

export type Migrations = {
  dir: URL,       // where `schema.json` and `migrations/` are kept
  table?: string, // where migrations that were applied are kept track of
};

// the schema, as of the last migration. Those from when there were other
// databases than postgres tell which they're for
type Snapshot = { dialect?: string, tables: TableState[] };

type Context = { client: Client, schema: Schema, migrations: Migrations | undefined };

const SNAPSHOT = 'schema.json';
const MIGRATIONS = 'migrations';

const assertMigrations = (migrations: Migrations | undefined): Migrations => migrations ?? u.raise('This database has no `migrations`, see `defineDatabase`');

const pathsIn = (dir: URL) => ({
  snapshotFile: join(fileURLToPath(dir), SNAPSHOT),
  migrationsDir: join(fileURLToPath(dir), MIGRATIONS),
});

// names start with when they're from, so that's also their order
const migrationsIn = (dir: string): string[] => readdirSync(dir)
  .filter(file => file.endsWith('.sql'))
  .map(file => basename(file, '.sql'))
  .toSorted();

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// GENERATING                                                                 //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const slug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]{1,}/g, '_').replace(/_$/, '');

// e.g. 20240229134530, or whatever it takes to come after the last migration
const timestampAfter = (last: string | undefined): number => {
  const current = Number(now().toString().replace(/\D/g, '').slice(0, 14));
  const previous = Number(/^\d{14}/.exec(last ?? '')?.[0] ?? 0);

  return Math.max(current, previous + 1);
};

const readSnapshot = ({ snapshotFile, migrationsDir }: ReturnType<typeof pathsIn>): TableState[] => {
  if (!existsSync(snapshotFile)) {
    return existsSync(migrationsDir) && migrationsIn(migrationsDir).length > 0 ? u.raise(`There are migrations, but no ${SNAPSHOT} to tell what changed since`) : [];
  }

  const snapshot: Snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8'));

  return [undefined, 'postgres'].includes(snapshot.dialect) ? snapshot.tables : u.raise(`The migrations are for ${snapshot.dialect}, as opposed to postgres`);
};

/** Writes migrations for whatever changed in the schema since the last ones, one per table. */
export const snapshot = async ({ client, schema, migrations }: Context): Promise<URL[]> => {
  const paths = pathsIn(assertMigrations(migrations).dir);
  const { snapshotFile, migrationsDir } = paths;

  const current: Snapshot = { tables: statesOf(schema) };
  const changes = diff(client, readSnapshot(paths), schema);
  if (changes.length === 0) return [];

  mkdirSync(migrationsDir, { recursive: true });

  const timestamp = timestampAfter(migrationsIn(migrationsDir).at(-1));

  const urls = changes.map(({ name, statements }, i) => {
    const file = join(migrationsDir, `${timestamp + i}_${slug(name)}.sql`);
    writeFileSync(file, `${statements.join(';\n\n')};\n`, { flag: 'wx' });

    return pathToFileURL(file);
  });

  writeFileSync(snapshotFile, `${JSON.stringify(current, null, 2)}\n`);

  return urls;
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// RUNNING                                                                    //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const trackerOf = (name: string) => table(name, {
  id:        t('id').string().primaryKey(),
  appliedAt: t('applied_at').timestamp().generated({ on: 'insert' }),
});

// its rows are never updated, so there's no need for their versions
const createTracker = (tracker: Table): string => {
  const { columns, ...state } = stateOf(tracker);

  return createTable({ ...state, columns: columns.filter(col => col.name !== VERSION.name) }, { ifNotExists: true });
};

const run = async (tx: IDatabase, dir: string, id: string): Promise<void> => {
  try {
    await tx.script(readFileSync(join(dir, `${id}.sql`), 'utf8'));
  } catch (error) {
    throw new Error(`Migration "${id}" failed: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
};

/** Runs the migrations that are yet to be, each in a transaction of its own. */
export const migrate = async ({ migrations }: Context, db: IDatabase): Promise<void> => {
  const { dir, table: name = 'schema_migrations' } = assertMigrations(migrations);
  const { migrationsDir } = pathsIn(dir);
  const ids = migrationsIn(migrationsDir);
  const tracker = trackerOf(name);

  // whether there was any to run. What's pending is only certain behind the
  // lock, which lasts for as long as the transaction
  const runNext = (): Promise<boolean> => db.transaction(async (tx) => {
    await tx.exec(`SELECT pg_advisory_xact_lock(hashtext(${literal(name)}))`, []);
    await tx.exec(createTracker(tracker), []);

    const applied = await from(tracker).select(tracker.id).all(tx);
    const next = ids.find(id => !applied.includes(id));
    if (next === undefined) return false;

    await run(tx, migrationsDir, next);
    await into(tracker).values({ id: next }).insert(tx, { returning: false });

    return true;
  });

  while (await runNext());
};
