// lets declarations name the date types `t` reads (see `date` and `timestamp`)
import type * as dt from '@reasonable-stack/datetime';
import * as std from './standard-schema.js';
import { type Expand, raise, snakeCase } from './utils.js';

// ─── primitives ──────────────────────────────────────────────────────────────

type Primitive =
  'BIGINT'
  | 'BINARY'
  | 'BOOLEAN'
  | 'DATE'
  | 'DECIMAL'
  | 'FLOAT'
  | 'INTEGER'
  | 'JSON'
  | 'STRING'
  | 'TEXT'
  | 'TIMESTAMP'
  | 'UUID'
  | 'VECTOR';

const NUMERIC: readonly Primitive[] = ['BIGINT', 'DECIMAL', 'FLOAT', 'INTEGER'];
type NumericType = 'BIGINT' | 'DECIMAL' | 'FLOAT' | 'INTEGER';

// the options a primitive takes: case-insensitive strings are CITEXT on
// postgres (which needs `CREATE EXTENSION citext`), and vectors need pgvector
type Options = {
  DECIMAL: { precision: number, scale: number };
  STRING: { length?: number, caseInsensitive?: boolean };
  VECTOR: { dimensions: number };
};

type OptionsOf<T extends Primitive> = T extends keyof Options ? Options[T] : Record<string, never>;

// ─── columns ─────────────────────────────────────────────────────────────────

type ColumnProps<S extends std.Schema = std.Schema> = {
  type: Primitive;
  schema: S;
  default?: unknown;
  autoincrement?: true;
  length?: number;
  caseInsensitive?: true;
  precision?: number;
  scale?: number;
  dimensions?: number;
  nullable?: true;
  primaryKey?: true;
  unique?: true;
  fields?: Columns; // embedded fields, stored as JSON
  many?: true;      // a list of embedded objects, rather than one
};

type Column<K extends string = string, P extends ColumnProps = ColumnProps> = P & {
  key: K;                          // field name in TS land
  name: string;                    // column name in the database (snake_case)
  input: std.input<P['schema']>;   // type only
  output: std.output<P['schema']>; // type only
};

type Columns = Record<string, Column>;

class ColumnBuilder<P extends ColumnProps> {
  constructor(public readonly props: P) { }

  default(value: std.output<P['schema']> | (() => std.output<P['schema']>)) {
    return new ColumnBuilder({ ...this.props, default: value } as Expand<P & { default: typeof value }>);
  }

  // the database counts it up on every insert, so inserts take no value of it
  autoincrement(this: ColumnBuilder<P & { type: 'INTEGER' | 'BIGINT' }>) {
    if (this.props.type !== 'INTEGER' && this.props.type !== 'BIGINT') throw new Error(`Only integer and bigint columns can autoincrement, got a ${this.props.type} column`);
    return new ColumnBuilder({ ...this.props, autoincrement: true } as Expand<P & { autoincrement: true }>);
  }

  // nullable in the database, and optional on insert
  nullable() {
    if (this.props.primaryKey) throw new Error('Cannot make a primary key column nullable');
    return new ColumnBuilder({ ...this.props, nullable: true } as unknown as Expand<Omit<P, 'schema'> & {
      nullable: true;
      schema: std.Schema<std.input<P['schema']> | null, std.output<P['schema']> | null>;
    }>);
  }

  primaryKey() {
    if (this.props.nullable) throw new Error('Cannot make a nullable column a primary key');
    return new ColumnBuilder({ ...this.props, primaryKey: true } as Expand<P & { primaryKey: true }>);
  }

  unique() {
    if (this.props.primaryKey) throw new Error('Primary key columns are already unique');
    return new ColumnBuilder({ ...this.props, unique: true } as Expand<P & { unique: true }>);
  }

  unsigned(this: ColumnBuilder<P & { type: 'INTEGER' }>) {
    if (this.props.type !== 'INTEGER') throw new Error(`Only integer columns can be unsigned, got a ${this.props.type} column`);
    return new ColumnBuilder({ ...this.props, schema: std.and(this.props.schema, std.integer({ min: 0 })) } as P);
  }
}

const column = <P extends ColumnProps>(props: P) => new ColumnBuilder(props);

const assertInteger = (type: Primitive, option: string, value: unknown, min: number) => Number.isInteger(value) && (value as number) >= min
  ? value as number
  : raise(`The "${option}" of a ${type} column must be an integer of at least ${min}, got ${value}`);

const assertKeys = (type: Primitive, options: object, allowed: string[]) => {
  const unknown = Object.keys(options).find(key => !allowed.includes(key));
  if (unknown) throw new Error(allowed.length > 0
    ? `${type} columns take ${allowed.map(key => `"${key}"`).join(', ')}, got "${unknown}"`
    : `${type} columns take no options, got "${unknown}"`);
};

// the props a primitive's options are kept as, and a schema its values must
// also pass: strings fit the column's length, and vectors its dimensions
const optionsOf = (type: Primitive, options: Record<string, unknown>): { props: Partial<ColumnProps>, fits?: std.Schema } => {
  switch (type) {
    case 'STRING': {
      assertKeys(type, options, ['length', 'caseInsensitive']);
      const length = assertInteger(type, 'length', options['length'] ?? 255, 1);
      return { props: { length, ...(options['caseInsensitive'] === true && { caseInsensitive: true }) }, fits: std.string({ max: length }) };
    }
    case 'DECIMAL': {
      assertKeys(type, options, ['precision', 'scale']);
      if (options['precision'] === undefined && options['scale'] === undefined) return { props: {} };
      const precision = assertInteger(type, 'precision', options['precision'], 1);
      const scale = assertInteger(type, 'scale', options['scale'], 0);
      if (scale > precision) throw new Error(`The "scale" of a DECIMAL column can't be greater than its "precision", got ${scale} and ${precision}`);
      return { props: { precision, scale } };
    }
    case 'VECTOR': {
      assertKeys(type, options, ['dimensions']);
      const dimensions = assertInteger(type, 'dimensions', options['dimensions'], 1);
      return { props: { dimensions }, fits: std.vector(dimensions) };
    }
    default:
      assertKeys(type, options, []);
      return { props: {} };
  }
};

// a column of a primitive type, whose values are validated by `schema`
const primitive = <T extends Primitive, S extends std.Schema>(type: T, schema: S, options: object = {}) => {
  const { props, fits } = optionsOf(type, options as Record<string, unknown>);
  // the options only shape the column at runtime, so they're left out of its type
  return column({ ...props, type, schema: fits ? std.and(schema, fits) : schema } as { type: T, schema: S });
};

// options are required where the primitive can't do without them
type CustomType<T extends Primitive, S extends std.Schema> = { primitive: T, schema: S } & (
  T extends 'VECTOR' ? { options: OptionsOf<T> } : { options?: OptionsOf<T> }
);

// a type of your own: a primitive the database stores it as, validated by any
// standard schema. It's a column builder; wrap it in a function to call it like
// the built-in types, e.g. `email: () => t.custom({ ... })`
const custom = <const T extends Primitive, S extends std.Schema>({ primitive: type, schema, options }: CustomType<T, S>) =>
  primitive(type, schema, options);

// ─── shapes ──────────────────────────────────────────────────────────────────

type Shape = Record<string, ColumnBuilder<ColumnProps>>;

type ColumnsOfShape<S extends Shape> = {
  [K in keyof S & string]: Column<K, S[K]['props']>;
};

const columnsOfShape = (shape: Shape) => Object.fromEntries(
  Object.entries(shape).map(([key, { props }]) => [key, { ...props, key, name: snakeCase(key) } as Column]),
);

// embedded fields keep their keys as they are inside the JSON document. They
// aren't columns of their own, so they're never inserted or updated alone
const fieldsOfShape = (shape: Shape) => Object.fromEntries(
  Object.entries(shape).map(([key, { props }]) => props.autoincrement
    ? raise(`"${key}" is an embedded field, which can't autoincrement`)
    : [key, { ...props, key, name: key } as Column]),
);

type OmitOnInsert = { autoincrement: true };
type OptionalOnInsert = { default: unknown } | { nullable: true };
type OmitOnUpdate = { autoincrement: true } | { primaryKey: true };

type InferForSelect<C extends Columns> = Expand<{
  [K in keyof C]: C[K]['output'];
}>;

type InferForInsert<C extends Columns> = Expand<{
  [K in keyof C as C[K] extends OmitOnInsert | OptionalOnInsert ? never : K]: C[K]['input'];
} & {
  [K in keyof C as C[K] extends OmitOnInsert ? never : C[K] extends OptionalOnInsert ? K : never]?: C[K]['input'];
}>;

type InferForUpdate<C extends Columns> = Expand<{
  [K in keyof C as C[K] extends OmitOnUpdate ? never : K]?: C[K]['input'];
}>;

// validation happens field by field (see `check`), so the schema of an
// embedded column is only there for its types
const typed = <I, O>() => std.optional(std.string()) as unknown as std.Schema<I, O>;

const embeds = {
  one: <S extends Shape>(shape: S) => column({
    type: 'JSON',
    schema: typed<InferForInsert<ColumnsOfShape<S>>, InferForSelect<ColumnsOfShape<S>>>(),
    fields: fieldsOfShape(shape) as ColumnsOfShape<S>,
  }),
  many: <S extends Shape>(shape: S) => column({
    type: 'JSON',
    schema: typed<InferForInsert<ColumnsOfShape<S>>[], InferForSelect<ColumnsOfShape<S>>[]>(),
    fields: fieldsOfShape(shape) as ColumnsOfShape<S>,
    many: true,
  }),
};

// ─── types ───────────────────────────────────────────────────────────────────

const types = {
  bigint: () => primitive('BIGINT', std.bigint()),
  binary: () => primitive('BINARY', std.instanceOf(Uint8Array)),
  boolean: () => primitive('BOOLEAN', std.boolean()),
  custom,
  // a calendar date, read as a `Date` of `@reasonable-stack/datetime`
  date: () => primitive('DATE', std.date()),
  // `precision` and `scale` only shape postgres' NUMERIC; values are still
  // numbers, so they're as exact as a double
  decimal: (options?: Options['DECIMAL']) => primitive('DECIMAL', std.number(), options),
  embeds,
  enum: <const T extends readonly [string, ...string[]]>(values: T) => primitive('STRING', std.enumOf(values), {
    length: Math.max(...values.map(value => value.length)),
  }),
  float: () => primitive('FLOAT', std.number()),
  integer: () => primitive('INTEGER', std.integer()),
  // any JSON document, validated by the given standard schema
  json: <S extends std.Schema>(schema: S) => primitive('JSON', schema),
  record: () => primitive('JSON', std.record()),
  string: (options?: Options['STRING']) => primitive('STRING', std.string(), options),
  text: () => primitive('TEXT', std.string()),
  // an instant, read as a `DateTime` of `@reasonable-stack/datetime` (in UTC),
  // to the millisecond
  timestamp: () => primitive('TIMESTAMP', std.datetime()),
  uuid: () => primitive('UUID', std.uuid()),
  // `dimensions` numbers; postgres needs pgvector for it, sqlite has none
  vector: (options: Options['VECTOR']) => primitive('VECTOR', std.vector(options.dimensions), options),
};

export {
  type Column,
  type ColumnProps,
  type Columns,
  type ColumnsOfShape,
  type InferForInsert,
  type InferForSelect,
  type InferForUpdate,
  type NumericType,
  type OmitOnUpdate,
  type Primitive,
  type Shape,
  ColumnBuilder,
  NUMERIC,
  column,
  columnsOfShape,
  types,
};
