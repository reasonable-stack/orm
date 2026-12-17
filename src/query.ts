import { type Leaf, type Returning, type Selectable, type Selection, Sql, assertTransparent, execReturning, leavesOf, quote, read, renderLeaves, selectionOf } from './sql.js';
import { type Changes, type UntypedChanges, renderChanges } from './changes.js';
import type { Columns, Output } from './column.js';
import type { IDatabase } from './database.js';
import { assertWhole } from './insert.js';
import { u } from './utils.js';

import {
  type AliasOf,
  type ColumnsIn,
  type Condition,
  type ConditionArgs,
  type Direction,
  type Emptiable,
  type KeyAlias,
  type Node,
  type NullsOf,
  type Op,
  type Operand,
  type Ordering,
  type Plain,
  type RhsOf,
  type RowOf,
  type Table,
  type ValueFor,
  type ValueIn,
  type ValueOf,
  ALIAS,
  NAME,
  NODE,
  aggregates,
  assertInScope,
  conditionOf,
  orderingOf,
  readsRows,
  resolveKeys,
} from './expression.js';

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// TYPES                                                                      //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

// what's read under keys of its own: values, rows, or more of the same. An
// operand or a table that's out of scope isn't to be mistaken for the latter
export interface Projection<A extends string> {
  readonly [key: string]: Operand<A> | Table<string, A> | Projection<A>;
  readonly [NODE]?: never;
  readonly [NAME]?: never;
}

// a table's row: null when a join may leave it out
type RowIn<T extends Table, N extends string> = [AliasOf<T> & N] extends [never] ? RowOf<T> : RowOf<T> | null;

// a table's columns: all null when a join leaves its row out
type ColumnsRead<T extends Table, N extends string> = [AliasOf<T> & N] extends [never] ? RowOf<T> : RowOf<T> | Nulls<RowOf<T>>;

type Nulls<T> = u.expand<{ -readonly [K in keyof T]: null }>;

// unless they're grouped, there may be no rows to aggregate
type FieldRead<O, N extends string, G extends boolean> = G extends true      ? ValueIn<O, N>
                                                       : O extends Emptiable ? ValueIn<O, N> | null
                                                       :                       ValueIn<O, N>;

type Fields<P, N extends string, G extends boolean> = u.expand<{
  -readonly [K in keyof P]: P[K] extends Table   ? RowIn<P[K], N>
                          : P[K] extends Operand ? FieldRead<P[K], N, G>
                          :                        Read<P[K], N, G>;
}>;

// the alias of the table a column is read from, if a join may leave its row out
type Absent<O, N extends string> = O extends Emptiable ? never : O extends Operand ? NullsOf<O> & N : never;

type Absents<P, N extends string> = { [K in keyof P]: Absent<P[K], N> }[keyof P & string];

// the keys of columns read from a table
type KeysFrom<P, N extends string, A extends string> = {
  [K in keyof P]: [Absent<P[K], N>] extends [never] ? never : Absent<P[K], N> extends A ? K : never;
}[keyof P & string];

type IsUnion<T, U = T> = T extends unknown ? [U] extends [T] ? false : true : never;

// columns of the same table are all null when a join leaves its row out, or
// else none is because of it
type Columned<P, K extends keyof P> = true extends IsUnion<K>
  ? { -readonly [_ in keyof P as _ & K]: ValueOf<P[_]> } | Nulls<{ [_ in keyof P as _ & K]: P[_] }>
  : { -readonly [_ in keyof P as _ & K]: ValueOf<P[_]> | null };

// the above for each table, boxed so that intersecting them keeps their unions
type Boxes<P, N extends string> = { [A in Absents<P, N>]: (_: { of: Columned<P, KeysFrom<P, N, A>> }) => void }[Absents<P, N>];

type AllColumned<P, N extends string> = Boxes<P, N> extends (_: infer B extends { of: unknown }) => void ? B['of'] : never;

/** What a projection reads, where joins may leave the rows of `N` out, and `G` is whether there are groups. */
export type Read<P, N extends string = never, G extends boolean = false> = [Absents<P, N>] extends [never]
  ? Fields<P, N, G>
  : u.expand<Fields<{ [K in keyof P as Exclude<K, KeysFrom<P, N, Absents<P, N>>>]: P[K] }, N, G> & AllColumned<P, N>>;

// what a query reads: the rows of its table, unless something's selected
type Result<T extends Table, N extends string, S, G extends boolean> = [S] extends [undefined] ? ColumnsRead<T, N>
                                                                     : S extends Table         ? ColumnsRead<S, N>
                                                                     : S extends Operand       ? FieldRead<S, N, G>
                                                                     :                           Read<S, N, G>;

// the keys of what's selected, which could be any until something is
type Keys<S> = [S] extends [undefined] ? string
             : S extends Table         ? keyof ColumnsIn<S> & string
             : S extends Operand       ? never
             :                           keyof S & string;

type KeyValue<S, K extends string, N extends string, G extends boolean> =
    [S] extends [undefined]                       ? unknown
  : S extends Table<string, string, infer C extends Columns> ? K extends keyof C ? Output<C[K]> : never
  : S extends { readonly [_ in K]: infer F }      ? FieldRead<F, N, G>
  : never;

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// QUERIES                                                                    //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

type Join = { kind: 'INNER' | 'LEFT' | 'RIGHT', table: Table, on: Node };

type Query = {
  table: Table,
  joins: Join[],
  where: Node[],
  groupBy: Node[],
  having: Node[],
  orderBy: { node: Node, direction: Direction }[],
  selection?: Selection,
  limit?: number,
  offset?: number,
};

const scopeOf = ({ table, joins }: Query): Table[] => [table, ...joins.map(join => join.table)];

const listOf = <T>(value: T | T[]): T[] => Array.isArray(value) ? value : [value];

const assertCount = (value: number, name: string): number => Number.isSafeInteger(value) && value >= 0
  ? value
  : u.raise(`${name} takes a non-negative integer, got ${value}`);

const clause = (keyword: string, sql: string): string => sql === '' ? '' : ` ${keyword} ${sql}`;

/**
 * - `T` is the table that's queried;
 * - `A` are the aliases of the tables that are part of the query;
 * - `N` are those whose rows a join may leave out;
 * - `S` is what's selected, if anything;
 * - `G` is whether there are groups.
 */
class QueryBuilder<T extends Table, A extends string = AliasOf<T>, N extends string = never, S = undefined, G extends boolean = false> {
  constructor(private readonly query: Query) { }

  // // // // // // // // // // // // // // // // // // // // // // // // // //
  // TABLES                                                                  //
  // // // // // // // // // // // // // // // // // // // // // // // // // //

  /** Only rows of either table that have a match in the other. */
  innerJoin<J extends Table>(table: J, on: Condition<A | AliasOf<J>>): QueryBuilder<T, A | AliasOf<J>, N, S, G> {
    return this.joining('INNER', table, on);
  }

  /** Same as `innerJoin()`. */
  join<J extends Table>(table: J, on: Condition<A | AliasOf<J>>): QueryBuilder<T, A | AliasOf<J>, N, S, G> {
    return this.innerJoin(table, on);
  }

  /** All rows of the tables so far, whether or not they have a match in the joined one. */
  leftJoin<J extends Table>(table: J, on: Condition<A | AliasOf<J>>): QueryBuilder<T, A | AliasOf<J>, N | AliasOf<J>, S, G> {
    return this.joining('LEFT', table, on);
  }

  /** All rows of the joined table, whether or not they have a match in the ones so far. */
  rightJoin<J extends Table>(table: J, on: Condition<A | AliasOf<J>>): QueryBuilder<T, A | AliasOf<J>, A, S, G> {
    return this.joining('RIGHT', table, on);
  }

  // // // // // // // // // // // // // // // // // // // // // // // // // //
  // ROWS                                                                    //
  // // // // // // // // // // // // // // // // // // // // // // // // // //

  where<L extends Operand<A>, O extends Op>(lhs: L, op: O, rhs: RhsOf<L, O, A, N>): QueryBuilder<T, A, N, S, G>;
  where(condition: Condition<A>): QueryBuilder<T, A, N, S, G>;
  where(...args: ConditionArgs): any {
    return this.with({ where: [...this.query.where, this.scoped(conditionOf(args))] });
  }

  groupBy(by: Plain<A> | Plain<A>[]): QueryBuilder<T, A, N, S, true> {
    return this.with({ groupBy: [...this.query.groupBy, ...listOf(by).map(item => this.scoped(item[NODE]))] });
  }

  /** Takes keys of the projection as well. */
  having<L extends Operand<A>, O extends Op>(lhs: L, op: O, rhs: RhsOf<L, O, A, N>): QueryBuilder<T, A, N, S, G>;
  having<K extends Keys<S>, O extends Op>(key: K, op: O, rhs: ValueFor<KeyValue<S, K, N, G>, O>): QueryBuilder<T, A, N, S, G>;
  having(condition: Condition<A | KeyAlias<Keys<S>>>): QueryBuilder<T, A, N, S, G>;
  having(...args: ConditionArgs): any {
    return this.with({ having: [...this.query.having, this.scoped(conditionOf(args))] });
  }

  /** Ascending, unless told otherwise. Takes keys of the projection as well, e.g. `e.asc('key')`. */
  orderBy(by: Plain<A> | Ordering<A | KeyAlias<Keys<S>>> | (Plain<A> | Ordering<A | KeyAlias<Keys<S>>>)[]): QueryBuilder<T, A, N, S, G> {
    const orderBy = listOf<Operand | Ordering>(by).map(orderingOf);
    orderBy.forEach(({ node }) => this.scoped(node));

    return this.with({ orderBy: [...this.query.orderBy, ...orderBy] });
  }

  limit(n: number): QueryBuilder<T, A, N, S, G> {
    return this.with({ limit: assertCount(n, 'limit') });
  }

  offset(n: number): QueryBuilder<T, A, N, S, G> {
    return this.with({ offset: assertCount(n, 'offset') });
  }

  // // // // // // // // // // // // // // // // // // // // // // // // // //
  // COLUMNS                                                                 //
  // // // // // // // // // // // // // // // // // // // // // // // // // //

  select<P extends Table<string, A>>(table: P): QueryBuilder<T, A, N, P, G>;
  select<P extends Operand<A>>(operand: P): QueryBuilder<T, A, N, P, G>;
  select<P extends Projection<A>>(projection: P): QueryBuilder<T, A, N, P, G>;
  select(value: unknown): any {
    const selection = selectionOf(value as Selectable);
    leavesOf(selection).forEach(leaf => this.scoped(leaf.node));

    return this.with({ selection });
  }

  // // // // // // // // // // // // // // // // // // // // // // // // // //
  // READS                                                                   //
  // // // // // // // // // // // // // // // // // // // // // // // // // //

  async all(db: IDatabase): Promise<Result<T, N, S, G>[]> {
    const { selection } = this;
    const sql = new Sql(db);
    const rows = await sql.exec(this.render(sql, this.leaves()));

    return rows.map(row => read(db.client, selection, row)) as Result<T, N, S, G>[];
  }

  async one(db: IDatabase): Promise<Result<T, N, S, G> | null> {
    const [row = null] = await this.top().all(db);

    return row;
  }

  async count(db: IDatabase): Promise<number> {
    const sql = new Sql(db);
    const [row] = await sql.exec(`SELECT COUNT(*) AS "count" FROM (${this.bare(sql)}) AS "rows"`);

    return Number(row!['count']);
  }

  async exists(db: IDatabase): Promise<boolean> {
    const sql = new Sql(db);
    const rows = await sql.exec(this.top().bare(sql));

    return rows.length > 0;
  }

  // // // // // // // // // // // // // // // // // // // // // // // // // //
  // WRITES                                                                  //
  // // // // // // // // // // // // // // // // // // // // // // // // // //

  update(db: IDatabase, changes: Changes<ColumnsIn<T>> & { returning: false }): Promise<undefined>;
  update(db: IDatabase, changes: Changes<ColumnsIn<T>> & { returning?: true }): Promise<RowOf<T>[]>;
  update<P extends Table<string, AliasOf<T>>>(db: IDatabase, changes: Changes<ColumnsIn<T>> & { returning: P }): Promise<RowOf<P>[]>;
  update<P extends Projection<AliasOf<T>>>(db: IDatabase, changes: Changes<ColumnsIn<T>> & { returning: P }): Promise<Read<P>[]>;
  async update(db: IDatabase, { returning = true, ...changes }: UntypedChanges & { returning?: Returning }): Promise<any> {
    const table = this.writable('update');
    const sql = new Sql(db);
    const statement = `UPDATE ${sql.table(table)} SET ${renderChanges(sql, table, table[ALIAS], changes)}${clause('WHERE', sql.all(this.query.where))}`;

    return execReturning(db, sql, statement, table, returning);
  }

  delete(db: IDatabase, options?: { returning?: false }): Promise<undefined>;
  delete(db: IDatabase, options: { returning: true }): Promise<RowOf<T>[]>;
  delete<P extends Table<string, AliasOf<T>>>(db: IDatabase, options: { returning: P }): Promise<RowOf<P>[]>;
  delete<P extends Projection<AliasOf<T>>>(db: IDatabase, options: { returning: P }): Promise<Read<P>[]>;
  async delete(db: IDatabase, { returning = false }: { returning?: Returning } = { }): Promise<any> {
    const table = this.writable('delete');
    const sql = new Sql(db);
    const statement = `DELETE FROM ${sql.table(table)}${clause('WHERE', sql.all(this.query.where))}`;

    return execReturning(db, sql, statement, table, returning);
  }

  // // // // // // // // // // // // // // // // // // // // // // // // // //
  // PRIVATE                                                                 //
  // // // // // // // // // // // // // // // // // // // // // // // // // //

  private get selection(): Selection {
    return this.query.selection ?? selectionOf(this.query.table as unknown as Selectable);
  }

  private with(query: Partial<Query>): any {
    return new QueryBuilder({ ...this.query, ...query });
  }

  private scoped(node: Node): Node {
    return assertInScope(scopeOf(this.query), node);
  }

  private joining(kind: Join['kind'], table: Table, on: Operand): any {
    const taken = scopeOf(this.query).some(other => other[ALIAS] === table[ALIAS]);
    if (taken) u.raise(`"${table[ALIAS]}" is already part of the query, give it another alias`);

    const join = { kind, table, on: assertInScope([...scopeOf(this.query), table], on[NODE]) };

    return this.with({ joins: [...this.query.joins, join] });
  }

  private top(): this {
    return this.with({ limit: Math.min(this.query.limit ?? 1, 1) });
  }

  // postgres refuses to read a row next to an aggregate, and is better told
  // which of the rows' values it is
  private leaves(): Leaf[] {
    const leaves = leavesOf(this.selection);
    if (this.query.groupBy.length > 0 || !leaves.some(({ node }) => aggregates(node))) return leaves;

    const plain = leaves.find(({ node }) => readsRows(node));

    return plain ? u.raise(`"${plain.name}" isn't aggregated, so there must be a groupBy`) : leaves;
  }

  // what's selected under a key of the projection
  private resolve(key: string): Leaf {
    const child = this.selection.kind === 'branch' ? this.selection.children.find(([name]) => name === key)?.[1] : undefined;

    return child?.kind === 'leaf' ? child : u.raise(`"${key}" isn't a key of the projection, or isn't a value`);
  }

  // it's referred to by name, so nothing else would tell that it's encrypted
  private ordered(key: string): Leaf {
    const leaf = this.resolve(key);
    assertTransparent(leaf.node);

    return leaf;
  }

  // without what makes no difference as to how many rows there are
  private bare(sql: Sql): string {
    const leaves = this.leaves();

    return new QueryBuilder({ ...this.query, selection: this.selection, orderBy: [] })
      .render(sql, leaves.some(({ node }) => aggregates(node)) ? leaves : []);
  }

  private render(sql: Sql, leaves: Leaf[]): string {
    const { table, joins, where, groupBy, having, orderBy, limit, offset } = this.query;

    const order = ({ node, direction }: Query['orderBy'][number]) =>
      `${node.kind === 'key' ? quote(this.ordered(node.key).name) : sql.node(node)} ${direction}`;

    return `SELECT ${renderLeaves(sql, leaves)} FROM ${sql.table(table)}`
      + joins.map(join => ` ${join.kind} JOIN ${sql.table(join.table)} ON ${sql.node(join.on)}`).join('')
      + clause('WHERE', sql.all(where))
      + clause('GROUP BY', groupBy.map(node => sql.node(node)).join(', '))
      + clause('HAVING', sql.all(having.map(node => resolveKeys(node, key => this.resolve(key).node))))
      + clause('ORDER BY', orderBy.map(order).join(', '))
      + clause('LIMIT', limit === undefined ? '' : String(limit))
      + clause('OFFSET', offset === undefined ? '' : String(offset));
  }

  // an update or delete takes little else than a where. Better refuse the rest
  // than write to more rows than it seems
  private writable(operation: string): Table {
    const { table, joins, groupBy, having, orderBy, selection, limit, offset } = this.query;
    const plain = [...joins, ...groupBy, ...having, ...orderBy].length === 0 && !selection && limit === undefined && offset === undefined;

    return plain ? assertWhole(table) : u.raise(`Cannot ${operation} a query that does anything other than \`where\``);
  }
}

export const from = <T extends Table>(table: T): QueryBuilder<T> =>
  new QueryBuilder({ table, joins: [], where: [], groupBy: [], having: [], orderBy: [] });
