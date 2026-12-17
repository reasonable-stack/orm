import { type ColumnDefs, type Columns, type InferInsert, type InferUpdate, insertSchemaOf, writable } from './column.js';
import { type AliasOf, type ColumnsIn, type RowOf, type Table, DEFS, NAME, OPTIONS } from './expression.js';
import { type Changes, type UntypedChanges, renderChanges } from './changes.js';
import { type Returning, Sql, execReturning, quote } from './sql.js';
import type { IDatabase, Row } from './database.js';
import type { Projection, Read } from './query.js';
import { u } from './utils.js';

export type Upsert<C extends Columns> = Changes<C> & { replace?: (keyof InferUpdate<C> & string)[] };

type EncryptedKeys<C extends Columns> = { [K in keyof C]: C[K] extends { primitive: 'ENCRYPTED' } ? K : never }[keyof C];

export type Conflict<C extends Columns, Do = 'nothing' | 'throw'> = {
  on: (Exclude<keyof InferInsert<C>, EncryptedKeys<C>> & string)[],
  do: Do | Upsert<C>,
};

type UntypedConflict = { on: string[], do: 'nothing' | 'throw' | UntypedChanges };

type Options<T extends Table> = { conflict?: Conflict<ColumnsIn<T>> };

// statements that write take all of the table's columns
export const assertWhole = <T extends Table>(table: T): T => Object.keys(table).length === Object.keys(table[DEFS]).length
  ? table
  : u.raise(`Expected the whole table "${table[NAME]}", got a few of its columns`);

// columns generated on update also are on insert, for lack of another value
const generate = (defs: ColumnDefs, row: Row): Row => Object.fromEntries(
  Object.entries(defs).map(([key, col]) => [key, row[key] === undefined && col.generated ? col.generator!() : row[key]]),
);

// the database counts up columns that autoincrement, as long as they're left out
const insertable = (defs: ColumnDefs, rows: Row[]): ColumnDefs => Object.fromEntries(
  Object.entries(defs).filter(([key, col]) => {
    const given = rows.filter(row => row[key] !== undefined).length;
    if (col.autoincrement && given > 0 && given < rows.length) u.raise(`"${key}" autoincrements, so it's either given for all rows or for none`);

    return !col.autoincrement || given > 0;
  }),
);

const same = (a: string[], b: string[]): boolean => new Set(a).symmetricDifference(new Set(b)).size === 0;

// databases only take a partial index for what it is when told its condition,
// which isn't needed as long as the columns are unique regardless of it
const conditionOf = (table: Table, columns: string[]): string => {
  const cols = Object.values(table[DEFS]);
  const keys = cols.filter(col => col.primaryKey).map(col => col.name);
  if (same(keys, columns) || cols.some(col => col.unique && same([col.name], columns))) return '';

  const indexes = (table[OPTIONS].indexes ?? []).filter(index => index.unique && same(index.columns, columns));

  return indexes.length === 1 && indexes[0]!.where ? ` WHERE ${indexes[0]!.where}` : '';
};

const renderConflict = (sql: Sql, table: Table, conflict: UntypedConflict | undefined): string => {
  if (!conflict || conflict.do === 'throw') return '';

  const columns = conflict.on.map((key) => {
    const { name, primitive } = table[DEFS][key] ?? u.raise(`"${key}" isn't a column of "${table[NAME]}"`);

    return primitive === 'ENCRYPTED' ? u.raise(`"${key}" is encrypted, so rows can't conflict on it`) : name;
  });
  const target = ` ON CONFLICT (${columns.map(quote).join(', ')})${conditionOf(table, columns)} DO`;

  return conflict.do === 'nothing' ? `${target} NOTHING` : `${target} UPDATE SET ${renderChanges(sql, table, table[NAME], conflict.do)}`;
};

class InsertBuilder<T extends Table> {
  constructor(private readonly table: T,
              private readonly rows: unknown[] = []) { }

  values(rows: InferInsert<ColumnsIn<T>> | InferInsert<ColumnsIn<T>>[]): InsertBuilder<T> {
    return new InsertBuilder(this.table, [...this.rows, ...Array.isArray(rows) ? rows : [rows]]);
  }

  insert(db: IDatabase, options: Options<T> & { returning: false }): Promise<undefined>;
  insert(db: IDatabase, options?: Options<T> & { returning?: true }): Promise<RowOf<T>[]>;
  insert<P extends Table<string, AliasOf<T>>>(db: IDatabase, options: Options<T> & { returning: P }): Promise<RowOf<P>[]>;
  insert<P extends Projection<AliasOf<T>>>(db: IDatabase, options: Options<T> & { returning: P }): Promise<Read<P>[]>;
  async insert(db: IDatabase, { returning = true, conflict }: { returning?: Returning, conflict?: UntypedConflict } = { }): Promise<any> {
    if (this.rows.length === 0) return returning === false ? undefined : [];

    const { table } = this;
    const defs = writable(table[DEFS]);
    const schema = insertSchemaOf(defs);
    const rows = this.rows.map(row => generate(defs, schema.parse(row)));
    const cols = Object.entries(insertable(defs, rows));

    const sql = new Sql(db);
    const names = cols.map(([, col]) => quote(col.name)).join(', ');
    const values = rows.map(row => `(${cols.map(([key, col]) => sql.value(col, row[key])).join(', ')})`).join(', ');
    const statement = `INSERT INTO ${quote(table[NAME])} (${names}) VALUES ${values}${renderConflict(sql, table, conflict)}`;

    return execReturning(db, sql, statement, table, returning);
  }
}

export const into = <T extends Table>(table: T): InsertBuilder<T> => new InsertBuilder(assertWhole(table));
