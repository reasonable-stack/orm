import { type Node, type Operand, type Ref, type Table, ALIAS, NAME, NODE, isOperand, isTable, presenceOf } from './expression.js';
import { type ColumnDef, type Primitive, embed, unembed } from './column.js';
import type { Client, Codec, IDatabase, Row } from './database.js';
import { Date, DateTime, Decimal } from '@reasonable-stack/types';
import { u } from './utils.js';

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// VALUES                                                                     //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const codecOf = ({ codecs }: Client, { name, primitive }: ColumnDef): Codec =>
  codecs[primitive] ?? u.raise(`"${name}" can't be encrypted without an \`experimental.secret\`, see \`harness\``);

export const encode = (client: Client, col: ColumnDef, value: unknown): unknown => value === null || value === undefined
  ? null
  : codecOf(client, col).encode(col.primitive === 'JSON' ? embed(col, value) : value);

const decrypt = (client: Client, col: ColumnDef, value: unknown): unknown => {
  const { decode } = codecOf(client, col);

  try {
    return decode(value, col.options);
  } catch (cause) {
    throw new Error(`"${col.name}" can't be decrypted, ${(cause as Error).message}`, { cause });
  }
};

const decode = (client: Client, col: ColumnDef, value: unknown): unknown => {
  if (value === null || value === undefined) return null;
  if (col.primitive === 'ENCRYPTED') return decrypt(client, col, value);

  const decoded = codecOf(client, col).decode(value, col.options);

  return col.primitive === 'JSON' ? unembed(col, decoded) : decoded;
};

// the type of a value that isn't of a column, as far as it can be told
const primitiveOf = (value: unknown): Primitive | undefined => value instanceof DateTime   ? 'TIMESTAMP'
                                                             : value instanceof Date       ? 'DATE'
                                                             : value instanceof Decimal    ? 'DECIMAL'
                                                             : value instanceof Uint8Array ? 'BINARY'
                                                             : typeof value === 'bigint'   ? 'BIGINT'
                                                             :                               undefined;

const leafOf = (ref: Ref): ColumnDef => ref.path.at(-1) ?? ref.col;

// the column a node's values are like, if any
const columnLike = (node: Node): ColumnDef | undefined => node.kind === 'ref'                        ? leafOf(node)
                                                        : node.kind === 'fragment'                   ? node.col
                                                        : node.kind === 'call' && node.fn !== 'COUNT' ? columnLike(node.arg)
                                                        :                                               undefined;

// sums of no rows are 0
const decodeSum = (col: ColumnDef | undefined, value: any): unknown => {
  if (col?.primitive === 'BIGINT') return BigInt(value ?? 0);
  if (col?.primitive !== 'DECIMAL') return Number(value ?? 0);

  const sum = Decimal.from(value ?? 0);

  return col.options.scale === undefined ? sum : sum.round(col.options.scale);
};

const decodeAvg = (col: ColumnDef | undefined, value: any): unknown => value === null || value === undefined ? null
                                                                     : col?.primitive === 'DECIMAL'          ? Decimal.from(value)
                                                                     :                                         Number(value);

const decodeNode = (client: Client, node: Node, value: any): unknown => {
  switch (node.kind) {
    case 'ref':      return decode(client, leafOf(node), value);
    case 'fragment': return node.col ? decode(client, node.col, value) : value;
    case 'collect':  return (client.codecs.JSON.decode(value, { }) as Row[]).map(row => decodeCollected(client, node.fields, row));
    case 'call':
      switch (node.fn) {
        case 'COUNT': return Number(value);
        case 'SUM':   return decodeSum(columnLike(node.arg), value);
        case 'AVG':   return decodeAvg(columnLike(node.arg), value);
        default:      return decode(client, columnLike(node.arg)!, value);
      }
    // conditions
    default: return value === null || value === undefined ? null : client.codecs.BOOLEAN.decode(value, { });
  }
};

const decodeCollected = (client: Client, fields: [string, Ref][], row: Row): Row => Object.fromEntries(fields.map(([key, ref]) => {
  const leaf = leafOf(ref);
  const value = row[key];

  return [key, leaf.primitive === 'ENCRYPTED' && typeof value === 'string' ? decode(client, leaf, Buffer.from(value, 'base64')) : unembed(leaf, value)];
}));

// whether the database can't make sense of its values, which are encrypted
const isOpaque = (node: Node): boolean => columnLike(node)?.primitive === 'ENCRYPTED';

const nameOf = (node: Node): string => node.kind === 'ref'  ? `"${node.alias}.${node.key}"`
                                     : node.kind === 'call' ? nameOf(node.arg)
                                     :                        'A fragment';

export const assertTransparent = (node: Node): Node => isOpaque(node)
  ? u.raise(`${nameOf(node)} is encrypted, so it can only be selected, collected, counted, or compared to null`)
  : node;

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// SQL                                                                        //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

export const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

export const literal = (text: string): string => `'${text.replaceAll('\'', '\'\'')}'`;

// placeholders there's nothing for are left as they are
export const fill = (template: string, parts: Record<string, string>): string =>
  template.replace(/\{(\w{1,})\}/g, (placeholder, name: string) => parts[name] ?? placeholder);

// parameters of types postgres needs to be told of
const PARAMS: Partial<Record<Primitive, string>> = {
  JSON: '{value}::text::jsonb',
};

// turns text out of a JSON document into a value like a column's
const EXTRACT: Partial<Record<Primitive, string>> = {
  BIGINT:    '{value}::bigint',
  BINARY:    "decode({value}, 'base64')",
  BOOLEAN:   '{value}::boolean',
  DATE:      '{value}::date',
  DECIMAL:   '{value}::numeric',
  FLOAT:     '{value}::double precision',
  INTEGER:   '{value}::bigint',
  TIMESTAMP: '{value}::timestamptz',
  UUID:      '{value}::uuid',
};

// turns a column's value into what its type embeds in JSON documents
const EMBED: Partial<Record<Primitive, string>> = {
  BIGINT:    '{value}::text',
  BINARY:    "translate(encode({value}, 'base64'), E'\\n', '')",
  DECIMAL:   '{value}::text',
  ENCRYPTED: "translate(encode({value}, 'base64'), E'\\n', '')",
  TIMESTAMP: `to_char({value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
};

// renders SQL, collecting its parameters along the way
export class Sql {
  constructor(private readonly db: IDatabase,
              private readonly qualified = true,
              private readonly params: unknown[] = []) { }

  // more of the same statement, where columns are referred to by name alone
  unqualified(): Sql {
    return new Sql(this.db, false, this.params);
  }

  exec(statement: string): Promise<Row[]> {
    return this.db.exec(statement, this.params);
  }

  table(table: Table): string {
    return table[ALIAS] === table[NAME] ? quote(table[NAME]) : `${quote(table[NAME])} AS ${quote(table[ALIAS])}`;
  }

  // a value of the column's
  value(col: ColumnDef, value: unknown): string {
    return this.param(encode(this.db.client, col, value), col.primitive);
  }

  // a value of no column's, encoded by what it is
  loose(value: unknown): string {
    const primitive = primitiveOf(value);

    return primitive ? this.param(this.db.client.codecs[primitive]!.encode(value), primitive) : this.param(value);
  }

  param(value: unknown, primitive?: Primitive): string {
    this.params.push(value);
    const param = `$${this.params.length}`;

    return fill(primitive && PARAMS[primitive] || '{value}', { value: param });
  }

  append(column: string, item: unknown): string {
    const { JSON } = this.db.client.codecs;

    // a list that's null is as good as an empty one
    return `COALESCE(${column}, '[]'::jsonb) || ${this.param(JSON.encode(item), 'JSON')}`;
  }

  all(nodes: Node[]): string {
    return nodes.map(node => this.node(node)).join(' AND ');
  }

  // something to work with, as opposed to just read
  node(node: Node): string {
    return this.read(assertTransparent(node));
  }

  read(node: Node): string {
    switch (node.kind) {
      case 'ref':      return this.ref(node);
      case 'compare':  return this.compare(node);
      case 'logic':    return this.logic(node);
      case 'call':     return this.call(node);
      case 'collect':  return this.collect(node);
      case 'fragment': return this.fragment(node);
      case 'key':      return u.raise(`"${node.key}" is a key of the projection, which doesn't go here`);
    }
  }

  private ref({ alias, col, path }: Ref): string {
    const column = this.qualified ? `${quote(alias)}.${quote(col.name)}` : quote(col.name);
    if (path.length === 0) return column;

    const leaf = path.at(-1)!;
    const parents = path.slice(0, -1).map(field => ` -> ${literal(field.name)}`).join('');
    const value = `(${column}${parents} ${leaf.primitive === 'JSON' ? '->' : '->>'} ${literal(leaf.name)})`;

    return fill(EXTRACT[leaf.primitive] ?? '{value}', { value });
  }

  private compare({ lhs, op, rhs }: Extract<Node, { kind: 'compare' }>): string {
    const left = (op === 'IS' || op === 'IS NOT') && rhs.kind === 'value' && rhs.value === null ? this.read(lhs) : this.node(lhs);
    if (rhs.kind !== 'value') return `${left} ${op} ${this.node(rhs)}`;

    const col = columnLike(lhs);
    const param = (value: unknown) => col ? this.value(col, value) : this.loose(value);

    switch (op) {
      case 'IS':
      case 'IS NOT':
        return `${left} ${op} ${String(rhs.value).toUpperCase()}`;
      // an empty list isn't valid SQL, though there's still an answer to it
      case 'IN':
      case 'NOT IN':
        return (rhs.value as unknown[]).length === 0
          ? op === 'IN' ? 'FALSE' : 'TRUE'
          : `${left} ${op} (${(rhs.value as unknown[]).map(param).join(', ')})`;
      case 'BETWEEN':
      case 'NOT BETWEEN':
        return `${left} ${op} ${(rhs.value as unknown[]).map(param).join(' AND ')}`;
      default:
        return `${left} ${op} ${param(rhs.value)}`;
    }
  }

  // read as a whole, whatever SQL it has. So are the comparisons in it, which
  // are the only nodes that otherwise aren't
  private fragment({ strings, args }: Extract<Node, { kind: 'fragment' }>): string {
    const arg = (arg: (typeof args)[number]): string => arg.kind === 'value'   ? this.loose(arg.value)
                                                      : arg.kind === 'compare' ? `(${this.node(arg)})`
                                                      :                          this.node(arg);

    return `(${strings.map((text, i) => i === 0 ? text : `${arg(args[i - 1]!)}${text}`).join('')})`;
  }

  private logic({ op, nodes }: Extract<Node, { kind: 'logic' }>): string {
    if (nodes.length === 0) return op === 'AND' ? 'TRUE' : 'FALSE';

    return `(${nodes.map(node => this.node(node)).join(` ${op} `)})`;
  }

  private call({ fn, arg, filter }: Extract<Node, { kind: 'call' }>): string {
    const sql = `${fn}(${fn === 'COUNT' ? this.read(arg) : this.node(arg)})${filter ? ` FILTER (WHERE ${this.node(filter)})` : ''}`;

    return fn === 'SUM' ? `COALESCE(${sql}, 0)` : sql;
  }

  private collect({ fields, filter }: Extract<Node, { kind: 'collect' }>): string {
    const entries = fields.map(([key, ref]) => `${literal(key)}, ${this.embed(ref)}`).join(', ');

    // a JSON list with an object per row for which the filter is true
    return `COALESCE(jsonb_agg(jsonb_build_object(${entries})) FILTER (WHERE ${filter ? this.node(filter) : 'TRUE'}), '[]'::jsonb)`;
  }

  private embed(ref: Ref): string {
    return fill(EMBED[leafOf(ref).primitive] ?? '{value}', { value: this.ref(ref) });
  }
}

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// SELECTIONS                                                                 //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

// a value, read as a column of its own
export type Leaf = { kind: 'leaf', name: string, node: Node };

// an object. One that's a table's row is null when the row isn't present
type Branch = { kind: 'branch', children: [key: string, selection: Selection][], row: boolean, presence?: Leaf };

export type Selection = Leaf | Branch;

export type Selectable = Operand | Table | { [key: string]: Selectable };

const join = (path: string, key: string): string => path === '' ? key : `${path}.${key}`;

const select = (value: unknown, path: string): Selection => {
  if (isOperand(value)) return { kind: 'leaf', name: path, node: value[NODE] };
  if (typeof value !== 'object' || value === null) return u.raise(`"${path}" can't be selected, it isn't a column, an expression nor a table`);

  const children = Object.entries(value).map(([key, child]): [string, Selection] => [key, select(child, join(path, key))]);
  // the table at the root is what's queried, as opposed to part of it
  const row = path !== '' && isTable(value);
  const presence = row ? presenceOf(value) : undefined;

  return { kind: 'branch', children, row, presence: presence && { kind: 'leaf', name: path, node: presence } };
};

export const selectionOf = (value: Selectable): Selection => {
  const selection = isOperand(value) ? select(value, 'value') : select(value, '');
  const names = leavesOf(selection).map(leaf => leaf.name);
  const twice = names.find((name, i) => names.indexOf(name) !== i);

  return twice === undefined ? selection : u.raise(`"${twice}" is selected twice`);
};

export const leavesOf = (selection: Selection): Leaf[] => selection.kind === 'leaf' ? [selection] : [
  ...selection.presence ? [selection.presence] : [],
  ...selection.children.flatMap(([, child]) => leavesOf(child)),
];

export const renderLeaves = (sql: Sql, leaves: Leaf[]): string => leaves.length === 0
  // an empty list isn't valid SQL, though there still are rows to it
  ? '1'
  : leaves.map(({ name, node }) => `${sql.read(node)} AS ${quote(name)}`).join(', ');

export const read = (client: Client, selection: Selection, row: Row): unknown => {
  if (selection.kind === 'leaf') return decodeNode(client, selection.node, row[selection.name]);

  const { children, presence } = selection;
  if (presence && !read(client, presence, row)) return null;
  if (selection.row && !presence && leavesOf(selection).every(leaf => row[leaf.name] === null)) return null;

  return Object.fromEntries(children.map(([key, child]) => [key, read(client, child, row)]));
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// RETURNING                                                                  //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

export type Returning = boolean | Selectable;

export const execReturning = async (db: IDatabase, sql: Sql, statement: string, table: Table, returning: Returning): Promise<unknown> => {
  if (returning === false) return void await sql.exec(statement);

  const selection = selectionOf(returning === true ? table as unknown as Selectable : returning);
  const rows = await sql.exec(`${statement} RETURNING ${renderLeaves(sql.unqualified(), leavesOf(selection))}`);

  return rows.map(row => read(db.client, selection, row));
};
