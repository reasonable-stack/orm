import { type ColumnState, type IndexState, type Schema, type TableState, AUTOINCREMENT, createTable, extensionsOf, indexExtensionsOf, keysOf, primaryKey, renderColumn, stateOf, unsigned } from './ddl.js';
import type { Client } from './database.js';
import { type Table, DEFS } from './expression.js';
import { encode, literal, quote } from './sql.js';
import type { ColumnDef } from './column.js';
import { isDeepStrictEqual } from 'node:util';
import { u } from './utils.js';

// a table, along with the SQL of values for rows that already exist, and what
// makes their types available, by the name of their column
type Target = TableState & { backfills: Record<string, string | undefined>, extensions: Record<string, string[]> };

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// TARGETS                                                                    //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

// the SQL of a value, unless there's no such thing for its type
const literalOf = (value: unknown): string | undefined => {
  switch (typeof value) {
    case 'bigint':
    case 'number':  return String(value);
    case 'boolean': return value ? 'TRUE' : 'FALSE';
    case 'string':  return literal(value);
    default:        return undefined;
  }
};

// a default that's a function is meant for a single row, as opposed to all
const backfillOf = (client: Client, col: ColumnDef): string | undefined =>
  col.constant ? literalOf(encode(client, col, col.default!())) : undefined;

const targetOf = (client: Client, table: Table): Target => ({
  ...stateOf(table),
  backfills: Object.fromEntries(Object.values(table[DEFS]).map(col => [col.name, backfillOf(client, col)])),
  extensions: Object.fromEntries(Object.values(table[DEFS]).map(col => [col.name, extensionsOf([col])])),
});

// what makes the types of the columns available, for those that come to be
const extensionsFor = (table: Target, cols: ColumnState[]): string[] =>
  [...new Set(cols.flatMap(col => table.extensions[col.name] ?? []))];

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// COMPARISON                                                                 //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

type Named = { name: string };

type Comparison<B extends Named, A extends B> = {
  kept: { before: B, after: A }[],
  dropped: B[],
  added: A[],
};

const named = <T extends Named>(items: T[], name: string | undefined): T | undefined => items.find(item => item.name === name);

const compare = <B extends Named, A extends B>(before: B[], after: A[]): Comparison<B, A> => ({
  kept: after.flatMap(item => {
    const origin = named(before, item.name);

    return origin ? [{ before: origin, after: item }] : [];
  }),
  dropped: before.filter(item => !named(after, item.name)),
  added: after.filter(item => !named(before, item.name)),
});

const names = (items: Named[]): string => items.map(item => `"${item.name}"`).join(', ');

// what's lost could be what's gained, under another name. It takes a migration
// that expands, and then another that contracts, for code that still uses what's
// lost to work in between, and for the data to be moved over
const assertOneWay = (what: string, { dropped, added }: Comparison<Named, Named>): void => {
  if (dropped.length === 0 || added.length === 0) return;

  u.raise(`${what} gains ${names(added)} and loses ${names(dropped)}. Generate a migration that only adds first, and once nothing uses what's lost, another that drops it`);
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// TABLES                                                                     //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const alter = (table: string, sql: string): string => `ALTER TABLE ${quote(table)} ${sql}`;

// the names postgres gives to constraints
const checkOf = (table: string, column: string): string => `${table}_${column}_check`;
const keyOf   = (table: string): string => `${table}_pkey`;

type ColumnComparison = Comparison<ColumnState, ColumnState>;

// in order, since a key's order is what its index is sorted by
const keysChange = (before: TableState, after: TableState): boolean =>
  !isDeepStrictEqual(keysOf(before.columns), keysOf(after.columns));

const assertFilled = (table: Target, added: ColumnState[]): void => {
  const empty = added.find(col => !col.nullable && !col.autoincrement && !col.generated && col.default === undefined && table.backfills[col.name] === undefined);
  if (empty?.encrypted) u.raise(`"${table.name}.${empty.name}" is required, yet there's no value for the rows that already exist. Make it nullable until they're filled in`);
  if (empty) u.raise(`"${table.name}.${empty.name}" is required, yet there's no value for the rows that already exist. Give it a default that's not a function, or make it nullable until they're filled in`);
};

// it takes the app's key to turn one into the other
const assertSameEncryption = (table: Target, { kept }: ColumnComparison): void => {
  const changed = kept.find(({ before, after }) => !!before.encrypted !== !!after.encrypted)?.after;
  if (changed) u.raise(`"${table.name}.${changed.name}" can't ${changed.encrypted ? 'become' : 'stop being'} encrypted, since migrations have no key. Add another column that's nullable, fill it in through the ORM, and once nothing uses this one, drop it`);
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// ALTERING                                                                   //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const alterColumn = (table: Target, before: ColumnState, after: ColumnState): string[] => {
  const column = quote(after.name);
  const check = quote(checkOf(table.name, after.name));
  const backfill = table.backfills[after.name];

  const becomes = (key: 'autoincrement' | 'nullable' | 'unsigned'): boolean => !before[key] && !!after[key];
  const ceases  = (key: 'autoincrement' | 'nullable' | 'unsigned'): boolean => !!before[key] && !after[key];

  return [
    ceases('autoincrement') && alter(table.name, `ALTER COLUMN ${column} DROP IDENTITY`),
    ceases('unsigned')      && alter(table.name, `DROP CONSTRAINT ${check}`),
    // without a cast, values that don't fit fail rather than change
    before.type !== after.type && alter(table.name, `ALTER COLUMN ${column} TYPE ${after.type}`),
    becomes('nullable')     && alter(table.name, `ALTER COLUMN ${column} DROP NOT NULL`),
    ceases('nullable')      && backfill !== undefined && `UPDATE ${quote(table.name)} SET ${column} = ${backfill} WHERE ${column} IS NULL`,
    ceases('nullable')      && alter(table.name, `ALTER COLUMN ${column} SET NOT NULL`),
    becomes('unsigned')     && alter(table.name, `ADD CONSTRAINT ${check} ${unsigned(after.name)}`),
    becomes('autoincrement') && alter(table.name, `ALTER COLUMN ${column} ADD ${AUTOINCREMENT}`),
    // counts up from the rows that already exist
    becomes('autoincrement') && `SELECT setval(pg_get_serial_sequence(${literal(quote(table.name))}, ${literal(after.name)}), COALESCE(MAX(${column}), 0) + 1, false) FROM ${quote(table.name)}`,
  ].filter(statement => statement !== false);
};

const addColumn = (table: Target, col: ColumnState): string[] => {
  const backfill = table.backfills[col.name];
  if (col.nullable || col.autoincrement || col.generated || col.default !== undefined) return [alter(table.name, `ADD COLUMN ${renderColumn(col)}`)];

  return [
    alter(table.name, `ADD COLUMN ${renderColumn(col, { value: backfill })}`),
    // only there for the rows that already exist
    alter(table.name, `ALTER COLUMN ${quote(col.name)} DROP DEFAULT`),
  ];
};

const alterTable = (before: TableState, after: Target, { kept, dropped, added }: ColumnComparison): string[] => {
  const rekeyed = keysChange(before, after);
  const keys = keysOf(after.columns);

  return [
    ...rekeyed && keysOf(before.columns).length > 0 ? [alter(after.name, `DROP CONSTRAINT ${quote(keyOf(after.name))}`)] : [],
    ...dropped.map(col => alter(after.name, `DROP COLUMN ${quote(col.name)}`)),
    ...added.flatMap(col => addColumn(after, col)),
    ...kept.flatMap(pair => alterColumn(after, pair.before, pair.after)),
    ...rekeyed && keys.length > 0 ? [alter(after.name, `ADD ${primaryKey(keys)}`)] : [],
  ];
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// SCHEMAS                                                                    //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

// a generated column is generated anew by what it's generated by now, along
// with its indexes, which go away with it
const regenerate = ({ kept, dropped, added }: ColumnComparison): ColumnComparison & { regenerated: string[] } => {
  const changed = kept.filter(pair => pair.before.generated !== pair.after.generated);

  return {
    kept: kept.filter(pair => !changed.includes(pair)),
    dropped: [...dropped, ...changed.map(pair => pair.before)],
    added: [...added, ...changed.map(pair => pair.after)],
    regenerated: changed.map(pair => pair.after.name),
  };
};

const changeTable = (before: TableState, after: Target): string[] => {
  const compared = compare(before.columns, after.columns);
  // what the database fills in is none of the schema's, so nothing's renamed to it
  assertOneWay(`"${after.name}"`, { ...compared, added: compared.added.filter(col => col.default === undefined) });

  assertSameEncryption(after, compared);

  const columns = regenerate(compared);
  const { kept, added, regenerated } = columns;
  assertFilled(after, added);

  const isOfRegenerated = (index: IndexState): boolean => regenerated.some(name => index.sql.includes(quote(name)));
  const changed = (index: IndexState, others: IndexState[]): boolean => named(others, index.name)?.sql !== index.sql || isOfRegenerated(index);

  const gone = before.indexes.filter(index => changed(index, after.indexes));
  const made = after.indexes.filter(index => changed(index, before.indexes));

  // columns that come to be of their type
  const typed = [...added, ...kept.filter(pair => pair.before.type !== pair.after.type).map(pair => pair.after)];

  return [
    ...extensionsFor(after, typed),
    ...indexExtensionsOf(made),
    ...gone.map(index => `DROP INDEX ${quote(index.name)}`),
    ...alterTable(before, after, columns),
    ...made.map(index => index.sql),
  ];
};

// what happens to a table, and the statements it takes
type Change = { name: string, statements: string[] };

/** The changes that turn a schema into another, one per table. */
export const diff = (client: Client, before: TableState[], schema: Schema): Change[] => {
  const after = Object.values(schema).map(table => targetOf(client, table));
  const tables = compare<TableState, Target>(before, after);
  assertOneWay('The schema', tables);

  const changes = [
    ...tables.dropped.map(({ name }) => ({ name: `drop_${name}`, statements: [`DROP TABLE ${quote(name)}`] })),
    ...tables.kept.map(pair => ({ name: `alter_${pair.after.name}`, statements: changeTable(pair.before, pair.after) })),
    ...tables.added.map(table => ({ name: `create_${table.name}`, statements: [...extensionsFor(table, table.columns), ...indexExtensionsOf(table.indexes), createTable(table), ...table.indexes.map(index => index.sql)] })),
  ];

  return changes.filter(({ statements }) => statements.length > 0);
};
