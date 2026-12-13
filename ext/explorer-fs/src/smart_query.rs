use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use regex::{Regex, RegexBuilder};

use crate::ops::{
    classify_kind, has_custom_folder_icon, is_entry_hidden, is_protected_system_entry,
};
use crate::types::{
    FileEntry, FileKind, SmartConditionField, SmartConditionInput, SmartConditionOp,
    SmartMatchMode, SmartQueryRequest, SmartQueryResult,
};

const DEFAULT_MAX_RESULTS: usize = 2_000;
const HARD_MAX_RESULTS: usize = 10_000;
const HARD_MAX_DEPTH: u32 = 16;
const MS_PER_DAY: f64 = 86_400_000.0;
const REGEX_SIZE_LIMIT: usize = 2 * 1024 * 1024;

enum CompiledCondition {
    NameContains { needle: String, case_sensitive: bool },
    NameNotContains { needle: String, case_sensitive: bool },
    NameStartsWith { needle: String, case_sensitive: bool },
    NameEndsWith { needle: String, case_sensitive: bool },
    NameEquals { needle: String, case_sensitive: bool },
    NameGlob { pattern: String, case_sensitive: bool },
    NameRegex { regex: Regex },
    ExtensionIn { exts: HashSet<String> },
    ExtensionNotIn { exts: HashSet<String> },
    CategoryIs { kind: FileKind },
    CategoryIsNot { kind: FileKind },
    SizeCmp { op: SmartConditionOp, bytes: f64 },
    ModifiedWithinDays { cutoff_ms: f64 },
    ModifiedOlderThanDays { cutoff_ms: f64 },
    EntryType { want_dir: Option<bool>, negate: bool },
    TagHasAny,
    TagUntagged,
    TagHasColor { color: String },
}

fn normalize_key(path: &str) -> String {
    let trimmed = path.trim().replace('/', "\\").to_ascii_lowercase();
    if trimmed.len() <= 3 {
        trimmed
    } else {
        trimmed.trim_end_matches('\\').to_owned()
    }
}

fn parse_file_kind(raw: &str) -> Option<FileKind> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "folder" => Some(FileKind::Folder),
        "image" => Some(FileKind::Image),
        "code" => Some(FileKind::Code),
        "document" => Some(FileKind::Document),
        "archive" => Some(FileKind::Archive),
        "audio" => Some(FileKind::Audio),
        "video" => Some(FileKind::Video),
        "executable" => Some(FileKind::Executable),
        "file" => Some(FileKind::File),
        _ => None,
    }
}

fn compile_regex(pattern: &str, case_sensitive: bool) -> Result<Regex, String> {
    RegexBuilder::new(pattern)
        .case_insensitive(!case_sensitive)
        .size_limit(REGEX_SIZE_LIMIT)
        .build()
        .map_err(|e| format!("Invalid regular expression \"{pattern}\": {e}"))
}

/// Validates a regular expression pattern using the same settings as smart collection queries.
pub fn validate_smart_regex(pattern: &str, case_sensitive: bool) -> Result<(), String> {
    if pattern.is_empty() {
        return Err("Regular expression cannot be empty.".to_owned());
    }
    compile_regex(pattern, case_sensitive).map(|_| ())
}

/// Checks whether a local file is currently free of active OS write/read locks by other processes.
///
/// On Windows, opens the file with exclusive share mode (`dwShareMode = 0`) so browsers,
/// downloaders, or media encoders still holding the file return `false`. Returns `true` for
/// directories (which cannot be opened with exclusive file share flags).
pub fn is_file_writable(path: &str) -> bool {
    let p = Path::new(path);
    let Ok(meta) = fs::metadata(p) else {
        return false;
    };
    if meta.is_dir() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(p)
            .is_ok()
    }
    #[cfg(not(windows))]
    {
        fs::OpenOptions::new().read(true).write(true).open(p).is_ok()
    }
}

fn parse_extension_list(raw: &str) -> HashSet<String> {
    raw.split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .map(|part| part.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|part| !part.is_empty())
        .collect()
}

fn compile_condition(cond: &SmartConditionInput, now_ms: f64) -> Result<CompiledCondition, String> {
    let case_sensitive = cond.case_sensitive.unwrap_or(false);
    match cond.field {
        SmartConditionField::Name => {
            let raw = cond.value.trim();
            let needle = if case_sensitive {
                raw.to_owned()
            } else {
                raw.to_lowercase()
            };
            match cond.op {
                SmartConditionOp::Contains => {
                    Ok(CompiledCondition::NameContains { needle, case_sensitive })
                }
                SmartConditionOp::NotContains => {
                    Ok(CompiledCondition::NameNotContains { needle, case_sensitive })
                }
                SmartConditionOp::StartsWith => {
                    Ok(CompiledCondition::NameStartsWith { needle, case_sensitive })
                }
                SmartConditionOp::EndsWith => {
                    Ok(CompiledCondition::NameEndsWith { needle, case_sensitive })
                }
                SmartConditionOp::Equals => {
                    Ok(CompiledCondition::NameEquals { needle, case_sensitive })
                }
                SmartConditionOp::Glob => Ok(CompiledCondition::NameGlob {
                    pattern: needle,
                    case_sensitive,
                }),
                SmartConditionOp::Regex => {
                    let regex = compile_regex(raw, case_sensitive)?;
                    Ok(CompiledCondition::NameRegex { regex })
                }
                _ => Ok(CompiledCondition::NameContains { needle, case_sensitive }),
            }
        }
        SmartConditionField::Extension => {
            let exts = parse_extension_list(&cond.value);
            match cond.op {
                SmartConditionOp::NotIn => Ok(CompiledCondition::ExtensionNotIn { exts }),
                _ => Ok(CompiledCondition::ExtensionIn { exts }),
            }
        }
        SmartConditionField::Category => {
            let kind = parse_file_kind(&cond.value).unwrap_or(FileKind::File);
            match cond.op {
                SmartConditionOp::IsNot => Ok(CompiledCondition::CategoryIsNot { kind }),
                _ => Ok(CompiledCondition::CategoryIs { kind }),
            }
        }
        SmartConditionField::Size => {
            let bytes = cond
                .number_value
                .or_else(|| cond.value.trim().parse::<f64>().ok())
                .unwrap_or(0.0)
                .max(0.0);
            let op = match cond.op {
                SmartConditionOp::Gt
                | SmartConditionOp::Gte
                | SmartConditionOp::Lt
                | SmartConditionOp::Lte => cond.op,
                _ => SmartConditionOp::Gte,
            };
            Ok(CompiledCondition::SizeCmp { op, bytes })
        }
        SmartConditionField::Modified => {
            let days = cond
                .number_value
                .or_else(|| cond.value.trim().parse::<f64>().ok())
                .unwrap_or(7.0)
                .max(0.0);
            let cutoff_ms = (now_ms - days * MS_PER_DAY).max(0.0);
            match cond.op {
                SmartConditionOp::OlderThanDays => {
                    Ok(CompiledCondition::ModifiedOlderThanDays { cutoff_ms })
                }
                _ => Ok(CompiledCondition::ModifiedWithinDays { cutoff_ms }),
            }
        }
        SmartConditionField::EntryType => {
            let want_dir = match cond.value.trim().to_ascii_lowercase().as_str() {
                "folder" | "dir" | "directory" => Some(true),
                "file" => Some(false),
                _ => None,
            };
            let negate = cond.op == SmartConditionOp::IsNot;
            Ok(CompiledCondition::EntryType { want_dir, negate })
        }
        SmartConditionField::Tag => match cond.op {
            SmartConditionOp::Untagged => Ok(CompiledCondition::TagUntagged),
            SmartConditionOp::HasColor => Ok(CompiledCondition::TagHasColor {
                color: cond.value.trim().to_ascii_lowercase(),
            }),
            _ => Ok(CompiledCondition::TagHasAny),
        },
    }
}

/// Iterative glob matcher supporting `*` (any sequence) and `?` (single char).
fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti: usize = 0;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }

    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn eval_condition(
    cond: &CompiledCondition,
    entry: &FileEntry,
    lower_name: &str,
    tag_map: &HashMap<String, Vec<String>>,
    path_key: &str,
) -> bool {
    match cond {
        CompiledCondition::NameContains {
            needle,
            case_sensitive,
        } => {
            if needle.is_empty() {
                return true;
            }
            if *case_sensitive {
                entry.name.contains(needle.as_str())
            } else {
                lower_name.contains(needle.as_str())
            }
        }
        CompiledCondition::NameNotContains {
            needle,
            case_sensitive,
        } => {
            if needle.is_empty() {
                return true;
            }
            if *case_sensitive {
                !entry.name.contains(needle.as_str())
            } else {
                !lower_name.contains(needle.as_str())
            }
        }
        CompiledCondition::NameStartsWith {
            needle,
            case_sensitive,
        } => {
            if needle.is_empty() {
                return true;
            }
            if *case_sensitive {
                entry.name.starts_with(needle.as_str())
            } else {
                lower_name.starts_with(needle.as_str())
            }
        }
        CompiledCondition::NameEndsWith {
            needle,
            case_sensitive,
        } => {
            if needle.is_empty() {
                return true;
            }
            if *case_sensitive {
                entry.name.ends_with(needle.as_str())
            } else {
                lower_name.ends_with(needle.as_str())
            }
        }
        CompiledCondition::NameEquals {
            needle,
            case_sensitive,
        } => {
            if *case_sensitive {
                entry.name == *needle
            } else {
                lower_name == needle.as_str()
            }
        }
        CompiledCondition::NameGlob {
            pattern,
            case_sensitive,
        } => {
            if pattern.is_empty() {
                return true;
            }
            let target = if *case_sensitive {
                entry.name.as_str()
            } else {
                lower_name
            };
            glob_match(pattern, target)
        }
        CompiledCondition::NameRegex { regex } => regex.is_match(&entry.name),
        CompiledCondition::ExtensionIn { exts } => {
            !entry.is_dir && !exts.is_empty() && exts.contains(&entry.extension)
        }
        CompiledCondition::ExtensionNotIn { exts } => {
            entry.is_dir || !exts.contains(&entry.extension)
        }
        CompiledCondition::CategoryIs { kind } => entry.kind == *kind,
        CompiledCondition::CategoryIsNot { kind } => entry.kind != *kind,
        CompiledCondition::SizeCmp { op, bytes } => {
            if entry.is_dir {
                return false;
            }
            match op {
                SmartConditionOp::Gt => entry.size > *bytes,
                SmartConditionOp::Gte => entry.size >= *bytes,
                SmartConditionOp::Lt => entry.size < *bytes,
                SmartConditionOp::Lte => entry.size <= *bytes,
                _ => entry.size >= *bytes,
            }
        }
        CompiledCondition::ModifiedWithinDays { cutoff_ms } => {
            entry.modified_ms > 0.0 && entry.modified_ms >= *cutoff_ms
        }
        CompiledCondition::ModifiedOlderThanDays { cutoff_ms } => {
            entry.modified_ms > 0.0 && entry.modified_ms < *cutoff_ms
        }
        CompiledCondition::EntryType { want_dir, negate } => {
            let matched = match want_dir {
                Some(dir) => entry.is_dir == *dir,
                None => true,
            };
            if *negate { !matched } else { matched }
        }
        CompiledCondition::TagHasAny => tag_map
            .get(path_key)
            .map(|t| !t.is_empty())
            .unwrap_or(false),
        CompiledCondition::TagUntagged => tag_map
            .get(path_key)
            .map(|t| t.is_empty())
            .unwrap_or(true),
        CompiledCondition::TagHasColor { color } => tag_map
            .get(path_key)
            .map(|tags| tags.iter().any(|c| c == color))
            .unwrap_or(false),
    }
}

fn matches_all_conditions(
    mode: SmartMatchMode,
    conditions: &[CompiledCondition],
    entry: &FileEntry,
    tag_map: &HashMap<String, Vec<String>>,
    need_tags: bool,
) -> bool {
    if conditions.is_empty() {
        return true;
    }
    let lower_name = entry.name.to_lowercase();
    let path_key = if need_tags {
        normalize_key(&entry.path)
    } else {
        String::new()
    };

    match mode {
        SmartMatchMode::All => conditions
            .iter()
            .all(|c| eval_condition(c, entry, &lower_name, tag_map, &path_key)),
        SmartMatchMode::Any => conditions
            .iter()
            .any(|c| eval_condition(c, entry, &lower_name, tag_map, &path_key)),
    }
}

fn build_file_entry(item: &fs::DirEntry, meta: Option<&fs::Metadata>) -> FileEntry {
    let entry_path = item.path();
    let name = item.file_name().to_string_lossy().into_owned();
    let is_dir = meta.map(|m| m.is_dir()).unwrap_or(false);
    let is_hidden = is_entry_hidden(&name, meta);
    let size = if is_dir {
        0.0
    } else {
        meta.map(|m| m.len() as f64).unwrap_or(0.0)
    };
    let modified_ms = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);
    let extension = if is_dir {
        String::new()
    } else {
        entry_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default()
    };
    let kind = classify_kind(is_dir, &extension);
    let has_custom_icon = has_custom_folder_icon(is_dir, meta);

    FileEntry {
        name,
        path: entry_path.to_string_lossy().into_owned(),
        is_dir,
        is_hidden,
        size,
        modified_ms,
        extension,
        kind,
        has_custom_icon,
    }
}

/// Evaluates a multi-directory smart collection query off the UI thread.
pub fn query_smart_collection(req: &SmartQueryRequest) -> Result<SmartQueryResult, String> {
    let started = Instant::now();
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);

    let mut compiled = Vec::with_capacity(req.conditions.len());
    let mut need_tags = false;
    for cond in &req.conditions {
        if cond.field == SmartConditionField::Tag {
            need_tags = true;
        }
        compiled.push(compile_condition(cond, now_ms)?);
    }

    let mut tag_map: HashMap<String, Vec<String>> = HashMap::new();
    if need_tags {
        for rec in &req.tagged_entries {
            let key = normalize_key(&rec.path);
            if key.is_empty() {
                continue;
            }
            let colors: Vec<String> = rec
                .tags
                .iter()
                .map(|c| c.trim().to_ascii_lowercase())
                .filter(|c| !c.is_empty())
                .collect();
            if !colors.is_empty() {
                tag_map.insert(key, colors);
            }
        }
    }

    let max_results = if req.max_results == 0 {
        DEFAULT_MAX_RESULTS
    } else {
        (req.max_results as usize).min(HARD_MAX_RESULTS)
    };
    let max_depth = if !req.recursive {
        1
    } else {
        req.max_depth.clamp(1, HARD_MAX_DEPTH)
    };

    let mut entries: Vec<FileEntry> = Vec::new();
    let mut missing_roots: Vec<String> = Vec::new();
    let mut visited_dirs: HashSet<String> = HashSet::new();
    let mut seen_entries: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<(PathBuf, u32)> = VecDeque::new();
    let mut seen_roots: HashSet<String> = HashSet::new();

    for raw_root in &req.roots {
        let trimmed = raw_root.trim();
        if trimmed.is_empty() {
            continue;
        }
        let key = normalize_key(trimmed);
        if !seen_roots.insert(key.clone()) {
            continue;
        }
        let root_path = Path::new(trimmed);
        if !root_path.is_dir() {
            missing_roots.push(trimmed.to_owned());
            continue;
        }
        if visited_dirs.insert(key) {
            queue.push_back((root_path.to_path_buf(), 0));
        }
    }

    let mut scanned_count: u32 = 0;
    let mut truncated = false;

    'walk: while let Some((dir, depth)) = queue.pop_front() {
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };

        for item in read_dir.flatten() {
            let file_type = item.file_type().ok();
            let is_symlink = file_type.as_ref().map(|ft| ft.is_symlink()).unwrap_or(false);
            let meta = item.metadata().ok();

            if is_protected_system_entry(meta.as_ref()) {
                continue;
            }

            let entry = build_file_entry(&item, meta.as_ref());
            if !req.include_hidden && entry.is_hidden {
                continue;
            }

            scanned_count = scanned_count.saturating_add(1);

            if entry.is_dir && req.recursive && depth + 1 < max_depth && !is_symlink {
                let child_key = normalize_key(&entry.path);
                if visited_dirs.insert(child_key) {
                    queue.push_back((PathBuf::from(&entry.path), depth + 1));
                }
            }

            if matches_all_conditions(req.match_mode, &compiled, &entry, &tag_map, need_tags) {
                let entry_key = normalize_key(&entry.path);
                if seen_entries.insert(entry_key) {
                    if entries.len() >= max_results {
                        truncated = true;
                        break 'walk;
                    }
                    entries.push(entry);
                }
            }
        }
    }

    Ok(SmartQueryResult {
        entries,
        scanned_count,
        truncated,
        elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
        missing_roots,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::SmartTaggedEntry;
    use std::fs::File;
    use std::io::Write;
    use std::time::Duration;

    fn make_temp_dir(tag: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("velofiles_smart_test_{tag}_{stamp}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_bytes(path: &Path, len: usize) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let mut f = File::create(path).unwrap();
        f.write_all(&vec![b'a'; len]).unwrap();
    }

    fn base_req(roots: Vec<String>, conditions: Vec<SmartConditionInput>) -> SmartQueryRequest {
        SmartQueryRequest {
            roots,
            recursive: true,
            max_depth: 4,
            include_hidden: false,
            match_mode: SmartMatchMode::All,
            conditions,
            max_results: 100,
            tagged_entries: Vec::new(),
        }
    }

    #[test]
    fn glob_matcher_handles_wildcards_and_question_marks() {
        assert!(glob_match("*.stl", "gear.stl"));
        assert!(glob_match("report_202?_*.pdf", "report_2026_q4.pdf"));
        assert!(!glob_match("report_202?_*.pdf", "report_20260_q4.pdf"));
        assert!(glob_match("*invoice*", "my_invoice_01.txt"));
        assert!(!glob_match("foo", "foobar"));
    }

    #[test]
    fn multi_root_dedup_and_depth_limit_work() {
        let root = make_temp_dir("depth");
        let sub = root.join("sub");
        let deep = sub.join("deep");
        write_bytes(&root.join("top.stl"), 10);
        write_bytes(&sub.join("mid.stl"), 20);
        write_bytes(&deep.join("deep.stl"), 30);

        // Overlapping roots (root + sub) with max_depth=2 should find top & mid once, skipping deep.
        let mut req = base_req(
            vec![
                root.to_string_lossy().into_owned(),
                sub.to_string_lossy().into_owned(),
                root.join("does_not_exist").to_string_lossy().into_owned(),
            ],
            vec![SmartConditionInput {
                field: SmartConditionField::Extension,
                op: SmartConditionOp::In,
                value: "stl, 3mf".to_owned(),
                number_value: None,
                case_sensitive: None,
            }],
        );
        req.max_depth = 2;

        let res = query_smart_collection(&req).unwrap();
        assert_eq!(res.missing_roots.len(), 1);
        let mut names: Vec<String> = res.entries.iter().map(|e| e.name.clone()).collect();
        names.sort();
        // `sub` was explicitly added as depth 0 root, so `deep.stl` is at depth 1 under `sub`!
        assert_eq!(names, vec!["deep.stl", "mid.stl", "top.stl"]);

        // Single root with max_depth=2 must skip `deep.stl` (depth 2).
        req.roots = vec![root.to_string_lossy().into_owned()];
        let res2 = query_smart_collection(&req).unwrap();
        let mut names2: Vec<String> = res2.entries.iter().map(|e| e.name.clone()).collect();
        names2.sort();
        assert_eq!(names2, vec!["mid.stl", "top.stl"]);

        // Non-recursive only returns depth 0.
        req.recursive = false;
        let res3 = query_smart_collection(&req).unwrap();
        assert_eq!(res3.entries.len(), 1);
        assert_eq!(res3.entries[0].name, "top.stl");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn regex_size_category_and_tags_conditions_work() {
        let root = make_temp_dir("conds");
        let p1 = root.join("Invoice_2026_01.pdf");
        let p2 = root.join("notes.txt");
        let p3 = root.join("setup_v2.exe");
        write_bytes(&p1, 1500);
        write_bytes(&p2, 100);
        write_bytes(&p3, 5000);

        // Regex + Size >= 1000
        let req = base_req(
            vec![root.to_string_lossy().into_owned()],
            vec![
                SmartConditionInput {
                    field: SmartConditionField::Name,
                    op: SmartConditionOp::Regex,
                    value: r"^invoice_\d{4}_\d{2}\.pdf$".to_owned(),
                    number_value: None,
                    case_sensitive: Some(false),
                },
                SmartConditionInput {
                    field: SmartConditionField::Size,
                    op: SmartConditionOp::Gte,
                    value: String::new(),
                    number_value: Some(1000.0),
                    case_sensitive: None,
                },
            ],
        );
        let res = query_smart_collection(&req).unwrap();
        assert_eq!(res.entries.len(), 1);
        assert_eq!(res.entries[0].name, "Invoice_2026_01.pdf");

        // MatchMode::Any with Category executable OR Tag red
        let mut req_any = base_req(
            vec![root.to_string_lossy().into_owned()],
            vec![
                SmartConditionInput {
                    field: SmartConditionField::Category,
                    op: SmartConditionOp::Is,
                    value: "executable".to_owned(),
                    number_value: None,
                    case_sensitive: None,
                },
                SmartConditionInput {
                    field: SmartConditionField::Tag,
                    op: SmartConditionOp::HasColor,
                    value: "red".to_owned(),
                    number_value: None,
                    case_sensitive: None,
                },
            ],
        );
        req_any.match_mode = SmartMatchMode::Any;
        req_any.tagged_entries = vec![SmartTaggedEntry {
            path: p2.to_string_lossy().into_owned(),
            tags: vec!["red".to_owned()],
        }];
        let res_any = query_smart_collection(&req_any).unwrap();
        let mut names: Vec<String> = res_any.entries.iter().map(|e| e.name.clone()).collect();
        names.sort();
        assert_eq!(names, vec!["notes.txt", "setup_v2.exe"]);

        // Invalid regex returns clean error.
        let bad = base_req(
            vec![root.to_string_lossy().into_owned()],
            vec![SmartConditionInput {
                field: SmartConditionField::Name,
                op: SmartConditionOp::Regex,
                value: "[unclosed".to_owned(),
                number_value: None,
                case_sensitive: None,
            }],
        );
        assert!(query_smart_collection(&bad).is_err());
        assert!(validate_smart_regex("[unclosed", false).is_err());
        assert!(validate_smart_regex("^abc.*$", false).is_ok());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn max_results_truncates_cleanly() {
        let root = make_temp_dir("trunc");
        for i in 0..8 {
            write_bytes(&root.join(format!("file_{i}.txt")), 16);
        }
        let mut req = base_req(
            vec![root.to_string_lossy().into_owned()],
            vec![SmartConditionInput {
                field: SmartConditionField::EntryType,
                op: SmartConditionOp::Is,
                value: "file".to_owned(),
                number_value: None,
                case_sensitive: None,
            }],
        );
        req.max_results = 3;
        let res = query_smart_collection(&req).unwrap();
        assert_eq!(res.entries.len(), 3);
        assert!(res.truncated);

        // Modified within 1 day should match freshly created files.
        let req_recent = base_req(
            vec![root.to_string_lossy().into_owned()],
            vec![SmartConditionInput {
                field: SmartConditionField::Modified,
                op: SmartConditionOp::WithinDays,
                value: String::new(),
                number_value: Some(1.0),
                case_sensitive: None,
            }],
        );
        let res_recent = query_smart_collection(&req_recent).unwrap();
        assert_eq!(res_recent.entries.len(), 8);

        let _ = Duration::from_secs(0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn is_file_writable_detects_unlocked_and_locked_files() {
        let root = make_temp_dir("lock");
        let file_path = root.join("sample.bin");
        write_bytes(&file_path, 32);
        let path_str = file_path.to_string_lossy().into_owned();

        assert!(is_file_writable(&path_str));
        assert!(!is_file_writable(&root.join("missing.bin").to_string_lossy()));

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let _held = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&file_path)
                .unwrap();
            assert!(!is_file_writable(&path_str));
        }

        assert!(is_file_writable(&path_str));
        let _ = fs::remove_dir_all(&root);
    }
}
