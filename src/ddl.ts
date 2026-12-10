import { type Index, type Table, DEFS, NAME, OPTIONS } from './expression.js';
import type { ColumnDef } from './column.js';
import type { Dialect } from './database.js';
import { fill, quote } from './sql.js';
import { u } from './utils.js';

export type Schema = { [key: string]: Table };

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// STATE                                                                      //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

// what there's to a table in the database, as plain data: it's what schemas are
// compared by, and what migrations keep of them
export type TableState  = { name: string, columns: ColumnState[], indexes: IndexState[] };
export type IndexState  = { name: string, sql: string };
export type ColumnState = {
  name: string,
  type: string,
  nullable?: true,
  primaryKey?: true,
  autoincrement?: true,
  unsigned?: true,
};

// types go without their parentheses when there's nothing to put in them, e.g.
// `VARCHAR({length})` is `VARCHAR` for a type that has no length
const typeOf = ({ types }: Dialect, { primitive, options }: ColumnDef): string => {
  const template = types[primitive];
  const given = Object.entries(options).filter(([, value]) => value !== undefined);
  const rendered = fill(template, Object.fromEntries(given.map(([key, value]) => [key, String(value)])));

  return rendered.includes('{') ? template.replace(/\(.{1,}\)/, '') : rendered;
};

const columnState = (dialect: Dialect, col: ColumnDef): ColumnState => ({
  name: col.name,
  type: typeOf(dialect, col),
  ...col.nullable         && { nullable: true },
  ...col.primaryKey       && { primaryKey: true },
  ...col.autoincrement    && { autoincrement: true },
  ...col.options.unsigned && { unsigned: true },
});

const present = (parts: (string | false | undefined)[]): string => parts.filter(Boolean).join(' ');

const indexState = (dialect: Dialect, table: Table, index: Index): IndexState => {
  const names = Object.values(table[DEFS]).map(col => col.name);
  const words = index.columns.join(' ').replace(/\W{1,}/g, '_').replace(/^_{1,}|_{1,}$/g, '');
  const name = index.name ?? `${table[NAME]}_${words}_idx`;
  const columns = index.columns.map(column => names.includes(column) ? quote(column) : column);

  const sql = present([
    index.unique ? 'CREATE UNIQUE INDEX' : 'CREATE INDEX',
    quote(name),
    `ON ${quote(table[NAME])}`,
    dialect.indexMethods && index.using && `USING ${index.using}`,
    `(${columns.join(', ')})`,
    index.where && `WHERE ${index.where}`,
  ]);

  return { name, sql };
};

// unique columns have an index rather than a constraint, which sqlite can't add
// to, nor drop from, a table that exists
const indexesOf = (table: Table): Index[] => [
  ...Object.values(table[DEFS]).filter(col => col.unique).map(col => ({ columns: [col.name], unique: true })),
  ...table[OPTIONS].indexes ?? [],
];

export const stateOf = (dialect: Dialect, table: Table): TableState => ({
  name: table[NAME],
  columns: Object.values(table[DEFS]).map(col => columnState(dialect, col)),
  indexes: indexesOf(table)
    // an index can't be made up for with one of another method
    .filter(({ using = 'btree' }) => dialect.indexMethods || using === 'btree')
    .map(index => indexState(dialect, table, index)),
});

// unlike columns, indexes are named database-wide
const assertDistinct = <T extends TableState>(tables: T[]): T[] => {
  const names = tables.flatMap(table => table.indexes.map(index => index.name));
  const twice = names.find((name, i) => names.indexOf(name) !== i);

  return twice === undefined ? tables : u.raise(`There are two indexes named "${twice}", give one of them another \`name\``);
};

export const statesOf = (dialect: Dialect, schema: Schema): TableState[] =>
  assertDistinct(Object.values(schema).map(table => stateOf(dialect, table)));

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// STATEMENTS                                                                 //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

export const keysOf = (columns: ColumnState[]): string[] => columns.filter(col => col.primaryKey).map(col => col.name);

export const primaryKey = (keys: string[]): string => `PRIMARY KEY (${keys.map(quote).join(', ')})`;

// neither database has unsigned types
export const unsigned = (column: string): string => `CHECK (${quote(column)} >= 0)`;

export const renderColumn = (dialect: Dialect, col: ColumnState, { key = false, value }: { key?: boolean, value?: string } = { }): string => present([
  quote(col.name),
  col.type,
  !col.nullable && 'NOT NULL',
  key && 'PRIMARY KEY',
  col.autoincrement && dialect.autoincrement,
  value !== undefined && `DEFAULT ${value}`,
  col.unsigned && unsigned(col.name),
]);

export const createTable = (dialect: Dialect, { name, columns }: TableState, { ifNotExists = false } = { }): string => {
  const keys = keysOf(columns);

  const lines = [
    ...columns.map(col => renderColumn(dialect, col, { key: keys.length === 1 && col.primaryKey })),
    ...keys.length > 1 ? [primaryKey(keys)] : [],
  ];

  return present([
    `CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${quote(name)} (\n  ${lines.join(',\n  ')}\n)`,
    dialect.tableOptions,
  ]);
};

// what makes the types of columns available, once each
export const extensionsOf = (dialect: Dialect, cols: ColumnDef[]): string[] =>
  [...new Set(cols.flatMap(col => dialect.extensions?.[col.primitive] ?? []))];

/** The statements that create a schema's tables and their indexes. */
export const genSchemaDDL = (dialect: Dialect, schema: Schema): string[] => [
  ...extensionsOf(dialect, Object.values(schema).flatMap(table => Object.values(table[DEFS]))),
  ...statesOf(dialect, schema).flatMap(table => [
    createTable(dialect, table),
    ...table.indexes.map(index => index.sql),
  ]),
];
