import { t } from "../i18n";

// All windows share this module. Reserve the whole batch synchronously, before
// awaiting a dialog or scheduler slot. There are no waiters or automatic retries.
export interface PathAccess {
  read?: readonly string[];
  write?: readonly string[];
  // Native keep-both and archive jobs may append " (2)", " (3)", ... .
  numbered?: readonly string[];
  trash?: "add" | "manage";
}

function key(path: string): string {
  const normalized = path
    .trim()
    .replace(/\\/g, "/")
    .toLowerCase()
    .replace(/^\/\/\?\/unc\//, "//")
    .replace(/^\/\/\?\//, "");
  const unc = normalized.startsWith("//");
  const windows = unc || /^[a-z]:/.test(normalized);
  const parts: string[] = [];
  const rootDepth = unc ? 2 : windows ? 1 : 0;
  for (const part of normalized.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > rootDepth) parts.pop();
      continue;
    }
    const clean = windows ? part.replace(/[ .]+$/, "") : part;
    if (clean) parts.push(clean);
  }
  return (unc ? "//" : windows ? "" : "/") + parts.join("/");
}

function* ancestors(path: string) {
  const root = path.startsWith("//") ? 2 : 0;
  for (let i = path.length; i > root; i = path.lastIndexOf("/", i - 1)) {
    yield path.slice(0, i);
  }
  if (root === 0 && path.startsWith("/") && path !== "/") yield "/";
}

function unnumbered(path: string) {
  return path.replace(/ \(\d+\)(?=(?:\.[^/]*)?$)/, "");
}

// Index both directions so two large batches don't require a Cartesian scan.
class PathIndex {
  private roots = new Set<string>();
  private parents = new Set<string>();
  private numbered = new Set<string>();
  private variants = new Set<string>();

  constructor(paths: readonly string[] = [], numbered: readonly string[] = []) {
    for (const path of numbered) this.numbered.add(key(path));
    for (const path of [...paths, ...numbered]) {
      const root = key(path);
      this.roots.add(root);
      for (const parent of ancestors(root)) {
        this.parents.add(parent);
        const base = unnumbered(parent);
        if (base !== parent) this.variants.add(base);
      }
    }
  }

  overlaps(path: string, numbered: boolean) {
    const root = key(path);
    if (this.parents.has(root) || (numbered && this.variants.has(root))) return true;
    for (const parent of ancestors(root)) {
      if (this.roots.has(parent) || this.numbered.has(unnumbered(parent))) return true;
    }
    return false;
  }
}

const active = new Set<{ reads: PathIndex; writes: PathIndex; trash: PathAccess["trash"] }>();

export function pathConflict(access: PathAccess): string | null {
  for (const held of active) {
    if (access.trash && held.trash && (access.trash === "manage" || held.trash === "manage")) {
      return t("actions.trashBusy");
    }
    for (const path of access.read ?? []) {
      if (held.writes.overlaps(path, false)) return t("actions.pathBusy", { path });
    }
    for (const group of [access.write, access.numbered]) {
      for (const path of group ?? []) {
        const numbered = group === access.numbered;
        if (held.reads.overlaps(path, numbered) || held.writes.overlaps(path, numbered)) {
          return t("actions.pathBusy", { path });
        }
      }
    }
  }
  return null;
}

export function reservePaths(access: PathAccess): string | (() => void) {
  const conflict = pathConflict(access);
  if (conflict) return conflict;
  const held = {
    reads: new PathIndex(access.read),
    writes: new PathIndex(access.write, access.numbered),
    trash: access.trash,
  };
  active.add(held);
  return () => {
    active.delete(held);
  };
}

export async function withPaths<T>(access: PathAccess, work: () => Promise<T>): Promise<T> {
  const release = reservePaths(access);
  if (typeof release === "string") throw new Error(release);
  try {
    return await work();
  } finally {
    release();
  }
}

export function childPath(parent: string, name: string) {
  const sep = parent.includes("/") && !parent.includes("\\") ? "/" : "\\";
  return parent.replace(/[\\/]+$/, "") + sep + name;
}

// Mirrors ops::unique_destination, including extensionless names and dotfiles.
export function copyVariant(path: string) {
  const dot = path.lastIndexOf(".");
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return dot > slash + 1 && dot < path.length - 1
    ? path.slice(0, dot) + " - Copy" + path.slice(dot)
    : path + " - Copy";
}
