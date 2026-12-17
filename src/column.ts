import { DateTime, Date, Decimal, now, today, z } from '@reasonable-stack/types';
import { randomUUIDv7 } from 'node:crypto';
import { u } from './utils.js';

export type Primitive =
  | 'BIGINT'    // supports `autoincrement` and `unsigned`
  | 'BINARY'    // embedded as a base64 string
  | 'BOOLEAN'
  | 'CITEXT'    // text that compares without regard to case
  | 'DATE'
  | 'DECIMAL'   // aka numeric, takes `precision` and `scale`
  | 'ENCRYPTED' // text that only the app can read
  | 'FLOAT'
  | 'INTEGER'   // supports `autoincrement` and `unsigned`
  | 'JSON'
  | 'STRING'    // varying characters, takes `length`
  | 'TEXT'
  | 'TIMESTAMP' // always stored in UTC
  | 'UUID';

// what a column of the type can be told to be. `generated` is the type's own
// generator, which types that autoincrement don't have. Only strings can be
// `nonempty` or `encrypted`
export type Features<T = any> = {
  primaryKey?: true,
  unique?:     true,
  nullable?:   true,
  nonempty?:   [T] extends [string] ? true : never,
  encrypted?:  [T] extends [string] ? true : never,
  refine?:     true,
} & (
  | { autoincrement?: true,  generated?: never   }
  | { autoincrement?: never, generated?: () => T }
);

export type Options = { length?: number, precision?: number, scale?: number, unsigned?: boolean };

// `embed` turns a value into what it's stored as inside a JSON document, which
// `schema` reads back
type Type<P extends Primitive, S extends z.ZodType, F> = {
  primitive: P,
  schema: S,
  features: F,
  embed: (value: z.output<S>) => z.input<S>,
  options?: Options,
};

// a column, as queries know it
export type ColumnDef = {
  name: string,             // in the database
  primitive: Primitive,
  options: Options,
  type: z.ZodType,          // the type's own schema
  schema: z.ZodType,        // the type's schema and its refinements
  embed: (value: any) => unknown,
  generator?: () => unknown,
  generated?: 'insert' | 'update',
  default?: () => unknown,
  constant?: boolean,       // whether the default is the same for all rows
  autoincrement?: true,
  nullable?: true,
  primaryKey?: true,
  readonly?: true,          // written by the ORM alone
  unique?: true,
  fields?: ColumnDefs,      // embedded fields
  many?: true,              // a list of embeds, rather than one
};

export type ColumnDefs = Record<string, ColumnDef>;

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// COLUMN BUILDER                                                             //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

export const DEF = Symbol.for('orm.column');
declare const PROPS: unique symbol;

// a column, as types know it
export type Props = {
  name: string,
  primitive: Primitive,
  features: object,
  input: unknown,
  output: unknown,
  fields?: Columns,
  many?: true,
  autoincrement?: true,
  default?: true,
  generated?: true,
  nullable?: true,
  primaryKey?: true,
  readonly?: true,
};

export type Columns = { [key: string]: Props };

export type AnyColumn<P extends Props = Props> = { readonly [DEF]: ColumnDef, readonly [PROPS]: P };

export type Shape = { [key: string]: AnyColumn };
export type ColumnsOf<S extends Shape> = { [K in keyof S]: S[K][typeof PROPS] };

// editors show these resolved because they're conditional: they'd show a plain
// union by its name instead, e.g. `Output<...>`
export type Input<P extends Props>  = P extends { nullable: true } ? P['input']  | null : P['input'];
export type Output<P extends Props> = P extends { nullable: true } ? P['output'] | null : P['output'];

// the methods of a column, which depend on the features of its type
export type Column<P extends Props> = {
  readonly [DEF]: ColumnDef,
  readonly [PROPS]: P,
} & Pick<Methods<P>, keyof Methods<P> & (Exclude<keyof P['features'], Unfeatured<P>> | Defaultable<P>)>;

// migrations fill in existing rows with defaults, yet have no key to encrypt
// them with
type Defaultable<P extends Props> = P extends { primitive: 'ENCRYPTED' } ? never : 'default';
type Unfeatured<P extends Props>  = P extends { default: true } | { primaryKey: true } ? 'encrypted' : never;

interface Methods<P extends Props> {
  autoincrement(): Column<P & { autoincrement: true }>;
  default(value: Output<P> | (() => Output<P>)): Column<P & { default: true }>;
  /**
   * Keeps its values encrypted, with the `experimental.secret` that `harness()` is given.
   *
   * @experimental It may change in any version, but what it encrypted will still be read.
   */
  encrypted(): Column<Encrypted<P>>;
  generated(options: { on: 'insert' | 'update' }): Column<P & { generated: true }>;
  nonempty(): Column<P>;
  nullable(): Column<P & { nullable: true }>;
  primaryKey(): Column<P & { primaryKey: true }>;
  refine<S extends z.ZodType<any, P['output']>>(schema: S): Column<Refined<P, S>>;
  unique(): Column<P>;
}

// types that coerce still take all that they coerce once refined
type Refined<P extends Props, S extends z.ZodType> = Omit<P, 'input' | 'output'> & {
  name: P['name'],
  primitive: P['primitive'],
  features: P['features'],
  input: unknown extends P['output'] ? z.input<S> : [P['input']] extends [P['output']] ? z.input<S> : P['input'],
  output: z.output<S>,
};

type Encrypted<P extends Props> = Omit<P, 'primitive' | 'features'> & {
  name: P['name'],
  primitive: 'ENCRYPTED',
  features: { nullable: true, nonempty: true, refine: true },
  input: P['input'],
  output: P['output'],
};

const isDocument = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;

// documents are cloned, so that no two rows share one. Anything else in them,
// e.g. a `DateTime`, is immutable
const clone = (value: unknown): unknown => Array.isArray(value) ? value.map(clone)
                                         : isDocument(value)    ? mapValues(value, clone)
                                         :                        value;

const defaultOf = (value: unknown): (() => unknown) => typeof value === 'function' ? () => value() : () => clone(value);

// the same text is never encrypted into the same value twice, so there's no
// telling whether two of them are the same
const assertEncryptable = (def: ColumnDef): void => {
  if (def.primitive !== 'ENCRYPTED') return;

  if (def.default)    u.raise(`"${def.name}" is encrypted, so it can't have a default`);
  if (def.primaryKey) u.raise(`"${def.name}" is encrypted, so it can't be a primary key`);
  if (def.unique)     u.raise(`"${def.name}" is encrypted, so it can't be unique`);
};

const encrypted = ({ name, primitive }: ColumnDef): Partial<ColumnDef> =>
  primitive === 'TEXT' ? { primitive: 'ENCRYPTED' } : u.raise(`"${name}" can't be encrypted, only text() can`);

const column = <P extends Props>(def: ColumnDef): Column<P> => {
  assertEncryptable(def);

  const set = (props: Partial<ColumnDef>) => column<any>({ ...def, ...props });

  return {
    [DEF]: def,
    default:       (value: unknown) => set({ default: defaultOf(value), constant: typeof value !== 'function' }),
    autoincrement: () => set({ autoincrement: true }),
    encrypted:     () => set(encrypted(def)),
    generated:     ({ on }: { on: 'insert' | 'update' }) => set({ generated: on }),
    nonempty:      () => set({ schema: z.string().min(1).pipe(def.schema as any) }),
    nullable:      () => set({ nullable: true }),
    primaryKey:    () => set({ primaryKey: true }),
    refine:        (schema: z.ZodType) => set({ schema: def.schema.pipe(schema as any) }),
    unique:        () => set({ unique: true }),
  } as unknown as Column<P>;
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// TYPES                                                                      //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

type Defined<N extends string, P extends Primitive, S extends z.ZodType, F extends object> = Column<{
  name: N,
  primitive: P,
  features: F,
  input: z.input<S>,
  output: z.output<S>,
}>;

// the function goes first: TypeScript infers what it returns just the once, for
// the first signature it tries
type DefineType = {
  <O, const P extends Primitive, S extends z.ZodType, const F extends Features<z.output<S>>>(type: (options: O) => Type<P, S, F>):
    <N extends string>(name: N, options: O) => Defined<N, P, S, F>;

  <const P extends Primitive, S extends z.ZodType, const F extends Features<z.output<S>>>(type: Type<P, S, F>):
    <N extends string>(name: N) => Defined<N, P, S, F>;
};

export const defineType: DefineType = (type: any) => (name: string, options?: unknown): any => {
  const { primitive, schema, features, embed, ...rest } = typeof type === 'function' ? type(options) : type;

  return column({ name, primitive, options: rest.options ?? { }, type: schema, schema, embed, generator: features.generated });
};

const self = <T>(value: T): T => value;

const binaryFromBase64 = z.base64().transform((value): Uint8Array => new Uint8Array(Buffer.from(value, 'base64')));
const binarySchema: z.ZodType<Uint8Array, Uint8Array | string> = z.union([z.instanceof(Uint8Array) as z.ZodType<Uint8Array, Uint8Array>, binaryFromBase64]);

const decimalSchema = ({ precision, scale }: { precision: number, scale: number }) => z.coerce.decimal()
  .refine(value => value.round(scale).eq(value), `Too many decimal places (expected at most ${scale})`)
  .refine(value => value.abs().lt(Decimal.from(`1e${precision - scale}`)), `Too many digits (expected at most ${precision})`)
  .transform(value => value.round(scale));

const bigint = defineType(({ unsigned }: { unsigned?: boolean }) => ({
  primitive: 'BIGINT',
  schema: unsigned ? z.coerce.bigint<bigint | number | string>().nonnegative() : z.coerce.bigint<bigint | number | string>(),
  features: { autoincrement: true, primaryKey: true, unique: true, nullable: true, refine: true },
  embed: (value: bigint): string => value.toString(),
  options: { unsigned },
}));

const binary = defineType({
  primitive: 'BINARY',
  schema: binarySchema,
  features: { unique: true, nullable: true },
  embed: (value: Uint8Array): string => Buffer.from(value).toString('base64'),
});

const boolean = defineType({
  primitive: 'BOOLEAN',
  schema: z.boolean(),
  features: { nullable: true },
  embed: self<boolean>,
});

const citext = defineType({
  primitive: 'CITEXT',
  schema: z.string(),
  features: { primaryKey: true, unique: true, nullable: true, nonempty: true, refine: true },
  embed: self<string>,
});

const date = defineType({
  primitive: 'DATE',
  schema: z.coerce.date(),
  features: { primaryKey: true, unique: true, nullable: true, generated: today },
  embed: (value: Date): string => value.toString(),
});

const decimal = defineType((options: { precision: number, scale: number }) => ({
  primitive: 'DECIMAL',
  schema: decimalSchema(options),
  features: { unique: true, nullable: true, refine: true },
  embed: (value: Decimal): string => value.toString(),
  options,
}));

const float = defineType({
  primitive: 'FLOAT',
  schema: z.number(),
  features: { unique: true, nullable: true, refine: true },
  embed: self<number>,
});

const integer = defineType(({ unsigned }: { unsigned?: boolean }) => ({
  primitive: 'INTEGER',
  schema: unsigned ? z.int().nonnegative() : z.int(),
  features: { autoincrement: true, primaryKey: true, unique: true, nullable: true, refine: true },
  embed: self<number>,
  options: { unsigned },
}));

// null is for the column to say whether it takes
const json = defineType({
  primitive: 'JSON',
  schema: z.custom<unknown>(value => value !== undefined && value !== null),
  features: { nullable: true, refine: true },
  embed: self<unknown>,
});

const string = defineType(({ length = 255 }: { length?: number }) => ({
  primitive: 'STRING',
  schema: z.string().max(length),
  features: { primaryKey: true, unique: true, nullable: true, nonempty: true, refine: true },
  embed: self<string>,
  options: { length },
}));

const text = defineType({
  primitive: 'TEXT',
  schema: z.string(),
  features: { primaryKey: true, unique: true, nullable: true, nonempty: true, encrypted: true, refine: true },
  embed: self<string>,
});

const timestamp = defineType({
  primitive: 'TIMESTAMP',
  schema: z.coerce.datetime(),
  features: { primaryKey: true, unique: true, nullable: true, generated: now },
  embed: (value: DateTime): string => value.toString(),
});

const uuidv7 = defineType({
  primitive: 'UUID',
  schema: z.uuidv7(),
  features: { primaryKey: true, unique: true, nullable: true, refine: true, generated: randomUUIDv7 },
  embed: self<string>,
});

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// EMBEDS                                                                     //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

type Embedded<N extends string, S extends Shape> = {
  name: N,
  primitive: 'JSON',
  features: { nullable: true },
  input: InferInsert<ColumnsOf<S>>,
  output: InferRow<ColumnsOf<S>>,
  fields: ColumnsOf<S>,
};

type EmbeddedMany<N extends string, S extends Shape> = Omit<Embedded<N, S>, 'input' | 'output'> & {
  input: InferInsert<ColumnsOf<S>>[],
  output: InferRow<ColumnsOf<S>>[],
  many: true,
};

// columns of tables and embedded fields are stored under their names, which
// only the columns of fragments go without
export const defsOf = (shape: Shape): ColumnDefs => Object.fromEntries(Object.entries(shape).map(([key, column]) => column[DEF].name === ''
  ? u.raise(`"${key}" has no name, which columns of tables and embedded fields need, e.g. t('${key}')`)
  : [key, column[DEF]]));

// embedded fields are referenced as properties of their column, next to its
// `parse`
const assertEmbeddable = (fields: ColumnDefs): ColumnDefs => {
  for (const [key, field] of Object.entries(fields)) {
    if (key === 'parse')      u.raise('"parse" is reserved, it can\'t be an embedded field');
    if (field.generated)      u.raise(`"${key}" is an embedded field, which can't be generated (give it a default instead)`);
    if (field.autoincrement)  u.raise(`"${key}" is an embedded field, which can't autoincrement`);
    if (field.primitive === 'CITEXT') u.raise(`"${key}" is an embedded field, which can't ignore case (only columns can)`);
    if (field.primitive === 'ENCRYPTED') u.raise(`"${key}" is an embedded field, which can't be encrypted (only columns can)`);
  }

  return fields;
};

const embeds = (name: string, shape: Shape, many?: true) => {
  const fields = assertEmbeddable(defsOf(shape));
  const schema = many ? z.array(schemaOf(fields)) : schemaOf(fields);

  return column<any>({ name, primitive: 'JSON', options: { }, type: schema, schema, embed: self, fields, many });
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// API                                                                        //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

type Values = readonly [string, ...string[]];

const named = <N extends string>(name: N) => ({
  bigint:    (options: { unsigned?: boolean } = { }) => bigint(name, options),
  binary:    () => binary(name),
  boolean:   () => boolean(name),
  citext:    () => citext(name),
  date:      () => date(name),
  decimal:   (options: { precision: number, scale: number }) => decimal(name, options),
  float:     () => float(name),
  integer:   (options: { unsigned?: boolean } = { }) => integer(name, options),
  json:      () => json(name),
  string:    (options: { length?: number } = { }) => string(name, options),
  text:      () => text(name),
  timestamp: () => timestamp(name),
  uuidv7:    () => uuidv7(name),

  enum:      <const V extends Values>(values: V) => string(name, { length: Math.max(...values.map(value => value.length)) }).refine(z.enum(values)),
  record:    () => json(name).refine(z.looseRecord(z.string(), z.any())),

  embedsOne:  <S extends Shape>(shape: S): Column<Embedded<N, S>>     => embeds(name, shape),
  embedsMany: <S extends Shape>(shape: S): Column<EmbeddedMany<N, S>> => embeds(name, shape, true),
});

// `t('name')` for the columns of tables, and `t` alone for the type of what a
// fragment reads, which has no name
export const t = Object.assign(named, named(''));

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// VERSIONS                                                                   //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

/** The column that every table keeps the versions of its rows in: 1 for a new row, and one more with each update. */
export const VERSION: ColumnDef = { ...t('__version').integer()[DEF], readonly: true };

export type Versioned<C extends Columns> = C & {
  __version: { name: '__version', primitive: 'INTEGER', features: { }, input: number, output: number, readonly: true },
};

/** The columns that can be given a value. */
export const writable = (cols: ColumnDefs): ColumnDefs =>
  Object.fromEntries(Object.entries(cols).filter(([, col]) => !col.readonly));

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// INFERENCE                                                                  //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

type Optional = { autoincrement: true } | { default: true } | { generated: true } | { nullable: true };

type ReadonlyKeys<C extends Columns> = { [K in keyof C]: C[K] extends { readonly: true } ? K : never }[keyof C];
type OptionalKeys<C extends Columns> = { [K in keyof C]: C[K] extends Optional ? K : never }[keyof C];

export type InferRow<C extends Columns> = u.expand<{ [K in keyof C]: Output<C[K]> }>;

export type InferInsert<C extends Columns> = u.expand<
  & { [K in Exclude<keyof C, OptionalKeys<C> | ReadonlyKeys<C>>]: Input<C[K]> }
  & { [K in Extract<keyof C, OptionalKeys<C>>]?:                  Input<C[K]> }
>;

export type InferUpdate<C extends Columns> = u.expand<{
  [K in keyof C as C[K] extends { primaryKey: true } | { readonly: true } ? never : K]?: Input<C[K]>;
}>;

// the zod shape of rows, with defaults for what's missing
export type SchemaShape<C extends Columns> = u.expand<{
  [K in Exclude<keyof C, ReadonlyKeys<C>>]:
      C[K] extends { default: true }                             ? z.ZodDefault<z.ZodType<Output<C[K]>, Input<C[K]>>>
    : C[K] extends { generated: true } | { autoincrement: true } ? z.ZodType<Output<C[K]>, Input<C[K]>>
    : C[K] extends { nullable: true }                            ? z.ZodDefault<z.ZodType<Output<C[K]>, Input<C[K]>>>
    :                                                              z.ZodType<Output<C[K]>, Input<C[K]>>;
}>;

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// SCHEMAS                                                                    //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

// the schema of the column's values, null included
export const valueSchemaOf = (col: ColumnDef): z.ZodType => col.nullable ? col.schema.nullable() : col.schema;

// a null in place of a value to be generated would keep inserts from doing so
const defaultSchemaOf = (col: ColumnDef): z.ZodType => {
  const schema = valueSchemaOf(col);

  return col.default                        ? schema.default(col.default)
       : col.generated || col.autoincrement ? schema
       : col.nullable                       ? schema.default(null)
       :                                      schema;
};

const mapValues = <T, R>(object: Record<string, T>, fn: (value: T) => R): Record<string, R> =>
  Object.fromEntries(Object.entries(object).map(([key, value]) => [key, fn(value)]));

// a row, with defaults for what's missing
export const schemaOf = (cols: ColumnDefs) => z.object(mapValues(cols, defaultSchemaOf));

// what goes in an insert, which is yet to generate what's missing
export const insertSchemaOf = (cols: ColumnDefs) =>
  z.object(mapValues(cols, col => col.generated || col.autoincrement ? valueSchemaOf(col).optional() : defaultSchemaOf(col)));

// what comes out of a select
export const rowSchemaOf = (cols: ColumnDefs) => z.object(mapValues(cols, valueSchemaOf)).strict();

// what goes in an update
export const updateSchemaOf = (cols: ColumnDefs) => z.object(mapValues(cols, col => valueSchemaOf(col).optional())).strict();

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// JSON DOCUMENTS                                                             //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

type Document = Record<string, unknown>;

// a value, as it's stored inside a JSON document
export const embed = (col: ColumnDef, value: unknown): unknown => {
  if (value === null || value === undefined) return null;
  if (!col.fields) return col.embed(value);
  if (col.many) return (value as Document[]).map(item => embedItem(col, item));

  return embedItem(col, value as Document);
};

export const embedItem = ({ fields }: ColumnDef, item: Document): Document =>
  Object.fromEntries(Object.entries(fields!).map(([key, field]) => [field.name, embed(field, item[key])]));

// the value a JSON document has. Refinements only get a say on JSON columns,
// where nothing else knows how to read what's inside
export const unembed = (col: ColumnDef, value: unknown): unknown => {
  if (value === null || value === undefined) return null;
  if (!col.fields) return (col.primitive === 'JSON' ? col.schema : col.type).parse(value);
  if (col.many) return (value as Document[]).map(item => unembedItem(col, item));

  return unembedItem(col, value as Document);
};

const unembedItem = ({ fields }: ColumnDef, item: Document): Document =>
  Object.fromEntries(Object.entries(fields!).map(([key, field]) => [key, unembed(field, item[field.name])]));
