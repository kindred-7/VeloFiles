// Unit tests for Smart Collections (`smart://`) store, validation, CRUD, and Rust query execution.
import { expect, test } from "nsh/test";
import { FileSystem } from "explorer-fs";
import {
  buildDefaultSmartCollections,
  createSmartCollection,
  deleteSmartCollection,
  duplicateSmartCollection,
  executeSmartCollectionQuery,
  formatSmartCollectionSummary,
  getSmartCollection,
  isSmartView,
  nextConditionId,
  setSmartCollectionsForTest,
  smartCollections,
  smartIdFromPath,
  smartQueryMetaFor,
  smartViewPath,
  sortConditionsSelectedFirst,
  updateSmartCollection,
  validateSmartCollectionDraft,
} from "./smartCollections";

function makeTempFixture(tag: string): string {
  const base = FileSystem.currentDir();
  const name = `.smart_unit_${tag}_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  return FileSystem.createDir(base, name);
}

test("smartViewPath / isSmartView / smartIdFromPath round-trip", () => {
  const p = smartViewPath("preset-installers");
  expect(p).toBe("smart://preset-installers");
  expect(isSmartView(p)).toBe(true);
  expect(isSmartView("C:\\Users")).toBe(false);
  expect(smartIdFromPath(p)).toBe("preset-installers");
  expect(smartIdFromPath("smart://")).toBe(null);
  expect(smartIdFromPath("tag://red")).toBe(null);
});

test("buildDefaultSmartCollections produces 5 valid starter presets", () => {
  const defaults = buildDefaultSmartCollections();
  expect(defaults.length).toBe(5);
  for (const col of defaults) {
    expect(col.roots.length).toBeGreaterThan(0);
    expect(col.conditions.length).toBeGreaterThan(0);
    expect(formatSmartCollectionSummary(col).length).toBeGreaterThan(0);
  }
});

test("validateSmartCollectionDraft enforces name, roots, extensions, and regex syntax", () => {
  const cur = FileSystem.currentDir();
  expect(
    validateSmartCollectionDraft({
      name: "  ",
      icon: "sparkles",
      roots: [cur],
      recursive: true,
      maxDepth: 2,
      matchMode: "all",
      conditions: [],
    }),
  ).not.toBe(null);

  expect(
    validateSmartCollectionDraft({
      name: "No Roots",
      icon: "sparkles",
      roots: [],
      recursive: true,
      maxDepth: 2,
      matchMode: "all",
      conditions: [],
    }),
  ).not.toBe(null);

  expect(
    validateSmartCollectionDraft({
      name: "Bad Regex",
      icon: "sparkles",
      roots: [cur],
      recursive: true,
      maxDepth: 2,
      matchMode: "all",
      conditions: [{ id: nextConditionId(), field: "name", op: "regex", value: "[unclosed" }],
    }),
  ).not.toBe(null);

  expect(
    validateSmartCollectionDraft({
      name: "Valid Regex",
      icon: "sparkles",
      roots: [cur],
      recursive: true,
      maxDepth: 2,
      matchMode: "all",
      conditions: [{ id: nextConditionId(), field: "name", op: "regex", value: "^report_\\d+\\.pdf$" }],
    }),
  ).toBe(null);
});

test("CRUD operations and executeSmartCollectionQuery match real files across multiple roots", async () => {
  const fixture = makeTempFixture("crud");
  try {
    const dirA = FileSystem.createDir(fixture, "alpha");
    const dirB = FileSystem.createDir(fixture, "beta");
    FileSystem.writeTextFile(`${dirA}\\invoice_2026.pdf`, "pdf-content-12345");
    FileSystem.writeTextFile(`${dirA}\\notes.txt`, "hello");
    FileSystem.writeTextFile(`${dirB}\\invoice_2025.pdf`, "pdf-older");
    FileSystem.writeTextFile(`${dirB}\\gear.stl`, "solid gear");

    setSmartCollectionsForTest([]);
    const created = createSmartCollection({
      name: "Invoices",
      icon: "file-text",
      roots: [dirA, dirB],
      recursive: true,
      maxDepth: 2,
      matchMode: "all",
      conditions: [
        { id: nextConditionId(), field: "name", op: "regex", value: "^invoice_\\d{4}\\.pdf$" },
      ],
    });

    expect(smartCollections().length).toBe(1);
    expect(getSmartCollection(created.id)?.name).toBe("Invoices");

    const listing = await executeSmartCollectionQuery(created.id, false);
    const names = listing.entries.map((e) => e.name).sort();
    expect(names).toEqual(["invoice_2025.pdf", "invoice_2026.pdf"]);
    expect(smartQueryMetaFor(created.id)?.matchCount).toBe(2);

    // Update condition to match STL extension instead
    updateSmartCollection(created.id, {
      name: "3D Parts",
      icon: "box",
      roots: [dirA, dirB],
      recursive: true,
      maxDepth: 2,
      matchMode: "all",
      conditions: [{ id: nextConditionId(), field: "extension", op: "in", value: "stl" }],
    });
    const listing2 = await executeSmartCollectionQuery(created.id, false);
    expect(listing2.entries.map((e) => e.name)).toEqual(["gear.stl"]);

    // Duplicate & delete
    const copy = duplicateSmartCollection(created.id);
    expect(copy).toBeDefined();
    expect(smartCollections().length).toBe(2);
    expect(deleteSmartCollection(created.id)).toBe(true);
    expect(deleteSmartCollection(copy!.id)).toBe(true);
    expect(smartCollections().length).toBe(0);
  } finally {
    FileSystem.deleteEntries([fixture]);
  }
});

test("selectConditions matches only checked conditions using matchMode and sorts checked first", async () => {
  const fixture = makeTempFixture("select-conds");
  try {
    FileSystem.writeTextFile(`${fixture}\\alpha.pdf`, "a");
    FileSystem.writeTextFile(`${fixture}\\beta.txt`, "b");
    FileSystem.writeTextFile(`${fixture}\\gamma.stl`, "c");

    const sorted = sortConditionsSelectedFirst([
      { id: "c1", field: "extension", op: "in", value: "stl", enabled: false },
      { id: "c2", field: "extension", op: "in", value: "pdf", enabled: true },
      { id: "c3", field: "name", op: "contains", value: "beta", enabled: false },
      { id: "c4", field: "name", op: "contains", value: "alpha", enabled: true },
    ]);
    expect(sorted.map((c) => c.id)).toEqual(["c2", "c4", "c1", "c3"]);

    // Rejects when selectConditions is on but 0 conditions are checked
    expect(
      validateSmartCollectionDraft({
        name: "Empty Checked",
        icon: "sparkles",
        roots: [fixture],
        recursive: false,
        maxDepth: 1,
        matchMode: "all",
        selectConditions: true,
        conditions: [{ id: "u1", field: "extension", op: "in", value: "pdf", enabled: false }],
      }),
    ).not.toBe(null);

    setSmartCollectionsForTest([]);
    const col = createSmartCollection({
      name: "Selected Subset",
      icon: "sparkles",
      roots: [fixture],
      recursive: false,
      maxDepth: 1,
      matchMode: "any",
      selectConditions: true,
      conditions: [
        { id: "u1", field: "extension", op: "in", value: "stl", enabled: false },
        { id: "u2", field: "extension", op: "in", value: "pdf", enabled: true },
        { id: "u3", field: "extension", op: "in", value: "txt", enabled: true },
      ],
    });
    // Saved list automatically puts checked conditions first
    expect(col.conditions.map((c) => c.id)).toEqual(["u2", "u3", "u1"]);

    // Only checked pdf + txt match (stl is unchecked -> ignored)
    const res = await executeSmartCollectionQuery(col.id, false);
    expect(res.entries.map((e) => e.name).sort()).toEqual(["alpha.pdf", "beta.txt"]);
  } finally {
    FileSystem.deleteEntries([fixture]);
  }
});
