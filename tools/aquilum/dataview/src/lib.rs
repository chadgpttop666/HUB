mod search;

use search::dataview::{ast::Source, constants, execute, parser, rows::Row};
use serde::Deserialize;
use std::cell::{Cell, RefCell};

thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static NOW: Cell<i64> = const { Cell::new(0) };
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueryRequest {
    query: String,
    now_ms: i64,
    tz_offset_minutes: i64,
    notes: Vec<Note>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Note {
    id: String,
    name: String,
    path: String,
    folder: String,
    body: String,
    created: Option<String>,
    modified: Option<String>,
    created_at: i64,
    updated_at: i64,
    tags: Vec<String>,
    links: Vec<String>,
}

fn find<'a>(notes: &'a [Note], target: &str) -> Option<&'a Note> {
    let target = target.split('#').next().unwrap_or_default().trim().trim_start_matches('/').to_lowercase();
    let name = search::paths::strip_markdown_extension(&target);
    notes.iter().find(|note| note.id == target || search::paths::strip_markdown_extension(&note.path.to_lowercase()) == name)
        .or_else(|| notes.iter().find(|note| note.name.to_lowercase() == name))
}

fn selected(note: &Note, source: &Source, notes: &[Note]) -> bool {
    match source {
        Source::Once => false,
        Source::Folder(folder) => {
            let folder = folder.trim().trim_matches('/').to_lowercase();
            let own = note.folder.to_lowercase();
            folder.is_empty() || own == folder || own.strip_prefix(&folder).is_some_and(|tail| tail.starts_with('/'))
        }
        Source::Tag(tag) => {
            let tag = tag.trim_start_matches('#').to_lowercase();
            note.tags.iter().any(|value| {
                let value = value.trim().trim_start_matches('#').to_lowercase();
                value == tag || value.strip_prefix(&tag).is_some_and(|tail| tail.starts_with('/'))
            })
        }
        Source::LinksTo(target) => find(notes, target).is_some_and(|linked| note.links.contains(&linked.id)),
        Source::LinksFrom(target) => find(notes, target).is_some_and(|linked| linked.links.contains(&note.id)),
        Source::And(a, b) => selected(note, a, notes) && selected(note, b, notes),
        Source::Or(a, b) => selected(note, a, notes) || selected(note, b, notes),
        Source::Not(child) => !selected(note, child, notes),
    }
}

fn run(request: QueryRequest) -> Result<execute::QueryOutput, String> {
    NOW.set(request.now_ms.saturating_mul(1_000_000));
    search::note_date::set_local_offset(request.tz_offset_minutes.clamp(-1440, 1440) * 60);
    let query = parser::parse(&request.query)?;
    let over_notes = !matches!(query.source, Some(Source::Once));
    let rows = request.notes.iter().filter(|note| query.source.as_ref().is_none_or(|filter| selected(note, filter, &request.notes)))
        .map(|note| Row {
            relative: note.path.clone(), source: note.id.clone(), name: note.name.clone(), folder: note.folder.clone(),
            created: note.created_at.saturating_mul(1_000_000), modified: note.updated_at.saturating_mul(1_000_000),
            size: note.body.len() as i64, fields: {
                let mut fields = search::fields::indexed_fields(&note.body);
                for (key, value) in [("created", &note.created), ("modified", &note.modified)] {
                    fields.retain(|field| !field.key.eq_ignore_ascii_case(key));
                    if let Some(text) = value {
                        fields.push(search::fields::Field::scalar(key.to_owned(),text.clone()));
                    }
                }
                fields
            }, tasks: search::tasks::note_tasks(&note.body),
        }).collect();
    search::note_date::take_now_used();
    let mut result = execute::run(&query, rows)?;
    if result.refresh_seconds.is_none() && search::note_date::take_now_used() {
        result.refresh_seconds = Some(if over_notes { constants::OVER_NOTES_SECONDS } else { constants::OWN_SECONDS });
    }
    Ok(result)
}

#[no_mangle]
pub extern "C" fn input_buffer(length: usize) -> *mut u8 {
    INPUT.with(|input| {
        let mut input = input.borrow_mut();
        input.resize(length, 0);
        input.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn evaluate_query() -> *const u8 {
    let result = INPUT.with(|input| {
        serde_json::from_slice::<QueryRequest>(&input.borrow()).map_err(|error| error.to_string()).and_then(run)
    });
    OUTPUT.with(|output| {
        let mut output = output.borrow_mut();
        *output = serde_json::to_vec(&result).unwrap_or_default();
        output.as_ptr()
    })
}

#[no_mangle]
pub extern "C" fn output_length() -> usize {
    OUTPUT.with(|output| output.borrow().len())
}
