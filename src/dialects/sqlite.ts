import type { Dialect } from '../database.js';

// timestamps are kept as epoch milliseconds, and decimals as numbers: exact
// up to 15 digits, beyond which sqlite rounds them
export const dialect: Dialect = {
  name: 'sqlite',

  // LIKE already ignores the case of ASCII letters
  operators: {
    'ILIKE':     'LIKE',
    'NOT ILIKE': 'NOT LIKE',
  },

  params: {
    DECIMAL: 'CAST({value} AS NUMERIC)',
  },

  // `base64` and `unbase64` come from the client
  extract: {
    BIGINT:    'CAST({value} AS INTEGER)',
    BINARY:    'unbase64({value})',
    DECIMAL:   'CAST({value} AS NUMERIC)',
    TIMESTAMP: "CAST(ROUND(unixepoch({value}, 'subsec') * 1000) AS INTEGER)",
  },

  embed: {
    BIGINT:    'CAST({value} AS TEXT)',
    BINARY:    'base64({value})',
    BOOLEAN:   "json(CASE {value} WHEN 1 THEN 'true' WHEN 0 THEN 'false' END)",
    DECIMAL:   'CAST({value} AS TEXT)',
    JSON:      'json({value})',
    TIMESTAMP: "strftime('%Y-%m-%dT%H:%M:%fZ', {value} / 1000.0, 'unixepoch')",
  },

  collect: 'json_group_array(json_object({entries})) FILTER (WHERE {filter})',

  append: "json_insert(COALESCE({column}, '[]'), '$[#]', json({item}))",

  // the only types there are in strict tables, other than ANY
  types: {
    BIGINT:    'INTEGER',
    BINARY:    'BLOB',
    BOOLEAN:   'INTEGER',
    // only ignores the case of ASCII letters
    CITEXT:    'TEXT COLLATE NOCASE',
    DATE:      'TEXT',
    DECIMAL:   'REAL',
    FLOAT:     'REAL',
    INTEGER:   'INTEGER',
    JSON:      'TEXT',
    STRING:    'TEXT',
    TEXT:      'TEXT',
    TIMESTAMP: 'INTEGER',
    UUID:      'TEXT',
  },

  autoincrement: 'AUTOINCREMENT',

  // columns take values of any type otherwise
  tableOptions: 'STRICT',

  indexMethods: false,

  alterable: false,
};
