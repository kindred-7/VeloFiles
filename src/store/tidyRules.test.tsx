// Unit tests for Auto-Tidy template expansion, Dry-Run planning, execution, and atomic Ctrl+Z batch undo/redo.
import { expect, test } from "nsh/test";
import { FileSystem, type FileEntry } from "explorer-fs";
import {
  clearTagsOnPaths,
  clearTidyAuditLog,
  createSmartCollection,
  createTidyRule,
  executeTidyPlan,
  exportSmartRulesJson,
  flushAutoWatchFolderNow,
  hasTag,
  importSmartRulesJson,
  isTempDownloadEntry,
  planFolderTidy,
  previewSmartRulesJson,
  redoLastAction,
  resolveTidyDestDir,
  resolveTidyRenameTarget,
  rollbackTidyAuditEntry,
  setSmartCollectionsEnabled,
  setSmartCollectionsForTest,
  setTidyAutoWatchEnabled,
  setTidyEnabled,
  setTidyRulesForTest,
  smartCollections,
  tidyAuditLog,
  tidyRules,
  undoLastAction,
  validateTidyRuleDraft,
} from "./index";

function makeTempFixture(tag: string): string {
  const base = FileSystem.currentDir();
  return FileSystem.createDir(
    base,
    `.tidy_unit_${tag}_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
  );
}

test("template resolvers expand date/category/ext/name tokens and skip temp downloads", () => {
  const sample: FileEntry = {
    name: "invoice.pdf",
    path: "C:\\Downloads\\invoice.pdf",
    isDir: false,
    isHidden: false,
    size: 1024,
    modifiedMs: Date.UTC(2026, 11, 13, 12, 0, 0),
    extension: "pdf",
    kind: "document",
  };
  expect(resolveTidyDestDir("{category}\\{year}-{month}", sample, "C:\\Downloads")).toBe(
    "C:\\Downloads\\Documents\\2026-12",
  );
  const now = new Date();
  const nowYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const nowYmd = `${nowYm}-${String(now.getDate()).padStart(2, "0")}`;
  const oldSample: FileEntry = { ...sample, modifiedMs: Date.UTC(2020, 0, 5, 12, 0, 0) };
  expect(resolveTidyDestDir("{nowYear}-{nowMonth}", oldSample, "C:\\Downloads")).toBe(
    `C:\\Downloads\\${nowYm}`,
  );
  expect(resolveTidyDestDir("D:\\Archive\\{nowYear}-{nowMonth}-{nowDay}", oldSample, "C:\\Downloads")).toBe(
    `D:\\Archive\\${nowYmd}`,
  );
  expect(resolveTidyRenameTarget("{year}-{month}_{name}", sample)).toBe("2026-12_invoice.pdf");

  const tempEntry: FileEntry = {
    ...sample,
    name: "bigfile.zip.crdownload",
    extension: "crdownload",
    kind: "file",
  };
  expect(isTempDownloadEntry(tempEntry)).toBe(true);
  expect(isTempDownloadEntry(sample)).toBe(false);
});

test("validateTidyRuleDraft enforces folder, name, destination, and regex validity", () => {
  const dir = FileSystem.currentDir();
  expect(
    validateTidyRuleDraft({
      name: "",
      enabled: true,
      targetFolder: dir,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [],
      action: { kind: "move", destTemplate: "Images", conflictPolicy: "keepBoth" },
    }),
  ).not.toBe(null);

  expect(
    validateTidyRuleDraft({
      name: "Bad Move",
      enabled: true,
      targetFolder: dir,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [],
      action: { kind: "move", destTemplate: "   ", conflictPolicy: "keepBoth" },
    }),
  ).not.toBe(null);

  expect(
    validateTidyRuleDraft({
      name: "Good Rule",
      enabled: true,
      targetFolder: dir,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [{ id: "c1", field: "name", op: "regex", value: "^photo_\\d+\\.png$" }],
      action: { kind: "move", destTemplate: "{category}", conflictPolicy: "keepBoth" },
    }),
  ).toBe(null);
});

test("planFolderTidy + executeTidyPlan moves, renames, tags atomically and Ctrl+Z undoes everything cleanly", async () => {
  const fixture = makeTempFixture("atomic");
  try {
    const installerPath = `${fixture}\\setup.exe`;
    const photoPath = `${fixture}\\vacation.png`;
    const notePath = `${fixture}\\important.txt`;
    const downloadingPath = `${fixture}\\archive.zip.crdownload`;
    FileSystem.writeTextFile(installerPath, "mz");
    FileSystem.writeTextFile(photoPath, "png");
    FileSystem.writeTextFile(notePath, "notes");
    FileSystem.writeTextFile(downloadingPath, "partial");

    setTidyRulesForTest([]);
    createTidyRule({
      name: "Move Installers",
      enabled: true,
      targetFolder: fixture,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [{ id: "c1", field: "extension", op: "in", value: "exe" }],
      action: { kind: "move", destTemplate: "Installers", conflictPolicy: "keepBoth" },
    });
    createTidyRule({
      name: "Rename Photos",
      enabled: true,
      targetFolder: fixture,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [{ id: "c2", field: "extension", op: "in", value: "png" }],
      action: { kind: "rename", nameTemplate: "pic_{name}" },
    });
    createTidyRule({
      name: "Tag Notes",
      enabled: true,
      targetFolder: fixture,
      recursive: false,
      maxDepth: 1,
      matchMode: "any",
      conditions: [
        { id: "c3", field: "extension", op: "in", value: "txt" },
        { id: "c4", field: "name", op: "contains", value: "archive" },
      ],
      action: { kind: "tag", color: "green" },
    });

    const plan = await planFolderTidy(fixture);
    expect(plan.items.length).toBe(3);
    expect(plan.skippedTempCount).toBe(1);

    const res = await executeTidyPlan(plan);
    expect(res.appliedCount).toBe(3);
    expect(res.movedCount).toBe(1);
    expect(res.renamedCount).toBe(1);
    expect(res.taggedCount).toBe(1);
    expect(res.undoable).toBe(true);

    // Verify new state on disk & tags
    const movedStats = await FileSystem.statEntries([
      `${fixture}\\Installers\\setup.exe`,
      `${fixture}\\pic_vacation.png`,
      installerPath,
      photoPath,
    ]);
    const movedNames = movedStats.map((s) => s.name).sort();
    expect(movedNames).toEqual(["pic_vacation.png", "setup.exe"]);
    expect(hasTag(notePath, "green")).toBe(true);

    // Atomic Undo should restore setup.exe, vacation.png, remove green tag, AND delete empty Installers folder!
    await undoLastAction();
    const restoredStats = await FileSystem.statEntries([
      installerPath,
      photoPath,
      `${fixture}\\Installers`,
      `${fixture}\\pic_vacation.png`,
    ]);
    const restoredNames = restoredStats.map((s) => s.name).sort();
    expect(restoredNames).toEqual(["setup.exe", "vacation.png"]);
    expect(hasTag(notePath, "green")).toBe(false);

    // Atomic Redo should re-create Installers/, re-move setup.exe, re-rename photo, and re-add green tag!
    await redoLastAction();
    const redoneStats = await FileSystem.statEntries([
      `${fixture}\\Installers\\setup.exe`,
      `${fixture}\\pic_vacation.png`,
    ]);
    expect(redoneStats.length).toBe(2);
    expect(hasTag(notePath, "green")).toBe(true);

    clearTagsOnPaths([notePath]);
  } finally {
    FileSystem.deleteEntries([fixture]);
  }
});

test("background Auto-Watch respects opt-in gates, writes audit log, and supports one-click rollback", async () => {
  const fixture = makeTempFixture("autowatch");
  try {
    const samplePath = `${fixture}\\new_model.stl`;
    FileSystem.writeTextFile(samplePath, "solid cube");

    clearTidyAuditLog();
    setTidyRulesForTest([]);
    createTidyRule({
      name: "Auto Sort STL",
      enabled: true,
      autoWatch: true,
      targetFolder: fixture,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [{ id: "aw1", field: "extension", op: "in", value: "stl" }],
      action: { kind: "move", destTemplate: "Auto3D", conflictPolicy: "keepBoth" },
    });

    // Master Auto-Tidy OFF (even if Smart Collections & Auto-Watch are ON): flush must do nothing
    setSmartCollectionsEnabled(true);
    setTidyEnabled(false);
    setTidyAutoWatchEnabled(true);
    await flushAutoWatchFolderNow(fixture);
    expect((await FileSystem.statEntries([samplePath])).length).toBe(1);
    expect(tidyAuditLog().length).toBe(0);

    // Master Auto-Tidy ON, Auto-Watch OFF: flush must do nothing
    setSmartCollectionsEnabled(false);
    setTidyEnabled(true);
    setTidyAutoWatchEnabled(false);
    await flushAutoWatchFolderNow(fixture);
    expect((await FileSystem.statEntries([samplePath])).length).toBe(1);
    expect(tidyAuditLog().length).toBe(0);

    // Master Auto-Tidy ON + Auto-Watch ON: flush moves file automatically and logs an "auto" audit entry
    setTidyAutoWatchEnabled(true);
    await flushAutoWatchFolderNow(fixture);
    expect((await FileSystem.statEntries([`${fixture}\\Auto3D\\new_model.stl`])).length).toBe(1);
    expect(tidyAuditLog().length).toBe(1);
    expect(tidyAuditLog()[0].trigger).toBe("auto");

    // One-click audit rollback restores file and removes empty Auto3D folder
    const ok = await rollbackTidyAuditEntry(tidyAuditLog()[0].id);
    expect(ok).toBe(true);
    expect(tidyAuditLog()[0].rolledBack).toBe(true);
    const restored = await FileSystem.statEntries([samplePath, `${fixture}\\Auto3D`]);
    expect(restored.map((r) => r.name)).toEqual(["new_model.stl"]);
  } finally {
    setTidyAutoWatchEnabled(false);
    setTidyEnabled(false);
    setSmartCollectionsEnabled(false);
    clearTidyAuditLog();
    FileSystem.deleteEntries([fixture]);
  }
});

test("exportSmartRulesJson / previewSmartRulesJson / importSmartRulesJson round-trips cleanly", () => {
  const cur = FileSystem.currentDir();
  setSmartCollectionsForTest([]);
  setTidyRulesForTest([]);

  createSmartCollection({
    name: "Exported Smart",
    icon: "sparkles",
    roots: [cur],
    recursive: true,
    maxDepth: 2,
    matchMode: "all",
    conditions: [{ id: "ec1", field: "extension", op: "in", value: "md" }],
  });
  createTidyRule({
    name: "Exported Rule",
    enabled: true,
    autoWatch: true,
    targetFolder: cur,
    recursive: false,
    maxDepth: 1,
    matchMode: "all",
    conditions: [{ id: "er1", field: "extension", op: "in", value: "tmp2" }],
    action: { kind: "move", destTemplate: "Out", conflictPolicy: "keepBoth" },
  });

  const json = exportSmartRulesJson();
  const prev = previewSmartRulesJson(json);
  expect(prev.valid).toBe(true);
  expect(prev.collectionsCount).toBe(1);
  expect(prev.tidyRulesCount).toBe(1);

  expect(previewSmartRulesJson("{bad json").valid).toBe(false);
  expect(previewSmartRulesJson(JSON.stringify({ version: 1, collections: [], tidyRules: [] })).valid).toBe(false);

  // Merge duplicates with fresh IDs
  const merged = importSmartRulesJson(json, "merge");
  expect(merged.collectionsImported).toBe(1);
  expect(merged.rulesImported).toBe(1);
  expect(smartCollections().length).toBe(2);
  expect(tidyRules().length).toBe(2);

  // Replace resets back to exact bundle count
  const replaced = importSmartRulesJson(json, "replace");
  expect(replaced.collectionsImported).toBe(1);
  expect(replaced.rulesImported).toBe(1);
  expect(smartCollections().length).toBe(1);
  expect(tidyRules().length).toBe(1);
  expect(tidyRules()[0].autoWatch).toBe(true);

  // Selective export includes only requested IDs, and scoped replace preserves the other type
  const onlyColJson = exportSmartRulesJson({
    collectionIds: [smartCollections()[0].id],
    tidyRuleIds: [],
  });
  const onlyColPrev = previewSmartRulesJson(onlyColJson);
  expect(onlyColPrev.valid).toBe(true);
  expect(onlyColPrev.collectionsCount).toBe(1);
  expect(onlyColPrev.tidyRulesCount).toBe(0);

  importSmartRulesJson(onlyColJson, "replace", "smart");
  expect(smartCollections().length).toBe(1);
  expect(tidyRules().length).toBe(1);
});
