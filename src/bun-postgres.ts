import { SQL, type TransactionSQL } from 'bun';
import * as dt from '@reasonable-stack/types';
import type { Codec, Column, Dialect, IDatabase, ILogger, Primitive, Row } from './core.js';

const TYPES: Record<Primitive, (col: Column) => string> = {
  BIGINT:    () => 'BIGINT',
  BINARY:    () => 'BYTEA',
  BOOLEAN:   () => 'BOOLEAN',
  DATE:      () => 'DATE',
  DECIMAL:   ({ precision, scale }) => `NUMERIC(${precision}, ${scale})`,
  FLOAT:     () => 'DOUBLE PRECISION',
  INTEGER:   () => 'BIGINT',
  JSON:      () => 'JSONB',
  STRING:    ({ length = 255, caseInsensitive }) => caseInsensitive ? 'CITEXT' : `VARCHAR(${length})`,
  TEXT:      () => 'TEXT',
  TIMESTAMP: () => 'TIMESTAMPTZ',
  UUID:      () => 'UUID',
  VECTOR:    ({ dimensions }) => `VECTOR(${dimensions})`,
};

const identity = <T>() => ({
  encode: (value: T) => value,
  decode: (value: T) => value,
});

// Bun.SQL reads bigints (BIGINT columns, COUNT and SUM) and NUMERICs as
// strings, which keeps decimals exact
const decimal: Codec = {
  encode: (value: dt.Decimal | number | string) => dt.Decimal.from(value).toString(),
  decode: (value: string | number) => dt.Decimal.from(value),
};

const numeric: Codec = {
  encode: (value: number) => value,
  decode: (value: string | number) => Number(value),
};

// `#>>` reads text, so fields of other types are cast back to theirs
const CASTS: Partial<Record<Primitive, string>> = {
  BIGINT:   'BIGINT',
  BOOLEAN:  'BOOLEAN',
  DECIMAL:  'NUMERIC',
  FLOAT:    'DOUBLE PRECISION',
  INTEGER:  'DOUBLE PRECISION',
};

const jsonPath = (path: string[]) => `'{${path.map(key => `"${key.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\'', '\'\'')}"`).join(',')}}'`;

const json = (sql: string, path: string[], primitive: Primitive) => {
  if (primitive === 'JSON') return `${sql} #> ${jsonPath(path)}`;

  const text = `${sql} #>> ${jsonPath(path)}`;
  return CASTS[primitive] ? `(${text})::${CASTS[primitive]}` : text;
};

const literal = (str: string) => `'${str.replaceAll('\'', '\'\'')}'`;

// how columns read inside a JSON document: bigints, decimals and binaries as
// strings, which JSON can't hold (exactly) otherwise, and timestamps as epoch
// milliseconds, rather than postgres' own (microsecond) ISO 8601 strings
const jsonOf = (sql: string, primitive: Primitive) => {
  if (primitive === 'BIGINT' || primitive === 'DECIMAL') return `(${sql})::TEXT`;
  if (primitive === 'TIMESTAMP') return `floor(extract(epoch FROM ${sql}) * 1000)::BIGINT`;
  if (primitive === 'BINARY') return `encode(${sql}, 'hex')`;
  return sql;
};

// Bun.SQL sends objects and arrays as JSON, and reads JSONB already parsed
const dialect: Dialect = {
  name: 'postgres',
  placeholder: (index) => `$${index}`,
  type: (col) => TYPES[col.primitive](col),
  autoIncrement: () => 'GENERATED ALWAYS AS IDENTITY',
  json,
  operators: {},
  // `i` picks the case-insensitive operator, and flags that only change how
  // a match is repeated or reported don't matter (`y` would anchor it)
  match: (sql, pattern, regex) => {
    const unsupported = regex.flags.replace(/[dgiu]/g, '');
    if (unsupported) throw new Error(`postgres has no equivalent for the "${unsupported}" flags of ${regex}`);
    return `${sql} ${regex.flags.includes('i') ? '~*' : '~'} ${pattern}`;
  },
  jsonOf,
  collect: (entries, filter) => {
    const object = `jsonb_build_object(${entries.map(([key, sql]) => `${literal(key)}, ${sql}`).join(', ')})`;
    return `COALESCE(jsonb_agg(${object})${filter ? ` FILTER (WHERE ${filter})` : ''}, '[]'::JSONB)`;
  },
  codecs: {
    BIGINT:    { encode: (value: bigint) => value, decode: (value: string | bigint) => BigInt(value) },
    BINARY:    { encode: (value: Uint8Array) => value, decode: (value: Uint8Array) => new Uint8Array(value) },
    BOOLEAN:   identity<boolean>(),
    DATE:      { encode: (value: dt.Date) => value.toISOString(), decode: (value: Date | string) => dt.Date.parse(value instanceof Date ? value.toISOString().slice(0, 10) : value) },
    DECIMAL:   decimal,
    FLOAT:     numeric,
    INTEGER:   numeric,
    JSON:      identity<unknown>(),
    STRING:    identity<string>(),
    TEXT:      identity<string>(),
    TIMESTAMP: { encode: (value: dt.DateTime) => value.toISOString(), decode: (value: Date | string) => dt.DateTime.parse(new Date(value).getTime()) },
    UUID:      identity<string>(),
    // pgvector reads and writes vectors as text, e.g. `[1,2,3]`
    VECTOR:    { encode: (value: number[]) => JSON.stringify(value), decode: (value: string) => JSON.parse(value) },
  },
};

class BunPostgres implements IDatabase {
  readonly dialect = dialect;

  constructor(private readonly sql: SQL,
              readonly loggers: ILogger[] = [],
              private readonly inTransaction = false) { }

  async execute(sql: string, params: unknown[]) {
    return await this.sql.unsafe<Row[]>(sql, params);
  }

  async close() {
    await this.sql.close();
  }

  // nested transactions are savepoints of the outer one
  async transaction<T>(fn: (tx: IDatabase) => Promise<T>): Promise<T> {
    const callback = (tx: SQL): Promise<T> => fn(new BunPostgres(tx, this.loggers, true));
    const result = this.inTransaction
      ? (this.sql as TransactionSQL).savepoint(callback)
      : this.sql.begin(callback);

    return await result as T;
  }
}

const connect = (url: string, { loggers = [] }: { loggers?: ILogger[] } = {}) => new BunPostgres(new SQL(url), loggers);

export {
  connect,
  dialect,
};
