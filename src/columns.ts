// lets declarations name the types `t` reads (see `date`, `decimal` and `timestamp`)
import type * as dt from '@reasonable-stack/types';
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

// the values each primitive stores, which a custom schema must read values as
type ValueOf<P extends Primitive> = {
  BIGINT: bigint;
  BINARY: Uint8Array;
  BOOLEAN: boolean;
  DATE: dt.Date;
  DECIMAL: dt.Decimal;
  FLOAT: number;
  INTEGER: number;
  JSON: unknown;
  STRING: string;
  TEXT: string;
  TIMESTAMP: dt.DateTime;
  UUID: string;
  VECTOR: number[];
}[P];

// the options a primitive takes: case-insensitive strings are CITEXT on
// postgres (which needs `CREATE EXTENSION citext`), and vectors need pgvector
type Options = {
  BIGINT: { unsigned?: true, autoIncrement?: true };
  DECIMAL: { precision: number, scale: number };
  INTEGER: { unsigned?: true, autoIncrement?: true };
  STRING: { length?: number, caseInsensitive?: true };
  VECTOR: { dimensions: number };
};

type OptionsOf<P extends Primitive> = P extends keyof Options ? Options[P] : {};

// options inferred as a generic skip TypeScript's excess property check, so
// keys a primitive doesn't take are ruled out explicitly
type Exactly<O, Allowed> = O & { [K in Exclude<keyof O, keyof Allowed>]: never };

// the options set to `true`, kept in a column's type (e.g. `autoIncrement`,
// which leaves the column out of inserts)
type Flags<O> = { [K in keyof O as O[K] extends true ? K : never]: true };

// ─── columns ─────────────────────────────────────────────────────────────────

type ColumnProps<S extends std.Schema = std.Schema> = {
  primitive: Primitive;
  schema: S;
  default?: unknown;
  generated?: () => unknown; // called on insert, for a value nobody gives
  autoIncrement?: true;
  unsigned?: true;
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
    if (this.props.generated) throw new Error('A generated column can\'t have a default');
    return new ColumnBuilder({ ...this.props, default: value } as Expand<P & { default: typeof value }>);
  }

  // set to `fn()` on insert, and left out of what inserts and updates take
  generated(fn: () => std.output<P['schema']>) {
    if ('default' in this.props) throw new Error('A column with a default can\'t be generated');
    if (this.props.autoIncrement) throw new Error('An autoincrement column can\'t be generated');
    return new ColumnBuilder({ ...this.props, generated: fn } as Expand<P & { generated: typeof fn }>);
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
}

const column = <P extends ColumnProps>(props: P) => new ColumnBuilder(props);

const assertInteger = (primitive: Primitive, option: string, value: unknown, min: number) => Number.isInteger(value) && (value as number) >= min
  ? value as number
  : raise(`The "${option}" of a ${primitive} column must be an integer of at least ${min}, got ${value}`);

const assertKeys = (primitive: Primitive, options: object, allowed: string[]) => {
  const unknown = Object.keys(options).find(key => !allowed.includes(key));
  if (unknown) throw new Error(allowed.length > 0
    ? `${primitive} columns take ${allowed.map(key => `"${key}"`).join(', ')}, got "${unknown}"`
    : `${primitive} columns take no options, got "${unknown}"`);
};

// `true`, or left out
const flag = (primitive: Primitive, options: Record<string, unknown>, key: string) => {
  if (options[key] === undefined) return {};
  if (options[key] !== true) throw new Error(`The "${key}" of a ${primitive} column must be true, got ${options[key]}`);
  return { [key]: true as const };
};

// the props a primitive's options are kept as
const propsOf = (primitive: Primitive, options: Record<string, unknown>): Partial<ColumnProps> => {
  switch (primitive) {
    case 'BIGINT':
    case 'INTEGER':
      assertKeys(primitive, options, ['unsigned', 'autoIncrement']);
      return { ...flag(primitive, options, 'unsigned'), ...flag(primitive, options, 'autoIncrement') };
    case 'DECIMAL': {
      assertKeys(primitive, options, ['precision', 'scale']);
      const precision = assertInteger(primitive, 'precision', options['precision'], 1);
      const scale = assertInteger(primitive, 'scale', options['scale'], 0);
      if (scale > precision) throw new Error(`The "scale" of a DECIMAL column can't be greater than its "precision", got ${scale} and ${precision}`);
      return { precision, scale };
    }
    case 'STRING':
      assertKeys(primitive, options, ['length', 'caseInsensitive']);
      return { length: assertInteger(primitive, 'length', options['length'] ?? 255, 1), ...flag(primitive, options, 'caseInsensitive') };
    case 'VECTOR':
      assertKeys(primitive, options, ['dimensions']);
      return { dimensions: assertInteger(primitive, 'dimensions', options['dimensions'], 1) };
    default:
      assertKeys(primitive, options, []);
      return {};
  }
};

// the schema a primitive's values are validated by, unless a custom one is given
const schemaOf = (primitive: Primitive, props: Partial<ColumnProps>): std.Schema => {
  switch (primitive) {
    case 'BIGINT': return std.bigint(props.unsigned ? { min: 0n } : {});
    case 'BINARY': return std.instanceOf(Uint8Array);
    case 'BOOLEAN': return std.boolean();
    case 'DATE': return std.date();
    case 'DECIMAL': return std.decimal({ precision: props.precision!, scale: props.scale! });
    case 'FLOAT': return std.number();
    case 'INTEGER': return std.integer(props.unsigned ? { min: 0 } : {});
    case 'JSON': return std.record();
    case 'STRING': return std.string({ max: props.length });
    case 'TEXT': return std.string();
    case 'TIMESTAMP': return std.datetime();
    case 'UUID': return std.uuid();
    case 'VECTOR': return std.vector(props.dimensions!);
  }
};

type Built<P extends Primitive, S extends std.Schema, O = {}> = ColumnBuilder<Expand<{ primitive: P, schema: S } & Flags<O>>>;

// a column of a primitive type, whose values are validated by `schema` when
// given, or by the primitive's own schema otherwise
const primitive = <P extends Primitive, S extends std.Schema, O = {}>(type: P, options: object = {}, schema?: std.Schema) => {
  const props = propsOf(type, options as Record<string, unknown>);
  return column({ ...props, primitive: type, schema: schema ?? schemaOf(type, props) }) as unknown as Built<P, S, O>;
};

// a type of your own: a primitive the database stores it as, its options, and
// any standard schema reading values as the primitive stores them, which
// replaces the primitive's own schema (the options then only shape the
// column). It's a column builder; wrap it in a function to call it like the
// built-in types, e.g. `email: () => t.custom({ ... })`
const custom = <const P extends Primitive, S extends std.Schema<any, ValueOf<P>>, const O extends OptionsOf<P>>(
  { primitive: type, schema, ...options }: { primitive: P, schema: S } & O,
) => primitive<P, S, O>(type, options, schema);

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
  Object.entries(shape).map(([key, { props }]) => {
    if (props.autoIncrement) raise(`"${key}" is an embedded field, which can't autoincrement`);
    if (props.generated) raise(`"${key}" is an embedded field, which can't be generated`);
    return [key, { ...props, key, name: key } as Column];
  }),
);

type OmitOnInsert = { autoIncrement: true } | { generated: () => unknown };
type OptionalOnInsert = { default: unknown } | { nullable: true };
type OmitOnUpdate = { autoIncrement: true } | { generated: () => unknown } | { primaryKey: true };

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
    primitive: 'JSON',
    schema: typed<InferForInsert<ColumnsOfShape<S>>, InferForSelect<ColumnsOfShape<S>>>(),
    fields: fieldsOfShape(shape) as ColumnsOfShape<S>,
  }),
  many: <S extends Shape>(shape: S) => column({
    primitive: 'JSON',
    schema: typed<InferForInsert<ColumnsOfShape<S>>[], InferForSelect<ColumnsOfShape<S>>[]>(),
    fields: fieldsOfShape(shape) as ColumnsOfShape<S>,
    many: true,
  }),
};

// ─── types ───────────────────────────────────────────────────────────────────

type BigIntSchema = ReturnType<typeof std.bigint>;
type IntegerSchema = ReturnType<typeof std.integer>;

const types = {
  bigint: <const O extends Options['BIGINT'] = {}>(options?: Exactly<O, Options['BIGINT']>) => primitive<'BIGINT', BigIntSchema, O>('BIGINT', options),
  binary: () => primitive<'BINARY', ReturnType<typeof std.instanceOf<InstanceType<typeof Uint8Array>>>>('BINARY'),
  boolean: () => primitive<'BOOLEAN', ReturnType<typeof std.boolean>>('BOOLEAN'),
  custom,
  // a calendar date, read as a `Date` of `@reasonable-stack/types`
  date: () => primitive<'DATE', ReturnType<typeof std.date>>('DATE'),
  // a `NUMERIC(precision, scale)`, read as a `Decimal` of `@reasonable-stack/types`
  decimal: (options: Options['DECIMAL']) => primitive<'DECIMAL', ReturnType<typeof std.decimal>>('DECIMAL', options),
  embeds,
  enum: <const T extends readonly [string, ...string[]]>(values: T) => primitive<'STRING', ReturnType<typeof std.enumOf<T>>>(
    'STRING',
    { length: Math.max(...values.map(value => value.length)) },
    std.enumOf(values),
  ),
  float: () => primitive<'FLOAT', ReturnType<typeof std.number>>('FLOAT'),
  integer: <const O extends Options['INTEGER'] = {}>(options?: Exactly<O, Options['INTEGER']>) => primitive<'INTEGER', IntegerSchema, O>('INTEGER', options),
  // any JSON document, validated by the given standard schema
  json: <S extends std.Schema>(schema: S) => primitive<'JSON', S>('JSON', {}, schema),
  record: () => primitive<'JSON', ReturnType<typeof std.record>>('JSON'),
  string: <const O extends Options['STRING'] = {}>(options?: Exactly<O, Options['STRING']>) => primitive<'STRING', ReturnType<typeof std.string>, O>('STRING', options),
  text: () => primitive<'TEXT', ReturnType<typeof std.string>>('TEXT'),
  // an instant, read as a `DateTime` of `@reasonable-stack/types` (in UTC),
  // to the millisecond
  timestamp: () => primitive<'TIMESTAMP', ReturnType<typeof std.datetime>>('TIMESTAMP'),
  uuid: () => primitive<'UUID', ReturnType<typeof std.uuid>>('UUID'),
  // `dimensions` numbers; postgres needs pgvector for it, sqlite has none
  vector: (options: Options['VECTOR']) => primitive<'VECTOR', ReturnType<typeof std.vector>>('VECTOR', options),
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
