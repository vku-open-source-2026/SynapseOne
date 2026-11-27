// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/**
 * SQL safety and identifier helpers for Synapse Warehouse.
 *
 * Queries run inside a per-tenant DuckDB database, so tenants cannot see each
 * other's tables. The remaining boundary is preventing a query from reading
 * files, extensions or writing to the warehouse. We only allow a single
 * SELECT/WITH statement and reject any DDL/DML or file-reading function.
 */
import { ColumnType, WarehouseColumn } from './types';

export const DATASET_ID_RE = /^[a-z][a-z0-9_]{1,40}$/;
export const COLUMN_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
export const COLUMN_TYPES: ColumnType[] = ['string', 'number', 'boolean', 'timestamp', 'json'];

const FORBIDDEN_SQL = new RegExp(
  String.raw`\b(` +
    [
      'attach', 'detach', 'copy', 'install', 'load', 'pragma', 'export', 'import',
      'create', 'insert', 'update', 'delete', 'drop', 'alter', 'truncate',
      'grant', 'revoke', 'call', 'set', 'reset', 'vacuum', 'checkpoint',
      'read_csv', 'read_csv_auto', 'read_parquet', 'read_json', 'read_json_auto',
      'read_ndjson', 'read_ndjson_auto', 'sqlite_scan', 'postgres_scan',
      'mysql_scan', 'iceberg_scan', 'delta_scan', 'parquet_scan', 'csv_scan',
      'json_scan', 'ndjson_scan', 'avro_scan', 'glob', 'getenv',
      'query_table', 'query', 'duckdb_', 'sniff_csv', 'parquet_metadata', 'parquet_schema',
    ].join('|') +
    String.raw`)\b`,
  'i',
);

const SQL_KEYWORDS = new Set([
  "all", "and", "any", "array", "as", "asc", "at", "between", "bigint", "bit", "blob", "bool", "boolean",
  "by", "bytea", "case", "cast", "char", "character", "collate", "cross", "cube", "current", "date", "day",
  "decimal", "desc", "distinct", "double", "else", "end", "escape", "except", "exclude", "exists", "filter",
  "first", "float", "following", "for", "from", "full", "group", "grouping", "groups", "having", "hour",
  "ilike", "in", "inner", "int", "integer", "intersect", "interval", "is", "join", "json", "last", "lateral",
  "left", "like", "limit", "list", "map", "minute", "month", "natural", "not", "null", "nulls", "numeric",
  "offset", "on", "only", "or", "order", "outer", "over", "partition", "preceding", "qualify", "range",
  "real", "recursive", "right", "rollup", "row", "rows", "second", "select", "sets", "similar", "smallint",
  "some", "struct", "table", "text", "then", "time", "timestamp", "timestamptz", "tinyint", "to", "trim",
  "try_cast", "union", "unique", "unpivot", "using", "values", "varbit", "varchar", "when", "where",
  "window", "with", "within", "year",
]);

const APPROVED_FUNCTIONS = new Set([
  "abs", "acos", "age", "any_value", "approx_count_distinct", "approx_quantile", "approx_top_k", "arg_max",
  "arg_min", "array_agg", "array_append", "array_cat", "array_contains", "array_cosine_distance",
  "array_cosine_similarity", "array_distance", "array_distinct", "array_extract", "array_filter",
  "array_has", "array_indexof", "array_inner_product", "array_length", "array_negative_inner_product",
  "array_position", "array_prepend", "array_reduce", "array_resize", "array_reverse", "array_slice",
  "array_sort", "array_to_string", "array_transform", "array_unique", "array_value", "array_where",
  "array_zip", "ascii", "asin", "atan", "atan2", "avg", "bar", "bit_and", "bit_count", "bit_length",
  "bit_or", "bit_xor", "bool_and", "bool_or", "cardinality", "ceil", "ceiling", "chr", "coalesce", "concat",
  "concat_ws", "contains", "corr", "cos", "cot", "count", "covar_pop", "covar_samp", "cume_dist",
  "current_database", "current_query", "current_schema", "damerau_levenshtein", "date_add", "date_diff",
  "date_part", "date_sub", "date_trunc", "datediff", "datepart", "datetrunc", "day", "dayname", "dayofmonth",
  "dayofweek", "dayofyear", "decode", "degrees", "dense_rank", "editdist3", "encode", "ends_with", "entropy",
  "epoch", "epoch_ms", "era", "even", "exp", "factorial", "favg", "filter", "first_value", "flatten",
  "floor", "format", "from_base64", "from_json", "fsum", "gamma", "gcd", "generate_series",
  "generate_subscripts", "gen_random_uuid", "greatest", "group_concat", "grouping", "hamming", "hash", "hex",
  "histogram", "hour", "if", "iff", "ifnull", "instr", "isinf", "isnan", "isfinite", "jaccard", "json",
  "json_array", "json_array_length", "json_contains", "json_each", "json_exists", "json_extract",
  "json_extract_path", "json_extract_path_text", "json_extract_string", "json_group_array",
  "json_group_object", "json_group_structure", "json_keys", "json_merge_patch", "json_object", "json_pretty",
  "json_quote", "json_structure", "json_transform", "json_transform_strict", "json_type", "json_valid",
  "json_value", "kahan_sum", "lag", "last_day", "last_value", "lcm", "lead", "least", "left", "len",
  "length", "levenshtein", "list", "list_agg", "list_aggregate", "list_any_value", "list_append",
  "list_concat", "list_contains", "list_cosine_distance", "list_cosine_similarity", "list_distance",
  "list_distinct", "list_dot_product", "list_extract", "list_filter", "list_grade_up", "list_has",
  "list_has_all", "list_has_any", "list_indexof", "list_inner_product", "list_intersect", "list_length",
  "list_negative_inner_product", "list_position", "list_prepend", "list_reduce", "list_reverse",
  "list_reverse_sort", "list_select", "list_slice", "list_sort", "list_transform", "list_unique",
  "list_value", "list_where", "list_zip", "ln", "log", "log10", "log2", "lower", "lpad", "ltrim",
  "make_date", "make_time", "make_timestamp", "make_timestamptz", "map", "map_concat", "map_contains",
  "map_contains_entry", "map_contains_value", "map_entries", "map_extract", "map_extract_value",
  "map_from_entries", "map_keys", "map_values", "max", "md5", "mean", "median", "microsecond", "millennium",
  "millisecond", "min", "minute", "mismatches", "mode", "month", "monthname", "nanosecond", "nextafter",
  "now", "nth", "nth_value", "ntile", "nullif", "nvl", "octet_length", "ord", "overlay", "percent_rank",
  "pi", "position", "pow", "power", "printf", "product", "quarter", "quantile", "quantile_cont",
  "quantile_disc", "radians", "random", "range", "rank", "regr_avgx", "regr_avgy", "regr_count",
  "regr_intercept", "regr_r2", "regr_slope", "regexp_extract", "regexp_extract_all", "regexp_full_match",
  "regexp_matches", "regexp_replace", "repeat", "replace", "reverse", "right", "round", "row_number",
  "row_to_json", "rpad", "rtrim", "second", "sequence", "setseed", "sha1", "sha256", "sign", "sin", "size",
  "sort", "split", "split_part", "sqrt", "starts_with", "stddev", "stddev_pop", "stddev_samp", "strftime",
  "string_agg", "string_split", "string_split_regex", "strip_accents", "strptime", "struct_extract",
  "struct_insert", "struct_keys", "struct_pack", "struct_values", "substr", "substring", "suffix", "sum",
  "sumkahan", "tan", "time_bucket", "timezone", "to_base64", "to_days", "to_hours", "to_json",
  "to_microseconds", "to_milliseconds", "to_minutes", "to_months", "to_seconds", "to_timestamp", "to_weeks",
  "to_years", "today", "transaction_timestamp", "trim", "trunc", "typeof", "ucfirst", "unicode", "unnest",
  "upper", "url_decode", "url_encode", "uuid", "uuid_extract_timestamp", "var_pop", "var_samp", "variance",
  "weekday", "weekofyear", "xor", "year", "yearweek",
]);


/** Names that must never appear as a table/function reference, even quoted,
 *  schema-qualified or without the call parentheses. */
function dangerousFunctionName(name: string): boolean {
  return name.startsWith('duckdb_') || name.startsWith('read_') || [
    'query', 'query_table', 'glob', 'getenv', 'sniff_csv', 'parquet_metadata',
    'parquet_schema', 'sqlite_scan', 'postgres_scan', 'mysql_scan',
    'iceberg_scan', 'delta_scan', 'parquet_scan', 'csv_scan', 'json_scan',
    'ndjson_scan', 'avro_scan',
  ].includes(name);
}

/** Reject every function call that is not explicitly approved. Quoted and
 *  schema-qualified calls are rejected regardless of the bare name: DuckDB
 *  resolves `"query_table"`, `main.query_table` and `"main"."duckdb_tables"`
 *  to the same dangerous builtins that the literal mask used to hide. */
function validateFunctionCalls(sql: string): void {
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '$') {
      const closeTag = sql.indexOf('$', i + 1);
      if (closeTag > i) {
        const tag = sql.slice(i, closeTag + 1);
        if (/^[A-Za-z0-9_]*$/.test(tag.slice(1, -1))) {
          const close = sql.indexOf(tag, closeTag + 1);
          if (close >= 0) { i = close + tag.length; continue; }
        }
      }
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      const contentStart = i;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { i += 2; continue; }
          break;
        }
        i++;
      }
      const content = sql.slice(contentStart, i).replace(/""/g, '"').toLowerCase();
      if (i < sql.length) i++;
      if (dangerousFunctionName(content)) {
        throw new Error(`quoted references to '${content}' are not allowed`);
      }
      while (i < sql.length && /\s/.test(sql[i])) i++;
      if (sql[i] === '(') throw new Error('quoted function names are not allowed');
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) i++;
      const name = sql.slice(start, i).toLowerCase();
      let lookahead = i;
      while (lookahead < sql.length && /\s/.test(sql[lookahead])) lookahead++;
      if (sql[lookahead] === '(') {
        let back = start;
        while (back > 0 && /\s/.test(sql[back - 1])) back--;
        if (back > 0 && sql[back - 1] === '.') {
          throw new Error(`schema-qualified function calls are not allowed: ${name}`);
        }
        if (!SQL_KEYWORDS.has(name) && !APPROVED_FUNCTIONS.has(name)) {
          throw new Error(`SQL function '${name}' is not approved`);
        }
      }
      continue;
    }
    i++;
  }
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function tableName(datasetId: string): string {
  // Dataset ids are lower-case slugs and cannot start with '_', so using the
  // id directly keeps SQL natural (`FROM city_incidents`) and cannot collide
  // with the `_datasets`/`_jobs` metadata tables.
  return datasetId;
}

export function duckType(type: ColumnType): string {
  switch (type) {
    case 'number': return 'DOUBLE';
    case 'boolean': return 'BOOLEAN';
    case 'timestamp': return 'TIMESTAMP';
    case 'json': return 'JSON';
    default: return 'VARCHAR';
  }
}

export function fromDuckType(type: string): ColumnType {
  const upper = String(type || '').toUpperCase();
  if (/^(DOUBLE|REAL|FLOAT|DECIMAL|NUMERIC|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|UBIGINT)/.test(upper)) return 'number';
  if (upper === 'BOOLEAN') return 'boolean';
  if (/TIMESTAMP|DATE|TIME/.test(upper)) return 'timestamp';
  if (upper === 'JSON') return 'json';
  return 'string';
}

export function slugifyDatasetId(value: unknown): string {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return raw;
}

export function normalizeColumns(input: unknown): WarehouseColumn[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 64) {
    throw new Error('columns must be an array of 1..64 column definitions');
  }
  const seen = new Set<string>();
  const columns: WarehouseColumn[] = [];
  for (const raw of input) {
    const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const name = String(entry.name ?? '').trim().toLowerCase();
    const type = String(entry.type ?? 'string').trim().toLowerCase() as ColumnType;
    if (!COLUMN_NAME_RE.test(name)) {
      throw new Error(`invalid column name '${name}' (lower-case letter, then letters/digits/underscore; max 63)`);
    }
    if (seen.has(name)) throw new Error(`duplicate column '${name}'`);
    if (!COLUMN_TYPES.includes(type)) {
      throw new Error(`invalid column type '${type}' (${COLUMN_TYPES.join(', ')})`);
    }
    seen.add(name);
    columns.push({ name, type });
  }
  return columns;
}

/** Blank SQL string/identifier literals so keyword checks do not reject data
 *  values such as `WHERE operation = 'delete'`. Quotes are preserved only as
 *  spaces; a mismatched quote is left for DuckDB to reject. */
function maskLiterals(sql: string): string {
  let out = '';
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch !== "'" && ch !== '"') { out += ch; continue; }
    const quote = ch;
    out += ' ';
    i++;
    while (i < sql.length) {
      if (sql[i] === quote) {
        if (sql[i + 1] === quote) { out += ' '; i += 2; continue; }
        out += ' '; break;
      }
      out += ' ';
      i++;
    }
  }
  return out;
}

/** Return a safe single-statement SELECT/WITH query, or throw a stable error. */
export function assertReadOnlySql(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('sql must be a string');
  const sql = raw.trim();
  if (!sql) throw new Error('sql is required');
  if (sql.length > 100_000) throw new Error('sql exceeds 100KB');
  const withoutTrailing = sql.replace(/;+\s*$/, '');
  const masked = maskLiterals(withoutTrailing);
  if (masked.includes(';')) throw new Error('only one SQL statement is allowed');
  if (withoutTrailing.includes('--') || withoutTrailing.includes('/*')) {
    throw new Error('SQL comments are not allowed');
  }
  if (!/^(select|with)\b/i.test(masked)) {
    throw new Error('only read-only SELECT/WITH queries are allowed');
  }
  validateFunctionCalls(withoutTrailing);
  const forbidden = masked.match(FORBIDDEN_SQL);
  if (forbidden) {
    throw new Error(`SQL contains a forbidden keyword: ${forbidden[1]}`);
  }
  if (/\bread_[a-z0-9_]*\s*\(/i.test(masked)) {
    throw new Error('file-reading functions are not allowed');
  }
  // Underscore-prefixed tables are service internals (dataset/job metadata and
  // usage rollups). Dataset ids cannot start with '_', so this cannot hide a
  // user-created table.
  if (/\b(?:from|join)\s+"?_[a-z0-9_]+"?/i.test(masked)) {
    throw new Error('internal warehouse tables are not queryable');
  }
  return withoutTrailing;
}

/** Limit a user query without trusting the caller's LIMIT clause. */
export function limitedSql(sql: string, limit: number): string {
  return `SELECT * FROM (${sql}) AS "__synapse_q" LIMIT ${Math.max(1, Math.min(limit + 1, 10001))}`;
}
