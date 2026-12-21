import type { TransferKind } from "explorer-fs";

// A drive letter or UNC share is the unit Windows users see in the path bar.
function volume(path: string): string {
  const p = path.replace(/\//g, "\\").replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  return (/^(?:[a-z]:|\\\\[^\\]+\\[^\\]+)/i.exec(p)?.[0] ?? "").toLowerCase();
}

/** A mixed-volume selection is copied as a unit. Ctrl+Shift is reserved for links. */
export function internalDropMode(
  paths: readonly string[], destination: string, control: boolean, shift: boolean,
): TransferKind | null {
  if (control && shift) return null;
  if (control) return "copy";
  if (shift) return "move";
  const target = volume(destination);
  return target && paths.some((path) => volume(path) !== target) ? "copy" : "move";
}

/** The Windows OLE adapter marks an allowed MOVE on transfer views; Shift or Ctrl requests a copy. */
export function externalDropMode(types: readonly string[] = []): TransferKind {
  return types.includes("application/x-velofiles-move") ? "move" : "copy";
}
