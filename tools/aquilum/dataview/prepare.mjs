import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [upstream, stage] = process.argv.slice(2);
const root = join(stage, "src/search");
for (const name of ["dataview", "fields", "analyzer"]) mkdirSync(join(root, name), { recursive: true });
const copy = name => cpSync(join(upstream, name), join(root, name), { recursive: true });
for (const name of ["markdown.rs", "fields/value.rs", "fields/parse.rs", "fields/inline.rs", "analyzer/frontmatter.rs"]) copy(name);
for (const name of ["ast.rs", "constants.rs", "dateformat.rs", "duration.rs", "eval.rs", "execute.rs", "functions", "lexer.rs", "parser", "span.rs", "value.rs"]) copy(`dataview/${name}`);
cpSync(join(upstream, "tasks/parse.rs"), join(root, "tasks.rs"));

const write = (name, value) => writeFileSync(join(root, name), value);
write("mod.rs", "#![allow(dead_code)]\npub mod analyzer;\npub mod dataview;\npub mod fields;\npub mod markdown;\npub mod note_date;\npub mod paths;\npub mod tasks;\n");
write("analyzer/mod.rs", "mod frontmatter;\npub use frontmatter::{body as frontmatter_body, unquote as frontmatter_unquote, yaml_block as frontmatter_yaml};\n");
write("fields/mod.rs", "mod inline;\nmod parse;\nmod value;\npub use inline::indexed_fields;\npub use value::{Field, FieldKind};\n");
write("dataview/mod.rs", "pub mod ast;\npub mod constants;\npub mod dateformat;\npub mod duration;\npub mod eval;\npub mod execute;\npub mod functions;\npub mod lexer;\npub mod parser;\npub mod rows;\npub mod span;\npub mod value;\n");
const rows = readFileSync(join(upstream, "dataview/rows.rs"), "utf8");
write("dataview/rows.rs", "use crate::search::{fields::Field, tasks::Task};\n" + rows.slice(rows.indexOf("pub struct Row"), rows.indexOf("use super::constants")));
const paths = readFileSync(join(upstream, "paths.rs"), "utf8");
write("paths.rs", paths.slice(paths.indexOf("pub fn strip_markdown_extension"), paths.indexOf("pub fn canonical_path")));
const dates = readFileSync(join(upstream, "note_date.rs"), "utf8");
write("note_date.rs", dates.slice(0, dates.indexOf("pub fn now()")) +
  "pub fn now() -> i64 { NOW_USED.with(|used| used.set(true)); crate::NOW.get() }\n" + dates.slice(dates.indexOf("pub fn start_of_day(")));
