// Finder-style colored file tags persisted in NSH Storage.
import { FileSystem, type TransferPair } from "explorer-fs";
import { logWarn } from "../logger";
import { batch, computed, signal, Storage } from "nsh";

export type TagColor = "red" | "orange" | "yellow" | "green" | "blue" | "purple";

export interface TagColorDef {
  id: TagColor;
  label: string;
  hex: string;
}

export const TAG_COLORS: readonly TagColorDef[] = [
  { id: "red", label: "Red", hex: "#ef4444" },
  { id: "orange", label: "Orange", hex: "#f97316" },
  { id: "yellow", label: "Yellow", hex: "#eab308" },
  { id: "green", label: "Green", hex: "#22c55e" },
  { id: "blue", label: "Blue", hex: "#3b82f6" },
  { id: "purple", label: "Purple", hex: "#a855f7" },
] as const;

const VALID_TAG_SET = new Set<string>(TAG_COLORS.map((t) => t.id));

export function isTagColor(value: string): value is TagColor {
  return VALID_TAG_SET.has(value);
}

export function tagDef(color: TagColor): TagColorDef {
  return TAG_COLORS.find((t) => t.id === color) ?? TAG_COLORS[0];
}

export const TAG_VIEW_PREFIX = "tag://";
export const tagViewPath = (color: TagColor): string => `${TAG_VIEW_PREFIX}${color}`;
export const isTagView = (path: string): boolean => path.startsWith(TAG_VIEW_PREFIX);
export function tagColorFromPath(path: string): TagColor | null {
  if (!path.startsWith(TAG_VIEW_PREFIX)) return null;
  const raw = path.slice(TAG_VIEW_PREFIX.length).trim().toLowerCase();
  return isTagColor(raw) ? raw : null;
}

interface TagEntryRecord {
  path: string;
  tags: TagColor[];
}

const TAGS_STORAGE_KEY = "explorer.tags.v1";

function normalizeTagKey(path: string): string {
  const trimmed = path.trim().replace(/\//g, "\\").toLowerCase();
  if (trimmed.length <= 3) return trimmed;
  return trimmed.replace(/\\+$/, "");
}

const _tagMap = signal<Record<string, TagEntryRecord>>({});
const _tagsVersion = signal(0);

function persistTags(map: Record<string, TagEntryRecord>) {
  void Storage.setItem(TAGS_STORAGE_KEY, JSON.stringify(map)).catch(() => {});
}

// Hydrate tags from Storage on startup.
void Storage.getItem(TAGS_STORAGE_KEY)
  .then((raw) => {
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, TagEntryRecord>;
    if (!parsed || typeof parsed !== "object") return;
    const clean: Record<string, TagEntryRecord> = {};
    for (const [k, rec] of Object.entries(parsed)) {
      if (!rec || typeof rec.path !== "string" || !Array.isArray(rec.tags)) continue;
      const valid = rec.tags.filter((c): c is TagColor => typeof c === "string" && isTagColor(c));
      if (valid.length > 0) {
        clean[k] = { path: rec.path, tags: Array.from(new Set(valid)) };
      }
    }
    batch(() => {
      _tagMap.set(clean);
      _tagsVersion.update((v) => v + 1);
    });
  })
  .catch(() => {});

export const tagsVersion = () => _tagsVersion();

export function tagsForPath(path: string): TagColor[] {
  const rec = _tagMap()[normalizeTagKey(path)];
  return rec ? rec.tags : [];
}

export function hasTag(path: string, color: TagColor): boolean {
  return tagsForPath(path).includes(color);
}

/** Adds `color` to every path in `paths` that does not already have it; returns newly tagged count. */
export function addTagToPaths(paths: readonly string[], color: TagColor): number {
  if (paths.length === 0) return 0;
  const cur = _tagMap();
  const next: Record<string, TagEntryRecord> = { ...cur };
  let added = 0;

  for (const rawPath of paths) {
    const key = normalizeTagKey(rawPath);
    if (!key) continue;
    const existing = next[key]?.tags ?? [];
    if (existing.includes(color)) continue;
    next[key] = { path: rawPath, tags: [...existing, color] };
    added += 1;
  }

  if (added === 0) return 0;
  batch(() => {
    _tagMap.set(next);
    _tagsVersion.update((v) => v + 1);
  });
  persistTags(next);
  return added;
}

/** Toggles `color` across `paths`: removes it if every path already has it, otherwise adds it to all. */
export function toggleTagOnPaths(paths: readonly string[], color: TagColor) {
  if (paths.length === 0) return;
  const cur = _tagMap();
  const allHave = paths.every((p) => (cur[normalizeTagKey(p)]?.tags ?? []).includes(color));
  const next: Record<string, TagEntryRecord> = { ...cur };

  for (const rawPath of paths) {
    const key = normalizeTagKey(rawPath);
    if (!key) continue;
    const existing = next[key]?.tags ?? [];
    let updated: TagColor[];
    if (allHave) {
      updated = existing.filter((c) => c !== color);
    } else if (existing.includes(color)) {
      updated = existing;
    } else {
      updated = [...existing, color];
    }
    if (updated.length === 0) {
      delete next[key];
    } else {
      next[key] = { path: rawPath, tags: updated };
    }
  }

  batch(() => {
    _tagMap.set(next);
    _tagsVersion.update((v) => v + 1);
  });
  persistTags(next);
}

export function clearTagsOnPaths(paths: readonly string[]) {
  if (paths.length === 0) return;
  const cur = _tagMap();
  let changed = false;
  const next: Record<string, TagEntryRecord> = { ...cur };
  for (const rawPath of paths) {
    const key = normalizeTagKey(rawPath);
    if (key in next) {
      delete next[key];
      changed = true;
    }
  }
  if (!changed) return;
  batch(() => {
    _tagMap.set(next);
    _tagsVersion.update((v) => v + 1);
  });
  persistTags(next);
}

/** Clears tags on `paths` as well as any tagged descendants inside deleted directories. */
export function clearTagsUnderPaths(paths: readonly string[]) {
  if (paths.length === 0) return;
  const prefixes = paths.map(normalizeTagKey).filter(Boolean);
  if (prefixes.length === 0) return;
  const cur = _tagMap();
  let changed = false;
  const next: Record<string, TagEntryRecord> = { ...cur };
  for (const key of Object.keys(cur)) {
    if (prefixes.some((prefix) => key === prefix || key.startsWith(`${prefix}\\`))) {
      delete next[key];
      changed = true;
    }
  }
  if (!changed) return;
  batch(() => {
    _tagMap.set(next);
    _tagsVersion.update((v) => v + 1);
  });
  persistTags(next);
}

/** Keep tags on surviving source entries as well as on the committed copy. */
export async function retainedSourceTags(partialMoves: TransferPair[]): Promise<Set<string>> {
  const roots = partialMoves.map((pair) => normalizeTagKey(pair.from));
  const paths = Object.entries(_tagMap())
    .filter(([key]) => roots.some((root) => key === root || key.startsWith(root + "\\")))
    .map(([, record]) => record.path);
  if (!paths.length) return new Set();
  const retained = new Set(paths.map(normalizeTagKey));
  try {
    const missing = await FileSystem.confirmedMissingPaths(paths);
    for (const path of missing) retained.delete(normalizeTagKey(path));
  } catch (err) {
    logWarn("tags", "Could not check remaining source tags after a partial move", err);
  }
  return retained;
}

/** Relocate direct and descendant tags using the paths actually returned by the filesystem. */
export function migrateMovedTags(pairs: TransferPair[], retained?: ReadonlySet<string>) {
  const moves = new Map(pairs.map((pair) => [normalizeTagKey(pair.from), pair.to]));
  const current = _tagMap();
  const relocated: { oldKey: string; newKey: string; record: TagEntryRecord }[] = [];

  for (const [key, record] of Object.entries(current)) {
    const original = record.path.replace(/\//g, "\\").replace(/\\+$/, "");
    let ancestor = original;
    let destination = moves.get(key);
    while (ancestor && !destination) {
      const separator = ancestor.lastIndexOf("\\");
      ancestor = separator < 0 ? "" : ancestor.slice(0, separator);
      destination = moves.get(normalizeTagKey(ancestor));
    }
    if (!destination) continue;

    const cleanDest = destination.replace(/\//g, "\\").replace(/\\+$/, "");
    const path = cleanDest + original.slice(ancestor.length);
    const newKey = normalizeTagKey(path);
    if (newKey === key && path === record.path) continue;
    relocated.push({ oldKey: key, newKey, record: { path, tags: record.tags } });
  }

  if (relocated.length === 0) return;

  const next: Record<string, TagEntryRecord> = { ...current };
  for (const item of relocated) {
    if (!retained?.has(item.oldKey)) delete next[item.oldKey];
  }
  for (const item of relocated) {
    next[item.newKey] = item.record;
  }

  batch(() => {
    _tagMap.set(next);
    _tagsVersion.update((v) => v + 1);
  });
  persistTags(next);
}

export function taggedPathsForColor(color: TagColor): string[] {
  const map = _tagMap();
  const out: string[] = [];
  for (const rec of Object.values(map)) {
    if (rec.tags.includes(color)) {
      out.push(rec.path);
    }
  }
  return out;
}

export function allTaggedRecords(): TagEntryRecord[] {
  return Object.values(_tagMap());
}

export const tagCounts = computed<Record<TagColor, number>>(() => {
  const counts: Record<TagColor, number> = {
    red: 0,
    orange: 0,
    yellow: 0,
    green: 0,
    blue: 0,
    purple: 0,
  };
  for (const rec of Object.values(_tagMap())) {
    for (const c of rec.tags) {
      counts[c] += 1;
    }
  }
  return counts;
});
