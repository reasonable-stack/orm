import { type AnyColumn, type ColumnDef, type ColumnDefs, type Columns, type InferRow, type Output, type Props, DEF, t } from './column.js';
import type { Date, DateTime, Decimal } from '@reasonable-stack/types';
import { u } from './utils.js';

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// NODES                                                                      //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

// operators that also compare two operands
type Comparison = '=' | '!=' | '<' | '<=' | '>' | '>=' | 'IS DISTINCT FROM' | 'IS NOT DISTINCT FROM';
type Matching   = 'LIKE' | 'NOT LIKE' | 'ILIKE' | 'NOT ILIKE';

export type Op = Comparison | Matching | 'IS' | 'IS NOT' | 'IN' | 'NOT IN' | 'BETWEEN' | 'NOT BETWEEN';

type Fn = 'AVG' | 'COUNT' | 'MAX' | 'MIN' | 'SUM';

// a column, or a field embedded in it when there's a path
export type Ref = { kind: 'ref', alias: string, key: string, col: ColumnDef, path: ColumnDef[] };

// what's selected under a key of the projection
type Key = { kind: 'key', key: string };

// a value that's given, as opposed to read
type Value = { kind: 'value', value: unknown };

// SQL as written, with nodes and values in between. What it reads is of the
// column's type, when there's one
type Fragment = { kind: 'fragment', strings: string[], args: (Node | Value)[], col?: ColumnDef };

export type Node =
  | Ref
  | Key
  | Fragment
  | { kind: 'compare', lhs: Node, op: Op, rhs: Node | Value }
  | { kind: 'logic', op: 'AND' | 'OR', nodes: Node[] }
  | { kind: 'call', fn: Fn, arg: Node, filter?: Node }
  | { kind: 'collect', fields: [key: string, ref: Ref][], filter?: Node };

type Aggregation = Extract<Node, { filter?: Node }>;

export const NODE = Symbol('orm.node');
declare const OPERAND: unique symbol;

// anything that renders to SQL. As for its types: `A` are the aliases of the
// tables it reads from, `V` is the value it reads, and `N` are the aliases
// that, when a join leaves all of their rows out, make it read null instead
export type Operand<A extends string = string, V = unknown, N extends string = string> = {
  readonly [NODE]: Node,
  readonly [OPERAND]: { aliases: A, value: V, nulls: N },
};

export type Condition<A extends string = string> = Operand<A, boolean | null>;

export type AliasesOf<O> = O extends Operand<infer A, any, any> ? A : never;
export type ValueOf<O>   = O extends Operand<any, infer V, any> ? V : never;
export type NullsOf<O>   = O extends Operand<any, any, infer N> ? N : never;

declare const OPAQUE: unique symbol;

// reads values the database can't make sense of, which are encrypted. There's
// little to do with them other than to read them
type Opaque = { readonly [OPAQUE]: true };

/** An operand the database can compare, sort by, and so on. */
export type Plain<A extends string = string, V = unknown> = Operand<A, V> & { readonly [OPAQUE]?: never };

// the value an operand reads in a query that may leave the rows of `N` out
export type ValueIn<O, N extends string> = [NullsOf<O>] extends [never]           ? ValueOf<O>
                                         : [Exclude<NullsOf<O>, N>] extends [never] ? ValueOf<O> | null
                                         :                                            ValueOf<O>;

export const isOperand = (value: unknown): value is Operand => typeof value === 'object' && value !== null && NODE in value;

const operand = (node: Node): any => ({ [NODE]: node });

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// TABLES                                                                     //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

export const NAME    = Symbol('orm.name');
export const ALIAS   = Symbol('orm.alias');
export const DEFS    = Symbol('orm.defs');
export const OPTIONS = Symbol('orm.options');
declare const COLUMNS: unique symbol;

export type Index<N extends string = string> = {
  name?: string,
  columns: (N | (string & {}))[], // names of columns, or SQL
  unique?: boolean,
  where?: string,
  using?: 'btree' | 'gin' | (string & {}),
};

// `K` are the keys of the table's text columns, and `N` the names of all of them
export type TableOptions<K extends string = string, N extends string = string> = {
  searchable?: Searchable<K>,
  indexes?: Index<N>[],
};

/** Columns searched as a whole, by the words in them, in a language Postgres has a text search configuration of. */
export type Searchable<K extends string = string> = {
  language: 'simple' | 'english' | (string & {}),
  columns: [K, ...K[]],
};

// a table, whose properties are its columns. It's a class because TypeScript
// leaves their methods and getters out of spreads, so that `{ ...table }` has
// columns alone, like it does at runtime
export declare abstract class Table<N extends string = string, A extends string = string, C extends Columns = Columns> {
  get [NAME](): N;
  get [ALIAS](): A;
  get [DEFS](): ColumnDefs; // all of its columns, even when picked or omitted
  get [OPTIONS](): TableOptions;
  get [COLUMNS](): C;
}

export type AliasOf<T extends Table> = T[typeof ALIAS];
export type ColumnsIn<T extends Table> = T[typeof COLUMNS];
export type RowOf<T extends Table> = InferRow<ColumnsIn<T>>;

export const isTable = (value: unknown): value is Table => typeof value === 'object' && value !== null && NAME in value;

// embedded fields also read null when anything they're embedded in does
export type RefTo<A extends string, P extends Props, Null = never> = Operand<A, Output<P> | Null, A> & EmbedRefs<A, P, Null> & (P extends { primitive: 'ENCRYPTED' } ? Opaque : unknown);

type EmbedRefs<A extends string, P extends Props, Null> =
    P extends { fields: infer F extends Columns, many: true } ? Parse<InferRow<F>>
  : P extends { fields: infer F extends Columns }             ? Parse<InferRow<F>> & FieldRefs<A, F, Null | Extract<Output<P>, null>>
  : unknown;

type FieldRefs<A extends string, F extends Columns, Null> = { readonly [K in keyof F & string]: RefTo<A, F[K], Null> };

// parses what goes in an embed, or in a list of them
type Parse<T> = { parse(value: unknown): T };

const refOf = (alias: string, key: string, col: ColumnDef, path: ColumnDef[] = []): any => {
  const leaf = path.at(-1) ?? col;
  const ref = operand({ kind: 'ref', alias, key, col, path });

  if (!leaf.fields) return ref;

  const schema: any = leaf.many ? (leaf.schema as any).element : leaf.schema;
  Object.defineProperty(ref, 'parse', { value: (value: unknown) => schema.parse(value) });

  if (leaf.many) return ref;

  const fields = Object.entries(leaf.fields).map(([name, field]) => [name, refOf(alias, `${key}.${name}`, col, [...path, field])]);

  return Object.assign(ref, Object.fromEntries(fields));
};

export const refsOf = (alias: string, defs: ColumnDefs): Record<string, Operand> =>
  Object.fromEntries(Object.entries(defs).map(([key, col]) => [key, refOf(alias, key, col)]));

// tells apart rows that a join left out: columns that are never null only are
// in such rows
export const presenceOf = (table: Table): Node | undefined => {
  const required = Object.entries(table[DEFS]).find(([, col]) => !col.nullable);

  return required && compare(refOf(table[ALIAS], ...required), 'IS NOT', null);
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// CONDITIONS                                                                 //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

// what goes on the right of an operator, for a value on its left
export type ValueFor<V, O extends Op> =
    O extends 'IS' | 'IS NOT'                             ? (null extends V ? null : never) | (boolean extends NonNullable<V> ? boolean : never)
  : O extends Matching                                    ? (unknown extends V ? string : [NonNullable<V>] extends [string] ? string : never)
  : O extends 'IN' | 'NOT IN'                             ? readonly NonNullable<V>[]
  : O extends 'BETWEEN' | 'NOT BETWEEN'                   ? readonly [low: NonNullable<V>, high: NonNullable<V>]
  : O extends 'IS DISTINCT FROM' | 'IS NOT DISTINCT FROM' ? NonNullable<V> | null
  :                                                         NonNullable<V>;

// same as above, or another operand
export type RhsFor<V, O extends Op, A extends string = string> =
  | ValueFor<V, O>
  | (O extends Comparison ? Plain<A, NonNullable<V> | null> : never);

// encrypted values only compare to null
type RhsOfOpaque<V, O extends Op> = O extends 'IS' | 'IS NOT' ? Extract<V, null> : never;

// same as above, for an operand in a query that may leave the rows of `N` out
export type RhsOf<L, O extends Op, A extends string = string, N extends string = never> = L extends Opaque ? RhsOfOpaque<ValueIn<L, N>, O> : RhsFor<ValueIn<L, N>, O, A>;

// keys of the projection read as aliases of their own, so that they only go
// where there's a projection
export type KeyAlias<K extends string = string> = `@${K}`;

const COMPARISONS: readonly Op[] = ['=', '!=', '<', '<=', '>', '>=', 'IS DISTINCT FROM', 'IS NOT DISTINCT FROM'];

const isList = (value: unknown): value is unknown[] => Array.isArray(value);

// whether the operator takes the value, or otherwise what it does
const expectation = (op: Op, rhs: unknown): string | undefined => {
  if (isOperand(rhs)) return COMPARISONS.includes(op) ? undefined : 'a value';

  switch (op) {
    case 'IS':
    case 'IS NOT':      return rhs === null || typeof rhs === 'boolean' ? undefined : 'null, true or false';
    case 'IN':
    case 'NOT IN':      return isList(rhs) ? undefined : 'a list';
    case 'BETWEEN':
    case 'NOT BETWEEN': return isList(rhs) && rhs.length === 2 ? undefined : 'a [low, high] pair';
    case 'LIKE':
    case 'NOT LIKE':
    case 'ILIKE':
    case 'NOT ILIKE':   return typeof rhs === 'string' ? undefined : 'a string';
    default:            return undefined;
  }
};

const compare = (lhs: Operand | string, op: Op, rhs: unknown): Node => {
  const expected = expectation(op, rhs);
  if (expected) u.raise(`${op} takes ${expected}`);

  return {
    kind: 'compare',
    lhs: typeof lhs === 'string' ? { kind: 'key', key: lhs } : lhs[NODE],
    op,
    rhs: isOperand(rhs) ? rhs[NODE] : { kind: 'value', value: rhs },
  };
};

// conditions are given whole, or in parts
export type ConditionArgs = [condition: Operand] | [lhs: Operand | string, op: Op, rhs: unknown];

export const conditionOf = (args: ConditionArgs): Node => args.length === 1 ? args[0][NODE] : compare(...args);

// only operands that read booleans, or whatever they please, are conditions
type Conditional<O extends Operand> = unknown extends ValueOf<O> ? unknown
                                    : [ValueOf<O>] extends [boolean | null] ? unknown
                                    : never;

// values and operands are told apart because a single generic for both would
// lose track of the operand's aliases
type Compare = {
  <C extends Operand>(condition: C & Conditional<C>): Operand<AliasesOf<C>, boolean | null, never>,
  <L extends Operand, O extends Op>(lhs: L, op: O, rhs: L extends Opaque ? RhsOfOpaque<ValueOf<L>, O> : ValueFor<ValueOf<L>, O>): Operand<AliasesOf<L>, boolean | null, never>,
  <L extends Plain, O extends Comparison, R extends Plain<string, NonNullable<ValueOf<L>> | null>>(lhs: L, op: O, rhs: R): Operand<AliasesOf<L> | AliasesOf<R>, boolean | null, never>,
  <K extends string, O extends Op>(key: K, op: O, rhs: ValueFor<unknown, O>): Operand<KeyAlias<K>, boolean | null, never>,
};

const logic = (op: 'AND' | 'OR') => <C extends Condition>(conditions: C[]): Operand<AliasesOf<C>, boolean | null, never> =>
  operand({ kind: 'logic', op, nodes: conditions.map(condition => condition[NODE]) });

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// AGGREGATES                                                                 //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

declare const EMPTY: unique symbol;

// aggregates that read null out of no rows, which only groups never have
export type Emptiable = { readonly [EMPTY]: true };

// aggregates of the rows for which a condition is true. `Null` is what they
// read when there are none
type Aggregate<A extends string, V, N extends string, Null = never> = Operand<A, V, N> & ([Null] extends [never] ? unknown : Emptiable) & {
  filter<L extends Operand, O extends Op>(lhs: L, op: O, rhs: RhsOf<L, O>): Aggregate<A | AliasesOf<L>, V | Null, N, Null>,
  filter<C extends Condition>(condition: C): Aggregate<A | AliasesOf<C>, V | Null, N, Null>,
};

type Numeric   = number | bigint | Decimal;
type Orderable = Numeric | string | Date | DateTime;

// averages of integers are fractional
type Average<V> = NonNullable<V> extends Decimal ? Decimal : number;

type Count   = <O extends Operand>(arg: O) => Aggregate<AliasesOf<O>, number, never>;
type Sum     = <O extends Operand<string, Numeric | null>>(arg: O) => Aggregate<AliasesOf<O>, NonNullable<ValueOf<O>>, never>;
type Avg     = <O extends Operand<string, Numeric | null>>(arg: O) => Aggregate<AliasesOf<O>, Average<ValueOf<O>> | Extract<ValueOf<O>, null>, NullsOf<O>, null>;
type Extreme = <O extends Plain<string, Orderable | null>>(arg: O) => Aggregate<AliasesOf<O>, ValueOf<O>, NullsOf<O>, null>;

// a list of rows, which leaves those out that a join did
type Collect = {
  <T extends Table>(table: T): Aggregate<AliasOf<T>, RowOf<T>[], never>,
  <P extends Record<string, Operand>>(projection: P): Aggregate<AliasesOf<P[keyof P]>, { [K in keyof P]: ValueOf<P[K]> }[], never>,
};

const both = (a: Node | undefined, b: Node): Node => a ? { kind: 'logic', op: 'AND', nodes: [a, b] } : b;

const aggregate = (node: Aggregation): any => Object.defineProperty(operand(node), 'filter', {
  value: (...args: ConditionArgs) => aggregate({ ...node, filter: both(node.filter, conditionOf(args)) }),
});

const call = (fn: Fn) => (arg: Operand) => aggregate({ kind: 'call', fn, arg: arg[NODE] });

const collect: Collect = (source: Table | Record<string, Operand>) => {
  const fields = Object.entries(source).map(([key, value]): [string, Ref] => isOperand(value) && value[NODE].kind === 'ref'
    ? [key, value[NODE]]
    : u.raise(`"${key}" can't be collected, it isn't a column`));

  return aggregate({ kind: 'collect', fields, filter: isTable(source) ? presenceOf(source) : presenceOfFields(fields) });
};

const presenceOfFields = (fields: [string, Ref][]): Node | undefined => {
  const required = fields.find(([, ref]) => ref.path.length === 0 && !ref.col.nullable);

  return required && compare(operand(required[1]), 'IS NOT', null);
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// SEARCH                                                                     //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

/** The column that searchable tables keep the words of their searchable columns in, which Postgres generates. */
export const SEARCHABLE = t('searchable').text()[DEF];

export const searchableOf = (table: Table): Searchable | undefined => table[OPTIONS].searchable;

// a language is the name of a text search configuration, given as a literal
export const regconfig = (language: string): string => `'${language.replaceAll('\'', '\'\'')}'`;

const searchedOf = (table: Table, text: string): { words: Node, query: Node } => {
  const searchable = searchableOf(table) ?? u.raise(`"${table[ALIAS]}" has no searchable columns`);

  return {
    words: refOf(table[ALIAS], SEARCHABLE.name, SEARCHABLE)[NODE],
    // the text as a search engine takes it: "quoted phrases", `or`, and `-` for words to leave out
    query: { kind: 'fragment', strings: [`websearch_to_tsquery(${regconfig(searchable.language)}, `, ')'], args: [{ kind: 'value', value: text }] },
  };
};

// text without words, or only with words too common to search, e.g. "the",
// finds every row, as an empty search box would
const search = <T extends Table>(table: T, text: string): Operand<AliasOf<T>, boolean | null, never> => {
  const { words, query } = searchedOf(table, text);

  return operand({ kind: 'fragment', strings: ['numnode(', ') = 0 OR ', ' @@ ', ''], args: [query, words, query] });
};

const FLOAT = t.float()[DEF];

// how well a row matches, from 0 to 1, by how often and close together the
// words are found in it. Rows that don't match read 0, which `ts_rank()` would
// only come close to
const similarity = <T extends Table>(table: T, text: string): Operand<AliasOf<T>, number, never> => {
  const { words, query } = searchedOf(table, text);

  return operand({
    kind: 'fragment',
    strings: ['CASE WHEN ', ' @@ ', ' THEN ts_rank(', ', ', ', 32) ELSE 0 END'],
    args: [words, query, words, query],
    col: FLOAT,
  });
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// FRAGMENTS                                                                  //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

// once given a column, it reads what the column would. Like the columns it's
// made of, it reads null when a join leaves out their rows
type Typed<A extends string, N extends string> = Operand<A, unknown, N> & {
  as<P extends Props>(column: AnyColumn<P>): Operand<A, Output<P>, N>,
};

type F = <I extends unknown[]>(strings: TemplateStringsArray, ...args: I) => Typed<AliasesOf<I[number]>, NullsOf<I[number]>>;

const argOf = (arg: unknown): Node | Value => isTable(arg)   ? u.raise(`"${arg[ALIAS]}" is a table, which can't go in a fragment (its columns can)`)
                                            : isOperand(arg) ? arg[NODE]
                                            :                  { kind: 'value', value: arg };

export const f: F = (strings: TemplateStringsArray, ...args: unknown[]): any => {
  const node: Fragment = { kind: 'fragment', strings: [...strings], args: args.map(argOf) };

  return Object.defineProperty(operand(node), 'as', { value: (column: AnyColumn) => operand({ ...node, col: column[DEF] }) });
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// ORDERING                                                                   //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

export type Direction = 'ASC' | 'DESC';

export const ORDER = Symbol('orm.order');
declare const ORDERED: unique symbol;

export type Ordering<A extends string = string> = {
  readonly [ORDER]: { node: Node, direction: Direction },
  readonly [ORDERED]: A,
};

export const orderingOf = (item: Operand | Ordering): { node: Node, direction: Direction } =>
  ORDER in item ? item[ORDER] : { node: item[NODE], direction: 'ASC' };

type Order = {
  <O extends Plain>(operand: O): Ordering<AliasesOf<O>>,
  <K extends string>(key: K): Ordering<KeyAlias<K>>,
};

const order = (direction: Direction): Order => (by: Operand | string): any => ({
  [ORDER]: { node: typeof by === 'string' ? { kind: 'key', key: by } : by[NODE], direction },
});

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// API                                                                        //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const comparing: Compare = (...args: unknown[]): any => args.length === 1
  ? operand(isOperand(args[0]) ? args[0][NODE] : u.raise(`${args[0]} isn't a condition`))
  : operand(compare(...args as [Operand | string, Op, unknown]));

export const e = Object.assign(comparing, {
  and:   logic('AND'),
  or:    logic('OR'),
  asc:   order('ASC'),
  desc:  order('DESC'),
  avg:   call('AVG') as Avg,
  count: call('COUNT') as Count,
  max:   call('MAX') as Extreme,
  min:   call('MIN') as Extreme,
  sum:   call('SUM') as Sum,
  collect,
  search,
  similarity,
});

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// TRAVERSAL                                                                  //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const childrenOf = (node: Node): Node[] => {
  switch (node.kind) {
    case 'compare':  return node.rhs.kind === 'value' ? [node.lhs] : [node.lhs, node.rhs];
    case 'logic':    return node.nodes;
    case 'call':     return node.filter ? [node.arg, node.filter] : [node.arg];
    case 'collect':  return [...node.fields.map(([, ref]) => ref), ...node.filter ? [node.filter] : []];
    case 'fragment': return node.args.filter((arg): arg is Node => arg.kind !== 'value');
    default:         return [];
  }
};

// every table must be part of the query, under the alias it's referenced by
export const assertInScope = (scope: Table[], node: Node): Node => {
  if (node.kind === 'ref') {
    const table = scope.find(table => table[ALIAS] === node.alias);
    const columns = [...Object.values(table?.[DEFS] ?? { }), ...table && searchableOf(table) ? [SEARCHABLE] : []];
    if (!columns.includes(node.col)) u.raise(`"${node.alias}.${node.key}" isn't part of the query`);
  }

  childrenOf(node).forEach(child => assertInScope(scope, child));

  return node;
};

export const aggregates = (node: Node): boolean => node.kind === 'call' || node.kind === 'collect' || childrenOf(node).some(aggregates);

// whether it reads a row's values as they are, rather than aggregated
export const readsRows = (node: Node): boolean =>
  node.kind === 'ref' || (node.kind !== 'call' && node.kind !== 'collect' && childrenOf(node).some(readsRows));

// replaces keys of the projection by what they stand for
export const resolveKeys = (node: Node, resolve: (key: string) => Node): Node => {
  switch (node.kind) {
    case 'key':      return resolve(node.key);
    case 'logic':    return { ...node, nodes: node.nodes.map(child => resolveKeys(child, resolve)) };
    case 'compare':  return { ...node, lhs: resolveKeys(node.lhs, resolve), rhs: node.rhs.kind === 'value' ? node.rhs : resolveKeys(node.rhs, resolve) };
    case 'fragment': return { ...node, args: node.args.map(arg => arg.kind === 'value' ? arg : resolveKeys(arg, resolve)) };
    default:         return node;
  }
};
