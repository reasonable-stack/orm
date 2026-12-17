import { type ColumnDefs, type Columns, type ColumnsOf, type InferInsert, type InferRow, type SchemaShape, type Shape, type Versioned, VERSION, defsOf, rowSchemaOf, schemaOf, writable } from './column.js';
import { type ColumnsIn, type RefTo, type Table, type TableOptions, ALIAS, DEFS, NAME, OPTIONS, SEARCHABLE, refsOf } from './expression.js';
import { type Conflict, into } from './insert.js';
import type { z } from '@reasonable-stack/types';
import type { IDatabase } from './database.js';
import { isDeepStrictEqual } from 'node:util';
import { u } from './utils.js';

const RESERVED = ['__version', 'as', 'create', 'infer', 'omit', 'pick', 'schema', 'validate'] as const;

type Reserved<S> = { [K in keyof S & typeof RESERVED[number]]: never };

declare abstract class TableMethods<N extends string, A extends string, C extends Columns> extends Table<N, A, C> {
  /** The type of its rows, e.g. `type Task = typeof tasks.infer`. There's no value to it. */
  get infer(): InferRow<C>;

  /** The same table, under an alias. */
  as<B extends string>(alias: B): DefinedTable<N, B, C>;

  /** The same table, read as some of its columns. */
  pick<K extends keyof C & string>(keys: { [_ in K]: true }): DefinedTable<N, A, Pick<C, K>>;

  /** The same table, read as all but some of its columns. */
  omit<K extends keyof C & string>(keys: { [_ in K]: true }): DefinedTable<N, A, Omit<C, K>>;

  /** The zod schema of what's written to its rows: coerces values and fills in defaults, but leaves generating values up to inserts. */
  schema(): z.ZodObject<SchemaShape<C>>;

  /** Whether it's one of the table's rows, as it's read from the database. */
  validate(value: unknown): value is InferRow<C>;

  /** Inserts a row, or updates the one it conflicts with. */
  create(db: IDatabase, values: InferInsert<C>, options?: { conflict?: Conflict<C, 'throw'> }): Promise<InferRow<C>>;
}

type DefinedTable<N extends string, A extends string, C extends Columns> = TableMethods<N, A, C> & {
  readonly [K in keyof C & string]: RefTo<A, C[K]>;
};

// text, as opposed to anything that's stored as text
const TEXTUAL = ['STRING', 'TEXT', 'CITEXT'];

type Textual<S extends Shape> = { [K in keyof S & string]: ColumnsOf<S>[K]['primitive'] extends 'STRING' | 'TEXT' | 'CITEXT' ? K : never }[keyof S & string];

type Options<S extends Shape> = TableOptions<Textual<S>, ColumnsOf<S>[keyof S]['name']>;

type Definition = { name: string, alias: string, defs: ColumnDefs, options: TableOptions };

const only = (defs: ColumnDefs, is: (key: string) => boolean): ColumnDefs =>
  Object.fromEntries(Object.entries(defs).filter(([key]) => is(key)));

// only columns are enumerable, so that spreading a table copies them alone
const tableOf = (definition: Definition, picked = definition.defs): any => {
  const { name, alias, defs, options } = definition;

  const members = {
    [NAME]:    name,
    [ALIAS]:   alias,
    [DEFS]:    defs,
    [OPTIONS]: options,

    as:   (alias: string) => tableOf({ ...definition, alias }, picked),
    pick: (keys: object)  => tableOf(definition, only(picked, key => key in keys)),
    omit: (keys: object)  => tableOf(definition, only(picked, key => !(key in keys))),

    schema: () => schemaOf(writable(picked)),

    validate: (value: unknown) => {
      const { success, data } = rowSchemaOf(picked).safeParse(value);

      return success && isDeepStrictEqual(data, value);
    },

    create: async (db: IDatabase, values: any, { conflict }: { conflict?: any } = { }) => {
      const [row] = await into(table).values(values).insert(db, { conflict });

      return row;
    },
  };

  const table = refsOf(alias, picked) as any;

  for (const key of Reflect.ownKeys(members)) Object.defineProperty(table, key, { value: members[key as keyof typeof members] });

  return table;
};

export const table = <N extends string, S extends Shape>(name: N, shape: S & NoInfer<Reserved<S>>, options: Options<S> = { }): DefinedTable<N, N, Versioned<ColumnsOf<S>>> => {
  const reserved = RESERVED.find(key => key in shape);
  if (reserved) u.raise(`"${reserved}" is reserved, it can't be a column of "${name}"`);

  const defs = defsOf(shape);
  const unsearchable = options.searchable?.columns.find(key => !TEXTUAL.includes(defs[key]?.primitive as string));
  if (unsearchable) u.raise(`"${unsearchable}" can't be searchable, only text can`);

  const taken = options.searchable && Object.keys(defs).find(key => defs[key]!.name === SEARCHABLE.name);
  if (taken) u.raise(`"${taken}" is named "${SEARCHABLE.name}", which searchable tables keep the words of their searchable columns in`);

  const versioned = Object.keys(defs).find(key => defs[key]!.name === VERSION.name);
  if (versioned) u.raise(`"${versioned}" is named "${VERSION.name}", which tables keep the versions of their rows in`);

  const encrypted = Object.values(defs).find(col => col.primitive === 'ENCRYPTED' && options.indexes?.some(index => index.columns.includes(col.name)));
  if (encrypted) u.raise(`"${encrypted.name}" is encrypted, so it can't be indexed`);

  return tableOf({ name, alias: name, defs: { ...defs, [VERSION.name]: VERSION }, options });
};

/** The keys of a table's columns, mapped to their names in the database, e.g. `{ createdAt: 'created_at' }`. */
export type ColumnsMapping<T extends Table> = { [K in keyof ColumnsIn<T> & string]: ColumnsIn<T>[K]['name'] };

/** Maps the keys of a table's columns to their names in the database, e.g. `{ createdAt: 'created_at' }`. */
export const columnsMappingOf = <T extends Table>(table: T): ColumnsMapping<T> =>
  Object.fromEntries(Object.keys(table).map(key => [key, table[DEFS][key]!.name])) as ColumnsMapping<T>;
