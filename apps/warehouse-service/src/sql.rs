// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
//! SQL safety and identifier helpers.
//!
//! Queries run inside a per-tenant DuckDB database, so tenants cannot see each
//! other's tables. The remaining boundary is preventing a query from reading
//! files, extensions or writing to the warehouse. Only a single SELECT/WITH
//! statement is allowed; DDL/DML, file readers and internal tables are rejected.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;

use crate::types::{WarehouseColumn, COLUMN_TYPES};
use crate::util::js_string;

const FORBIDDEN_KEYWORDS: &[&str] = &[
    "attach",
    "detach",
    "copy",
    "install",
    "load",
    "pragma",
    "export",
    "import",
    "create",
    "insert",
    "update",
    "delete",
    "drop",
    "alter",
    "truncate",
    "grant",
    "revoke",
    "call",
    "set",
    "reset",
    "vacuum",
    "checkpoint",
    "read_csv",
    "read_csv_auto",
    "read_parquet",
    "read_json",
    "read_json_auto",
    "read_ndjson",
    "read_ndjson_auto",
    "sqlite_scan",
    "postgres_scan",
    "mysql_scan",
    "iceberg_scan",
    "delta_scan",
    "parquet_scan",
    "csv_scan",
    "json_scan",
    "ndjson_scan",
    "avro_scan",
    "glob",
    "getenv",
    "query_table",
    "query",
    "duckdb_",
    "sniff_csv",
    "parquet_metadata",
    "parquet_schema",
];

/// SQL keywords/type names that may be followed by `(` without being a
/// function call (casts, grouping constructs, subquery predicates, …).
const SQL_KEYWORDS: &[&str] = &[
    "all",
    "and",
    "any",
    "array",
    "as",
    "asc",
    "at",
    "between",
    "bigint",
    "bit",
    "blob",
    "bool",
    "boolean",
    "by",
    "bytea",
    "case",
    "cast",
    "char",
    "character",
    "collate",
    "cross",
    "cube",
    "current",
    "date",
    "day",
    "decimal",
    "desc",
    "distinct",
    "double",
    "else",
    "end",
    "escape",
    "except",
    "exclude",
    "exists",
    "filter",
    "first",
    "float",
    "following",
    "for",
    "from",
    "full",
    "group",
    "grouping",
    "groups",
    "having",
    "hour",
    "ilike",
    "in",
    "inner",
    "int",
    "integer",
    "intersect",
    "interval",
    "is",
    "join",
    "json",
    "last",
    "lateral",
    "left",
    "like",
    "limit",
    "list",
    "map",
    "minute",
    "month",
    "natural",
    "not",
    "null",
    "nulls",
    "numeric",
    "offset",
    "on",
    "only",
    "or",
    "order",
    "outer",
    "over",
    "partition",
    "preceding",
    "qualify",
    "range",
    "real",
    "recursive",
    "right",
    "rollup",
    "row",
    "rows",
    "second",
    "select",
    "sets",
    "similar",
    "smallint",
    "some",
    "struct",
    "table",
    "text",
    "then",
    "time",
    "timestamp",
    "timestamptz",
    "tinyint",
    "to",
    "trim",
    "try_cast",
    "union",
    "unique",
    "unpivot",
    "using",
    "values",
    "varbit",
    "varchar",
    "when",
    "where",
    "window",
    "with",
    "within",
    "year",
];

/// Approved scalar/aggregate/window and safe table functions. Anything else —
/// including quoted or schema-qualified spellings — is rejected. File readers,
/// table metadata helpers (`query_table`, `duckdb_*`), extension loaders and
/// scan functions are intentionally absent.
const APPROVED_FUNCTIONS: &[&str] = &[
    "abs",
    "acos",
    "age",
    "any_value",
    "approx_count_distinct",
    "approx_quantile",
    "approx_top_k",
    "arg_max",
    "arg_min",
    "array_agg",
    "array_append",
    "array_cat",
    "array_contains",
    "array_cosine_distance",
    "array_cosine_similarity",
    "array_distance",
    "array_distinct",
    "array_extract",
    "array_filter",
    "array_has",
    "array_indexof",
    "array_inner_product",
    "array_length",
    "array_negative_inner_product",
    "array_position",
    "array_prepend",
    "array_reduce",
    "array_resize",
    "array_reverse",
    "array_slice",
    "array_sort",
    "array_to_string",
    "array_transform",
    "array_unique",
    "array_value",
    "array_where",
    "array_zip",
    "ascii",
    "asin",
    "atan",
    "atan2",
    "avg",
    "bar",
    "bit_and",
    "bit_count",
    "bit_length",
    "bit_or",
    "bit_xor",
    "bool_and",
    "bool_or",
    "cardinality",
    "ceil",
    "ceiling",
    "chr",
    "coalesce",
    "concat",
    "concat_ws",
    "contains",
    "corr",
    "cos",
    "cot",
    "count",
    "covar_pop",
    "covar_samp",
    "cume_dist",
    "current_database",
    "current_query",
    "current_schema",
    "damerau_levenshtein",
    "date_add",
    "date_diff",
    "date_part",
    "date_sub",
    "date_trunc",
    "datediff",
    "datepart",
    "datetrunc",
    "day",
    "dayname",
    "dayofmonth",
    "dayofweek",
    "dayofyear",
    "decode",
    "degrees",
    "dense_rank",
    "editdist3",
    "encode",
    "ends_with",
    "entropy",
    "epoch",
    "epoch_ms",
    "era",
    "even",
    "exp",
    "factorial",
    "favg",
    "filter",
    "first_value",
    "flatten",
    "floor",
    "format",
    "from_base64",
    "from_json",
    "fsum",
    "gamma",
    "gcd",
    "generate_series",
    "generate_subscripts",
    "gen_random_uuid",
    "greatest",
    "group_concat",
    "grouping",
    "hamming",
    "hash",
    "hex",
    "histogram",
    "hour",
    "if",
    "iff",
    "ifnull",
    "instr",
    "isinf",
    "isnan",
    "isfinite",
    "jaccard",
    "json",
    "json_array",
    "json_array_length",
    "json_contains",
    "json_each",
    "json_exists",
    "json_extract",
    "json_extract_path",
    "json_extract_path_text",
    "json_extract_string",
    "json_group_array",
    "json_group_object",
    "json_group_structure",
    "json_keys",
    "json_merge_patch",
    "json_object",
    "json_pretty",
    "json_quote",
    "json_structure",
    "json_transform",
    "json_transform_strict",
    "json_type",
    "json_valid",
    "json_value",
    "kahan_sum",
    "lag",
    "last_day",
    "last_value",
    "lcm",
    "lead",
    "least",
    "left",
    "len",
    "length",
    "levenshtein",
    "list",
    "list_agg",
    "list_aggregate",
    "list_any_value",
    "list_append",
    "list_concat",
    "list_contains",
    "list_cosine_distance",
    "list_cosine_similarity",
    "list_distance",
    "list_distinct",
    "list_dot_product",
    "list_extract",
    "list_filter",
    "list_grade_up",
    "list_has",
    "list_has_all",
    "list_has_any",
    "list_indexof",
    "list_inner_product",
    "list_intersect",
    "list_length",
    "list_negative_inner_product",
    "list_position",
    "list_prepend",
    "list_reduce",
    "list_reverse",
    "list_reverse_sort",
    "list_select",
    "list_slice",
    "list_sort",
    "list_transform",
    "list_unique",
    "list_value",
    "list_where",
    "list_zip",
    "ln",
    "log",
    "log10",
    "log2",
    "lower",
    "lpad",
    "ltrim",
    "make_date",
    "make_time",
    "make_timestamp",
    "make_timestamptz",
    "map",
    "map_concat",
    "map_contains",
    "map_contains_entry",
    "map_contains_value",
    "map_entries",
    "map_extract",
    "map_extract_value",
    "map_from_entries",
    "map_keys",
    "map_values",
    "max",
    "md5",
    "mean",
    "median",
    "microsecond",
    "millennium",
    "millisecond",
    "min",
    "minute",
    "mismatches",
    "mode",
    "month",
    "monthname",
    "nanosecond",
    "nextafter",
    "now",
    "nth",
    "nth_value",
    "ntile",
    "nullif",
    "nvl",
    "octet_length",
    "ord",
    "overlay",
    "percent_rank",
    "pi",
    "position",
    "pow",
    "power",
    "printf",
    "product",
    "quarter",
    "quantile",
    "quantile_cont",
    "quantile_disc",
    "radians",
    "random",
    "range",
    "rank",
    "regr_avgx",
    "regr_avgy",
    "regr_count",
    "regr_intercept",
    "regr_r2",
    "regr_slope",
    "regexp_extract",
    "regexp_extract_all",
    "regexp_full_match",
    "regexp_matches",
    "regexp_replace",
    "repeat",
    "replace",
    "reverse",
    "right",
    "round",
    "row_number",
    "row_to_json",
    "rpad",
    "rtrim",
    "second",
    "sequence",
    "setseed",
    "sha1",
    "sha256",
    "sign",
    "sin",
    "size",
    "sort",
    "split",
    "split_part",
    "sqrt",
    "starts_with",
    "stddev",
    "stddev_pop",
    "stddev_samp",
    "strftime",
    "string_agg",
    "string_split",
    "string_split_regex",
    "strip_accents",
    "strptime",
    "struct_extract",
    "struct_insert",
    "struct_keys",
    "struct_pack",
    "struct_values",
    "substr",
    "substring",
    "suffix",
    "sum",
    "sumkahan",
    "tan",
    "time_bucket",
    "timezone",
    "to_base64",
    "to_days",
    "to_hours",
    "to_json",
    "to_microseconds",
    "to_milliseconds",
    "to_minutes",
    "to_months",
    "to_seconds",
    "to_timestamp",
    "to_weeks",
    "to_years",
    "today",
    "transaction_timestamp",
    "trim",
    "trunc",
    "typeof",
    "ucfirst",
    "unicode",
    "unnest",
    "upper",
    "url_decode",
    "url_encode",
    "uuid",
    "uuid_extract_timestamp",
    "var_pop",
    "var_samp",
    "variance",
    "weekday",
    "weekofyear",
    "xor",
    "year",
    "yearweek",
];

fn keyword_or_type(name: &str) -> bool {
    SQL_KEYWORDS.contains(&name)
}

fn approved_function(name: &str) -> bool {
    APPROVED_FUNCTIONS.contains(&name)
}

/// Names that must never appear as a table/function reference, even quoted,
/// schema-qualified or without the call parentheses.
fn dangerous_function_name(name: &str) -> bool {
    name.starts_with("duckdb_")
        || name.starts_with("read_")
        || matches!(
            name,
            "query"
                | "query_table"
                | "glob"
                | "getenv"
                | "sniff_csv"
                | "parquet_metadata"
                | "parquet_schema"
                | "sqlite_scan"
                | "postgres_scan"
                | "mysql_scan"
                | "iceberg_scan"
                | "delta_scan"
                | "parquet_scan"
                | "csv_scan"
                | "json_scan"
                | "ndjson_scan"
                | "avro_scan"
        )
}

fn ident_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_'
}

fn ident_continue(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$'
}

/// Reject every function call that is not explicitly approved. Quoted and
/// schema-qualified calls are rejected regardless of the bare name: DuckDB
/// resolves `"query_table"`, `main.query_table` and `"main"."duckdb_tables"`
/// to the same dangerous builtins that the literal mask used to hide.
fn validate_function_calls(sql: &str) -> Result<(), String> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut index = 0;
    while index < len {
        let byte = bytes[index];
        if byte == b'\'' {
            // Single-quoted string literal; '' is an escaped quote.
            index += 1;
            while index < len {
                if bytes[index] == b'\'' {
                    if bytes.get(index + 1) == Some(&b'\'') {
                        index += 2;
                        continue;
                    }
                    index += 1;
                    break;
                }
                index += 1;
            }
            continue;
        }
        if byte == b'$' {
            // Dollar-quoted string literal: $tag$ ... $tag$.
            if let Some(tag_end) = sql[index + 1..].find('$').map(|offset| index + 1 + offset) {
                let tag = &sql[index..=tag_end];
                if tag[1..tag.len() - 1]
                    .bytes()
                    .all(|value| value.is_ascii_alphanumeric() || value == b'_')
                {
                    if let Some(close) = sql[tag_end + 1..].find(tag) {
                        index = tag_end + 1 + close + tag.len();
                        continue;
                    }
                }
            }
            index += 1;
            continue;
        }
        if byte == b'"' {
            // Quoted identifier. Function names must never be quoted.
            index += 1;
            let content_start = index;
            while index < len {
                if bytes[index] == b'"' {
                    if bytes.get(index + 1) == Some(&b'"') {
                        index += 2;
                        continue;
                    }
                    break;
                }
                index += 1;
            }
            let content_end = index.min(len);
            let content = sql[content_start..content_end]
                .replace("\"\"", "\"")
                .to_ascii_lowercase();
            if index < len && bytes[index] == b'"' {
                index += 1;
            }
            if dangerous_function_name(&content) {
                return Err(format!("quoted references to '{content}' are not allowed"));
            }
            let mut lookahead = index;
            while lookahead < len && bytes[lookahead].is_ascii_whitespace() {
                lookahead += 1;
            }
            if lookahead < len && bytes[lookahead] == b'(' {
                return Err("quoted function names are not allowed".into());
            }
            continue;
        }
        if ident_start(byte) {
            let start = index;
            index += 1;
            while index < len && ident_continue(bytes[index]) {
                index += 1;
            }
            let name = sql[start..index].to_ascii_lowercase();
            let mut lookahead = index;
            while lookahead < len && bytes[lookahead].is_ascii_whitespace() {
                lookahead += 1;
            }
            if lookahead < len && bytes[lookahead] == b'(' {
                let mut back = start;
                while back > 0 && bytes[back - 1].is_ascii_whitespace() {
                    back -= 1;
                }
                if back > 0 && bytes[back - 1] == b'.' {
                    return Err(format!(
                        "schema-qualified function calls are not allowed: {name}"
                    ));
                }
                if !keyword_or_type(&name) && !approved_function(&name) {
                    return Err(format!("SQL function '{name}' is not approved"));
                }
            }
            continue;
        }
        index += 1;
    }
    Ok(())
}

fn dataset_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z][a-z0-9_]{1,40}$").unwrap())
}

fn column_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z][a-z0-9_]{0,62}$").unwrap())
}

fn forbidden_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(&format!(r"(?i)\b({})\b", FORBIDDEN_KEYWORDS.join("|"))).unwrap())
}

fn read_function_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\bread_[a-z0-9_]*\s*\(").unwrap())
}

fn internal_table_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    // Match `_datasets` and schema-qualified spellings such as `main._datasets`
    // or `"main"."_datasets"`. Dataset ids cannot start with `_`, so this only
    // targets service metadata.
    RE.get_or_init(|| {
        Regex::new(r#"(?i)\b(?:from|join)\s+(?:(?:"?[a-z0-9_]+"?)\s*\.\s*)?"?_[a-z0-9_]+"?"#)
            .unwrap()
    })
}

fn literal_table_scan_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    // DuckDB replacement scans accept a quoted path as a table name:
    //   SELECT * FROM '/etc/passwd'
    //   SELECT * FROM 'data/*.parquet'
    // Reject the shape before literal masking can hide it.
    RE.get_or_init(|| Regex::new(r#"(?i)\b(?:from|join)\s*'"#).unwrap())
}

pub fn is_valid_dataset_id(id: &str) -> bool {
    dataset_id_re().is_match(id)
}

pub fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Dataset ids are lower-case slugs and cannot start with `_`, so using the id
/// directly keeps SQL natural and cannot collide with the metadata tables.
pub fn table_name(dataset_id: &str) -> String {
    dataset_id.to_string()
}

pub fn duck_type(column_type: &str) -> &'static str {
    match column_type {
        "number" => "DOUBLE",
        "boolean" => "BOOLEAN",
        "timestamp" => "TIMESTAMP",
        "json" => "JSON",
        _ => "VARCHAR",
    }
}

pub fn from_duck_type(column_type: &str) -> String {
    let upper = column_type.to_uppercase();
    if [
        "DOUBLE", "REAL", "FLOAT", "DECIMAL", "NUMERIC", "INTEGER", "BIGINT", "SMALLINT",
        "TINYINT", "HUGEINT", "UBIGINT",
    ]
    .iter()
    .any(|prefix| upper.starts_with(prefix))
    {
        return "number".into();
    }
    if upper == "BOOLEAN" {
        return "boolean".into();
    }
    if upper.contains("TIMESTAMP") || upper.contains("DATE") || upper.contains("TIME") {
        return "timestamp".into();
    }
    if upper == "JSON" {
        return "json".into();
    }
    "string".into()
}

pub fn slugify_dataset_id(value: Option<&Value>) -> String {
    let lowered = js_string(value).trim().to_lowercase();
    let mut out = String::with_capacity(lowered.len());
    let mut previous_underscore = false;
    for ch in lowered.chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            out.push(ch);
            previous_underscore = false;
        } else if !previous_underscore {
            out.push('_');
            previous_underscore = true;
        }
    }
    out.trim_matches('_').chars().take(40).collect()
}

/// Validate and normalise `columns` from a request body.
pub fn normalize_columns(input: Option<&Value>) -> Result<Vec<WarehouseColumn>, String> {
    let Some(Value::Array(items)) = input else {
        return Err("columns must be an array of 1..64 column definitions".into());
    };
    if items.is_empty() || items.len() > 64 {
        return Err("columns must be an array of 1..64 column definitions".into());
    }
    let mut seen = std::collections::HashSet::new();
    let mut columns = Vec::with_capacity(items.len());
    for raw in items {
        let entry = raw.as_object();
        let name = js_string(entry.and_then(|entry| entry.get("name")))
            .trim()
            .to_lowercase();
        let column_type = {
            let raw_type = match entry.and_then(|entry| entry.get("type")) {
                Some(value) if !value.is_null() => value.clone(),
                _ => Value::String("string".into()),
            };
            js_string(Some(&raw_type)).trim().to_lowercase()
        };
        if !column_name_re().is_match(&name) {
            return Err(format!(
                "invalid column name '{name}' (lower-case letter, then letters/digits/underscore; max 63)"
            ));
        }
        if !seen.insert(name.clone()) {
            return Err(format!("duplicate column '{name}'"));
        }
        if !COLUMN_TYPES.contains(&column_type.as_str()) {
            return Err(format!(
                "invalid column type '{column_type}' ({})",
                COLUMN_TYPES.join(", ")
            ));
        }
        columns.push(WarehouseColumn { name, column_type });
    }
    Ok(columns)
}

/// Blank SQL string/identifier literals so keyword checks do not reject data
/// values such as `WHERE operation = 'delete'`.
fn mask_literals(sql: &str) -> String {
    let chars = sql.chars().collect::<Vec<_>>();
    let mut out = String::with_capacity(sql.len());
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        if ch != '\'' && ch != '"' {
            out.push(ch);
            index += 1;
            continue;
        }
        let quote = ch;
        out.push(' ');
        index += 1;
        while index < chars.len() {
            if chars[index] == quote {
                if chars.get(index + 1) == Some(&quote) {
                    out.push(' ');
                    index += 2;
                    continue;
                }
                out.push(' ');
                index += 1;
                break;
            }
            out.push(' ');
            index += 1;
        }
    }
    out
}

/// Return a safe single-statement SELECT/WITH query, or a stable error string.
pub fn assert_read_only_sql(raw: Option<&Value>) -> Result<String, String> {
    let Some(Value::String(raw)) = raw else {
        return Err("sql must be a string".into());
    };
    let sql = raw.trim();
    if sql.is_empty() {
        return Err("sql is required".into());
    }
    if sql.chars().count() > 100_000 {
        return Err("sql exceeds 100KB".into());
    }
    let without_trailing = sql.trim_end_matches(';').trim_end();
    let without_trailing = without_trailing.to_string();
    if literal_table_scan_re().is_match(&without_trailing) {
        return Err("table scans from quoted paths are not allowed".into());
    }
    // Double-quoted schema/table spellings are blanked by mask_literals, so
    // check the raw statement too. This is intentionally conservative.
    if internal_table_re().is_match(&without_trailing) {
        return Err("internal warehouse tables are not queryable".into());
    }
    let masked = mask_literals(&without_trailing);
    if masked.contains(';') {
        return Err("only one SQL statement is allowed".into());
    }
    if without_trailing.contains("--") || without_trailing.contains("/*") {
        return Err("SQL comments are not allowed".into());
    }
    let start_re = Regex::new(r"(?i)^(select|with)\b").unwrap();
    if !start_re.is_match(&masked) {
        return Err("only read-only SELECT/WITH queries are allowed".into());
    }
    validate_function_calls(&without_trailing)?;
    if let Some(captures) = forbidden_re().captures(&masked) {
        let keyword = captures
            .get(1)
            .map(|value| value.as_str())
            .unwrap_or_default();
        return Err(format!("SQL contains a forbidden keyword: {keyword}"));
    }
    if read_function_re().is_match(&masked) {
        return Err("file-reading functions are not allowed".into());
    }
    // Underscore-prefixed tables are service internals (dataset/job metadata
    // and usage rollups). Dataset ids cannot start with `_`.
    if internal_table_re().is_match(&masked) {
        return Err("internal warehouse tables are not queryable".into());
    }
    Ok(without_trailing)
}

/// Limit a user query without trusting the caller's LIMIT clause.
pub fn limited_sql(sql: &str, limit: i64) -> String {
    format!(
        "SELECT * FROM ({sql}) AS \"__synapse_q\" LIMIT {}",
        (limit + 1).clamp(1, 10_001)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_read_only_queries_and_literals() {
        assert_eq!(
            assert_read_only_sql(Some(&json!("SELECT 'delete' AS word, 1 AS n"))).unwrap(),
            "SELECT 'delete' AS word, 1 AS n"
        );
        assert_eq!(
            assert_read_only_sql(Some(&json!("WITH x AS (SELECT 1) SELECT * FROM x"))).unwrap(),
            "WITH x AS (SELECT 1) SELECT * FROM x"
        );
        assert_eq!(
            assert_read_only_sql(Some(&json!("SELECT ';' AS s"))).unwrap(),
            "SELECT ';' AS s"
        );
    }

    #[test]
    fn rejects_writes_files_and_internal_tables() {
        for sql in [
            "DROP TABLE city_incidents",
            "DELETE FROM city_incidents",
            "SELECT * FROM read_csv('/etc/passwd')",
            "SELECT * FROM '/etc/passwd'",
            "SELECT * FROM 'data/events.parquet'",
            "SELECT 1; DELETE FROM city_incidents",
            "-- comment\nSELECT 1",
            "SELECT * FROM _usage_hourly",
            "SELECT * FROM _datasets",
            "SELECT * FROM main._datasets",
            "SELECT * FROM \"main\".\"_datasets\"",
            "SELECT * FROM query_table('_usage_hourly')",
            "SELECT * FROM query('SELECT * FROM _datasets')",
            "SELECT * FROM sniff_csv('/etc/passwd')",
        ] {
            assert!(assert_read_only_sql(Some(&json!(sql))).is_err(), "{sql}");
        }
    }

    #[test]
    fn rejects_quoted_and_schema_qualified_table_functions() {
        for sql in [
            "SELECT * FROM \"query_table\"('_usage_hourly')",
            "SELECT * FROM \"duckdb_tables\"()",
            "SELECT * FROM \"read_csv\"('/etc/passwd')",
            "SELECT * FROM \"duckdb_tables\"",
            "SELECT * FROM \"main\".\"duckdb_views\"",
            "SELECT * FROM \"QUERY_TABLE\"('_datasets')",
            "SELECT * FROM main.\"query_table\"('_datasets')",
            "SELECT * FROM main.query_table('_datasets')",
            "SELECT * FROM MAIN.QUERY_TABLE('_datasets')",
            "SELECT * FROM main . query_table ('_datasets')",
            "SELECT * FROM \"main\".\"query_table\"('_datasets')",
            "SELECT * FROM \"main\".\"duckdb_tables\"()",
            "SELECT * FROM READ_CSV('/etc/passwd')",
            "SELECT * FROM parquet_metadata('/tmp/x.parquet')",
            "SELECT * FROM \"parquet_schema\"('/tmp/x.parquet')",
            "SELECT * FROM unknown_table_function(1)",
        ] {
            assert!(
                assert_read_only_sql(Some(&json!(sql))).is_err(),
                "{sql} must be rejected"
            );
        }
    }

    #[test]
    fn permits_approved_scalar_aggregate_and_table_functions() {
        for sql in [
            "SELECT date_trunc('day', ts) AS day, count(*) AS n, avg(severity) AS s FROM city_incidents GROUP BY 1",
            "SELECT coalesce(city, 'unknown'), json_extract_string(doc, '$.a') FROM city_incidents",
            "SELECT CAST(severity AS VARCHAR(10)), round(avg(severity), 2) FROM city_incidents",
            "SELECT count(*) FILTER (WHERE severity > 1) OVER (PARTITION BY city) FROM city_incidents",
            "SELECT * FROM generate_series(1, 10)",
            "SELECT * FROM unnest([1, 2, 3])",
            "WITH x AS (SELECT 1 AS n) SELECT n FROM x",
            "SELECT CASE WHEN severity > 2 THEN 'high' ELSE 'low' END FROM city_incidents",
        ] {
            assert!(
                assert_read_only_sql(Some(&json!(sql))).is_ok(),
                "{sql} should be allowed"
            );
        }
    }

    #[test]
    fn slug_and_columns_match_the_contract() {
        assert_eq!(
            slugify_dataset_id(Some(&json!("City Incidents!"))),
            "city_incidents"
        );
        assert_eq!(slugify_dataset_id(Some(&json!("__x__"))), "x");
        let columns = normalize_columns(Some(&json!([
            {"name": "Event_ID", "type": "string"},
            {"name": "value", "type": "number"}
        ])))
        .unwrap();
        assert_eq!(columns[0].name, "event_id");
        assert!(normalize_columns(Some(&json!([]))).is_err());
        assert!(normalize_columns(Some(&json!([{"name": "x", "type": "blob"}]))).is_err());
        assert!(normalize_columns(Some(&json!([
            {"name": "x"},
            {"name": "x"}
        ])))
        .is_err());
    }
}
