import { type ColumnState, type Schema, type TableState, createTable, extensionsOf, keysOf, primaryKey, renderColumn, stateOf, unsigned } from './ddl.js';
import type { Client, Dialect } from './database.js';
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

const targetOf = (dialect: Dialect, client: Client, table: Table): Target => ({
  ...stateOf(dialect, table),
  backfills: Object.fromEntries(Object.values(table[DEFS]).map(col => [col.name, backfillOf(client, col)])),
  extensions: Object.fromEntries(Object.values(table[DEFS]).map(col => [col.name, extensionsOf(dialect, [col])])),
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

const same = (a: ColumnState, b: ColumnState): boolean => a.type === b.type
  && a.nullable      === b.nullable
  && a.unsigned      === b.unsigned
  && a.autoincrement === b.autoincrement;

// in order, since a key's order is what its index is sorted by
const keysChange = (before: TableState, after: TableState): boolean =>
  !isDeepStrictEqual(keysOf(before.columns), keysOf(after.columns));

const assertFilled = (table: Target, added: ColumnState[]): void => {
  const empty = added.find(col => !col.nullable && !col.autoincrement && table.backfills[col.name] === undefined);
  if (empty) u.raise(`"${table.name}.${empty.name}" is required, yet there's no value for the rows that already exist. Give it a default that's not a function, or make it nullable until they're filled in`);
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// ALTERING                                                                   //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const alterColumn = (dialect: Dialect, table: Target, before: ColumnState, after: ColumnState): string[] => {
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
    becomes('autoincrement') && alter(table.name, `ALTER COLUMN ${column} ADD ${dialect.autoincrement}`),
    // counts up from the rows that already exist
    becomes('autoincrement') && `SELECT setval(pg_get_serial_sequence(${literal(quote(table.name))}, ${literal(after.name)}), COALESCE(MAX(${column}), 0) + 1, false) FROM ${quote(table.name)}`,
  ].filter(statement => statement !== false);
};

const addColumn = (dialect: Dialect, table: Target, col: ColumnState): string[] => {
  const backfill = table.backfills[col.name];
  if (col.nullable || col.autoincrement) return [alter(table.name, `ADD COLUMN ${renderColumn(dialect, col)}`)];

  return [
    alter(table.name, `ADD COLUMN ${renderColumn(dialect, col, { value: backfill })}`),
    // only there for the rows that already exist
    alter(table.name, `ALTER COLUMN ${quote(col.name)} DROP DEFAULT`),
  ];
};

const alterTable = (dialect: Dialect, before: TableState, after: Target, { kept, dropped, added }: ColumnComparison): string[] => {
  const rekeyed = keysChange(before, after);
  const keys = keysOf(after.columns);

  return [
    ...rekeyed && keysOf(before.columns).length > 0 ? [alter(after.name, `DROP CONSTRAINT ${quote(keyOf(after.name))}`)] : [],
    ...dropped.map(col => alter(after.name, `DROP COLUMN ${quote(col.name)}`)),
    ...added.flatMap(col => addColumn(dialect, after, col)),
    ...kept.flatMap(pair => alterColumn(dialect, after, pair.before, pair.after)),
    ...rekeyed && keys.length > 0 ? [alter(after.name, `ADD ${primaryKey(keys)}`)] : [],
  ];
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// REBUILDING                                                                 //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

// for databases that can't alter columns
const rebuildTable = (dialect: Dialect, after: Target, { kept, added }: ColumnComparison): string[] => {
  const temporary = `${after.name}_rebuilt`;

  const copied = [
    ...kept.map(pair => {
      const column = quote(pair.after.name);
      const backfill = after.backfills[pair.after.name];

      return [column, pair.before.nullable && !pair.after.nullable && backfill !== undefined ? `COALESCE(${column}, ${backfill})` : column];
    }),
    // what's left out is null, or counted up
    ...added.filter(col => !col.nullable && !col.autoincrement).map(col => [quote(col.name), after.backfills[col.name]!]),
  ];

  return [
    createTable(dialect, { ...after, name: temporary }),
    `INSERT INTO ${quote(temporary)} (${copied.map(([column]) => column).join(', ')}) SELECT ${copied.map(([, value]) => value).join(', ')} FROM ${quote(after.name)}`,
    `DROP TABLE ${quote(after.name)}`,
    alter(temporary, `RENAME TO ${quote(after.name)}`),
  ];
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// SCHEMAS                                                                    //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const changeTable = (dialect: Dialect, before: TableState, after: Target): string[] => {
  const columns = compare(before.columns, after.columns);
  const { kept, added } = columns;

  assertOneWay(`"${after.name}"`, columns);
  assertFilled(after, added);

  const rebuilt = !dialect.alterable && (
    keysChange(before, after)
    || kept.some(pair => !same(pair.before, pair.after))
    || added.some(col => !col.nullable)
  );

  const gone = before.indexes.filter(index => named(after.indexes, index.name)?.sql !== index.sql);
  const made = after.indexes.filter(index => rebuilt || named(before.indexes, index.name)?.sql !== index.sql);

  // columns that come to be of their type
  const typed = rebuilt ? after.columns : [...added, ...kept.filter(pair => pair.before.type !== pair.after.type).map(pair => pair.after)];

  return [
    ...extensionsFor(after, typed),
    ...gone.map(index => `DROP INDEX ${quote(index.name)}`),
    ...rebuilt ? rebuildTable(dialect, after, columns) : alterTable(dialect, before, after, columns),
    ...made.map(index => index.sql),
  ];
};

// what happens to a table, and the statements it takes
type Change = { name: string, statements: string[] };

/** The changes that turn a schema into another, one per table. */
export const diff = (dialect: Dialect, client: Client, before: TableState[], schema: Schema): Change[] => {
  const after = Object.values(schema).map(table => targetOf(dialect, client, table));
  const tables = compare<TableState, Target>(before, after);
  assertOneWay('The schema', tables);

  const changes = [
    ...tables.dropped.map(({ name }) => ({ name: `drop_${name}`, statements: [`DROP TABLE ${quote(name)}`] })),
    ...tables.kept.map(pair => ({ name: `alter_${pair.after.name}`, statements: changeTable(dialect, pair.before, pair.after) })),
    ...tables.added.map(table => ({ name: `create_${table.name}`, statements: [...extensionsFor(table, table.columns), createTable(dialect, table), ...table.indexes.map(index => index.sql)] })),
  ];

  return changes.filter(({ statements }) => statements.length > 0);
};
