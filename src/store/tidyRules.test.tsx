// Unit tests for Auto-Tidy template expansion, Dry-Run planning, execution, and atomic Ctrl+Z batch undo/redo.
import { expect, test } from "nsh/test";
import { FileSystem, type FileEntry } from "explorer-fs";
import {
  autoWatchTargets,
  clearTagsOnPaths,
  clearTidyAuditLog,
  createSmartCollection,
  createTidyRule,
  detectTidyRuleCycle,
  dismissNotice,
  executeTidyPlan,
  exportSmartRulesJson,
  flushAutoWatchFolderNow,
  hasTag,
  importSmartRulesJson,
  isTempDownloadEntry,
  planFolderTidy,
  previewImportAutoWatchConflicts,
  previewSmartRulesJson,
  redoLastAction,
  reorderTidyRule,
  resolveTidyDestDir,
  resolveTidyRenameTarget,
  rollbackTidyAuditEntry,
  setSmartCollectionsEnabled,
  setSmartCollectionsForTest,
  setTidyAutoWatchEnabled,
  setTidyAutoWatchNotify,
  setTidyEnabled,
  setTidyRulesForTest,
  smartCollections,
  tidyAuditLog,
  tidyRules,
  toasts,
  toggleTidyRuleAutoWatch,
  toggleTidyRuleEnabled,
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

    // Master Auto-Tidy ON + Auto-Watch ON + Notify ON: flush moves file automatically, logs audit, and shows rollback toast
    while (toasts().length > 0) dismissNotice();
    setTidyAutoWatchNotify(true);
    setTidyAutoWatchEnabled(true);
    await flushAutoWatchFolderNow(fixture);
    expect((await FileSystem.statEntries([`${fixture}\\Auto3D\\new_model.stl`])).length).toBe(1);
    expect(tidyAuditLog().length).toBe(1);
    expect(tidyAuditLog()[0].trigger).toBe("auto");
    expect(toasts().length).toBe(1);
    expect(toasts()[0].action?.label).toBeTruthy();

    // One-click audit rollback restores file and removes empty Auto3D folder
    const ok = await rollbackTidyAuditEntry(tidyAuditLog()[0].id);
    expect(ok).toBe(true);
    expect(tidyAuditLog()[0].rolledBack).toBe(true);
    const restored = await FileSystem.statEntries([samplePath, `${fixture}\\Auto3D`]);
    expect(restored.map((r) => r.name)).toEqual(["new_model.stl"]);

    // With Notify OFF: auto-watch still organizes silently without adding a toast
    while (toasts().length > 0) dismissNotice();
    setTidyAutoWatchNotify(false);
    await flushAutoWatchFolderNow(fixture);
    expect((await FileSystem.statEntries([`${fixture}\\Auto3D\\new_model.stl`])).length).toBe(1);
    expect(toasts().length).toBe(0);
  } finally {
    while (toasts().length > 0) dismissNotice();
    setTidyAutoWatchNotify(true);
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

test("multi-step action pipeline runs rename -> move -> tag sequentially and undoes atomically", async () => {
  const fixture = makeTempFixture("pipeline");
  try {
    const srcPath = `${fixture}\\report.pdf`;
    FileSystem.writeTextFile(srcPath, "quarterly-report");

    // Validation rejects actions placed after Trash
    expect(
      validateTidyRuleDraft({
        name: "Bad Order",
        enabled: true,
        targetFolder: fixture,
        recursive: false,
        maxDepth: 1,
        matchMode: "all",
        conditions: [{ id: "bo1", field: "extension", op: "in", value: "pdf" }],
        action: { kind: "trash" },
        actions: [{ kind: "trash" }, { kind: "tag", color: "blue" }],
      }),
    ).not.toBe(null);

    setTidyRulesForTest([]);
    createTidyRule({
      name: "Rename + Archive + Tag",
      enabled: true,
      targetFolder: fixture,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [{ id: "pl1", field: "extension", op: "in", value: "pdf" }],
      action: { kind: "rename", nameTemplate: "done_{name}" },
      actions: [
        { kind: "rename", nameTemplate: "done_{name}" },
        { kind: "move", destTemplate: "Archived", conflictPolicy: "keepBoth" },
        { kind: "tag", color: "blue" },
      ],
    });

    const plan = await planFolderTidy(fixture);
    expect(plan.items.length).toBe(1);
    expect(plan.items[0].actions.length).toBe(3);
    expect(plan.items[0].destPath).toBe(`${fixture}\\Archived\\done_report.pdf`);
    expect(plan.items[0].tagColors).toEqual(["blue"]);

    const res = await executeTidyPlan(plan);
    expect(res.errors).toEqual([]);
    expect(res.renamedCount).toBe(1);
    expect(res.movedCount).toBe(1);
    expect(res.taggedCount).toBe(1);

    const finalPath = `${fixture}\\Archived\\done_report.pdf`;
    expect((await FileSystem.statEntries([finalPath])).length).toBe(1);
    expect(hasTag(finalPath, "blue")).toBe(true);

    // Ctrl+Z atomically removes tag, moves+renames back to report.pdf, and cleans up empty Archived/
    await undoLastAction();
    const afterUndo = await FileSystem.statEntries([srcPath, finalPath, `${fixture}\\Archived`]);
    expect(afterUndo.map((e) => e.name)).toEqual(["report.pdf"]);
    expect(hasTag(finalPath, "blue")).toBe(false);
    expect(hasTag(srcPath, "blue")).toBe(false);
  } finally {
    clearTagsOnPaths([`${fixture}\\report.pdf`, `${fixture}\\Archived\\done_report.pdf`]);
    clearTidyAuditLog();
    FileSystem.deleteEntries([fixture]);
  }
});

test("cycle protection applies only to Auto-Watch rules and never blocks manual rules", () => {
  const dirA = "C:\\TidyCycleTest\\FolderA";
  const dirB = "C:\\TidyCycleTest\\FolderB";
  const dirC = "C:\\TidyCycleTest\\FolderC";

  // 1. Rename idempotency: already-prefixed filename is NOT prefixed a second time
  const alreadyPrefixed: FileEntry = {
    name: "2026-12_invoice.pdf",
    path: `${dirA}\\2026-12_invoice.pdf`,
    isDir: false,
    isHidden: false,
    size: 512,
    modifiedMs: Date.UTC(2026, 11, 13, 12, 0, 0),
    extension: "pdf",
    kind: "document",
  };
  expect(resolveTidyRenameTarget("{year}-{month}_{name}", alreadyPrefixed)).toBe(
    "2026-12_invoice.pdf",
  );
  const alreadySuffixed: FileEntry = { ...alreadyPrefixed, name: "invoice_done.pdf" };
  expect(resolveTidyRenameTarget("{name}_done", alreadySuffixed)).toBe("invoice_done.pdf");

  setTidyRulesForTest([]);
  try {
    // 2. Manual rules (autoWatch: false) are NEVER blocked, while valid non-bouncing
    //    multi-step moves (A -> B -> C) are allowed even with autoWatch: true
    const validMultiMoveAutoDraft = {
      name: "Auto A -> B -> C",
      enabled: true,
      autoWatch: true,
      targetFolder: dirA,
      recursive: false,
      maxDepth: 1,
      matchMode: "all" as const,
      conditions: [],
      action: { kind: "move" as const, destTemplate: dirB, conflictPolicy: "keepBoth" as const },
      actions: [
        { kind: "move" as const, destTemplate: dirB, conflictPolicy: "keepBoth" as const },
        { kind: "extract" as const, destTemplate: "{name}", trashArchiveAfter: false },
        { kind: "move" as const, destTemplate: dirC, conflictPolicy: "keepBoth" as const },
      ],
    };
    expect(validateTidyRuleDraft(validMultiMoveAutoDraft)).toBe(null);

    // Bouncing move (A -> B -> A) is allowed manually, but blocked when autoWatch is ON
    const bounceMoveDraft = {
      name: "Bounce A -> B -> A",
      enabled: true,
      autoWatch: false,
      targetFolder: dirA,
      recursive: false,
      maxDepth: 1,
      matchMode: "all" as const,
      conditions: [],
      action: { kind: "move" as const, destTemplate: dirB, conflictPolicy: "keepBoth" as const },
      actions: [
        { kind: "move" as const, destTemplate: dirB, conflictPolicy: "keepBoth" as const },
        { kind: "move" as const, destTemplate: dirA, conflictPolicy: "keepBoth" as const },
      ],
    };
    expect(validateTidyRuleDraft(bounceMoveDraft)).toBe(null);
    expect(validateTidyRuleDraft({ ...bounceMoveDraft, autoWatch: true })).not.toBe(null);
    const savedManualBounce = createTidyRule(bounceMoveDraft);
    expect(toggleTidyRuleAutoWatch(savedManualBounce.id, true)).toBe(false);

    // Consecutive duplicate move (A -> B -> B) is blocked for autoWatch as a no-op move
    expect(
      validateTidyRuleDraft({
        ...bounceMoveDraft,
        name: "No-op A -> B -> B",
        autoWatch: true,
        actions: [
          { kind: "move", destTemplate: dirB, conflictPolicy: "keepBoth" },
          { kind: "move", destTemplate: dirB, conflictPolicy: "keepBoth" },
        ],
      }),
    ).not.toBe(null);

    const manualSameDirDraft = {
      name: "Manual Same Dir",
      enabled: true,
      autoWatch: false,
      targetFolder: dirA,
      recursive: false,
      maxDepth: 1,
      matchMode: "all" as const,
      conditions: [],
      action: { kind: "move" as const, destTemplate: dirA, conflictPolicy: "keepBoth" as const },
    };
    expect(validateTidyRuleDraft(manualSameDirDraft)).toBe(null);
    expect(validateTidyRuleDraft({ ...manualSameDirDraft, autoWatch: true })).not.toBe(null);

    setTidyRulesForTest([]);

    // 3. Auto A -> B + Manual B -> A is allowed (manual rule cannot trigger an automatic loop)
    const autoAB = createTidyRule({
      name: "Auto A to B",
      enabled: true,
      autoWatch: true,
      targetFolder: dirA,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [],
      action: { kind: "move", destTemplate: dirB, conflictPolicy: "keepBoth" },
    });
    const manualBA = {
      name: "Manual B to A",
      enabled: true,
      autoWatch: false,
      targetFolder: dirB,
      recursive: false,
      maxDepth: 1,
      matchMode: "all" as const,
      conditions: [],
      action: { kind: "move" as const, destTemplate: dirA, conflictPolicy: "keepBoth" as const },
    };
    expect(detectTidyRuleCycle(manualBA)).toBe(null);
    expect(validateTidyRuleDraft(manualBA)).toBe(null);

    // 4. Auto A -> B + Auto B -> A MUST be blocked
    const autoBADraft = { ...manualBA, name: "Auto B to A", autoWatch: true };
    expect(detectTidyRuleCycle(autoBADraft)).not.toBe(null);
    expect(validateTidyRuleDraft(autoBADraft)).not.toBe(null);

    // Saving B -> A as manual succeeds, then flipping its autoWatch ON via toggleTidyRuleAutoWatch is blocked
    const savedManualBA = createTidyRule(manualBA);
    expect(toggleTidyRuleAutoWatch(savedManualBA.id, true)).toBe(false);
    expect(tidyRules().find((r) => r.id === savedManualBA.id)?.autoWatch).toBe(false);

    // 5. Cross-rule 3-cycle among Auto-Watch rules: A -> B, B -> C, C -> A
    createTidyRule({
      name: "Auto B to C",
      enabled: true,
      autoWatch: true,
      targetFolder: dirB,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [],
      action: { kind: "move", destTemplate: dirC, conflictPolicy: "keepBoth" },
    });
    const autoCADraft = {
      name: "Auto C to A",
      enabled: true,
      autoWatch: true,
      targetFolder: dirC,
      recursive: false,
      maxDepth: 1,
      matchMode: "all" as const,
      conditions: [],
      action: { kind: "move" as const, destTemplate: dirA, conflictPolicy: "keepBoth" as const },
    };
    const threeCycle = detectTidyRuleCycle(autoCADraft);
    expect(threeCycle).not.toBe(null);
    expect(threeCycle?.length).toBe(4);
    expect(validateTidyRuleDraft(autoCADraft)).not.toBe(null);

    // Editing autoAB itself without closing a loop remains valid
    expect(
      validateTidyRuleDraft(
        {
          name: "Auto A to B renamed",
          enabled: true,
          autoWatch: true,
          targetFolder: dirA,
          recursive: false,
          maxDepth: 1,
          matchMode: "all",
          conditions: [],
          action: { kind: "move", destTemplate: dirB, conflictPolicy: "keepBoth" },
        },
        autoAB.id,
      ),
    ).toBe(null);

    // 6. Disabled Auto C -> A cannot be re-enabled while A -> B is auto-watching,
    //    but succeeds once A -> B turns off autoWatch (switches to manual)
    const disabledAutoCA = createTidyRule({ ...autoCADraft, enabled: false });
    expect(toggleTidyRuleEnabled(disabledAutoCA.id, true)).toBe(false);
    expect(tidyRules().find((r) => r.id === disabledAutoCA.id)?.enabled).toBe(false);

    expect(toggleTidyRuleAutoWatch(autoAB.id, false)).toBe(true);
    expect(toggleTidyRuleEnabled(disabledAutoCA.id, true)).toBe(true);
    expect(tidyRules().find((r) => r.id === disabledAutoCA.id)?.enabled).toBe(true);
  } finally {
    setTidyRulesForTest([]);
  }
});

test("autoWatchTargets propagates recursive flag only for enabled Auto-Watch rules", () => {
  const dirA = "C:\\TidyWatchRecursive\\FolderA";
  const dirB = "C:\\TidyWatchRecursive\\FolderB";
  setTidyRulesForTest([]);
  try {
    createTidyRule({
      name: "Top-level Auto",
      enabled: true,
      autoWatch: true,
      targetFolder: dirA,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [],
      action: { kind: "tag", color: "blue" },
    });
    // Manual recursive rule on same folder must NOT promote OS watcher to recursive
    createTidyRule({
      name: "Manual Recursive",
      enabled: true,
      autoWatch: false,
      targetFolder: dirA,
      recursive: true,
      maxDepth: 2,
      matchMode: "all",
      conditions: [],
      action: { kind: "tag", color: "green" },
    });
    expect(autoWatchTargets()).toEqual([{ path: dirA, recursive: false }]);

    // Adding an enabled Auto-Watch recursive rule on dirA upgrades it to recursive: true
    createTidyRule({
      name: "Auto Recursive",
      enabled: true,
      autoWatch: true,
      targetFolder: dirA,
      recursive: true,
      maxDepth: 3,
      matchMode: "all",
      conditions: [],
      action: { kind: "tag", color: "orange" },
    });
    // Disabled Auto-Watch recursive rule on dirB is ignored
    createTidyRule({
      name: "Disabled Auto Recursive",
      enabled: false,
      autoWatch: true,
      targetFolder: dirB,
      recursive: true,
      maxDepth: 2,
      matchMode: "all",
      conditions: [],
      action: { kind: "tag", color: "red" },
    });

    expect(autoWatchTargets()).toEqual([{ path: dirA, recursive: true }]);
  } finally {
    setTidyRulesForTest([]);
  }
});

test("reorderTidyRule updates rule priority order and changes first-match winner in planFolderTidy", async () => {
  const fixture = makeTempFixture("priority");
  try {
    FileSystem.writeTextFile(`${fixture}\\spec.pdf`, "pdf");
    setTidyRulesForTest([]);
    const r1 = createTidyRule({
      name: "Rule First",
      enabled: true,
      targetFolder: fixture,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [{ id: "p1", field: "extension", op: "in", value: "pdf" }],
      action: { kind: "move", destTemplate: "BucketA", conflictPolicy: "keepBoth" },
    });
    const r2 = createTidyRule({
      name: "Rule Second",
      enabled: true,
      targetFolder: fixture,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [{ id: "p2", field: "extension", op: "in", value: "pdf" }],
      action: { kind: "move", destTemplate: "BucketB", conflictPolicy: "keepBoth" },
    });

    const beforePlan = await planFolderTidy(fixture);
    expect(beforePlan.items[0].ruleId).toBe(r1.id);
    expect(beforePlan.items[0].destPath).toBe(`${fixture}\\BucketA\\spec.pdf`);

    reorderTidyRule(r2.id, 0);
    expect(tidyRules().map((r) => r.id)).toEqual([r2.id, r1.id]);

    const afterPlan = await planFolderTidy(fixture);
    expect(afterPlan.items[0].ruleId).toBe(r2.id);
    expect(afterPlan.items[0].destPath).toBe(`${fixture}\\BucketB\\spec.pdf`);
  } finally {
    setTidyRulesForTest([]);
    FileSystem.deleteEntries([fixture]);
  }
});

test("importSmartRulesJson auto-pauses Auto-Watch on imported rules that would close a loop", () => {
  const dirA = "C:\\TidyImportCycle\\FolderA";
  const dirB = "C:\\TidyImportCycle\\FolderB";
  setSmartCollectionsForTest([]);
  setTidyRulesForTest([]);
  try {
    // Bundle containing an Auto-Watch cycle: A -> B and B -> A
    const cycleBundle = JSON.stringify({
      version: 1,
      collections: [],
      tidyRules: [
        {
          id: "imp-a-to-b",
          name: "Imp A to B",
          enabled: true,
          autoWatch: true,
          targetFolder: dirA,
          recursive: false,
          maxDepth: 1,
          matchMode: "all",
          conditions: [],
          action: { kind: "move", destTemplate: dirB, conflictPolicy: "keepBoth" },
        },
        {
          id: "imp-b-to-a",
          name: "Imp B to A",
          enabled: true,
          autoWatch: true,
          targetFolder: dirB,
          recursive: false,
          maxDepth: 1,
          matchMode: "all",
          conditions: [],
          action: { kind: "move", destTemplate: dirA, conflictPolicy: "keepBoth" },
        },
      ],
    });

    const prev = previewSmartRulesJson(cycleBundle);
    expect(prev.valid).toBe(true);
    expect(previewImportAutoWatchConflicts(prev.tidyRules, "replace", "tidy")).toEqual([
      "Imp B to A",
    ]);

    const repRes = importSmartRulesJson(cycleBundle, "replace", "tidy");
    expect(repRes.rulesImported).toBe(2);
    expect(repRes.autoWatchDisabledCount).toBe(1);
    expect(repRes.autoWatchDisabledNames).toEqual(["Imp B to A"]);
    expect(tidyRules().find((r) => r.name === "Imp A to B")?.autoWatch).toBe(true);
    expect(tidyRules().find((r) => r.name === "Imp B to A")?.autoWatch).toBe(false);

    // Merging another Auto B -> A while Auto A -> B already exists must also downgrade autoWatch
    const singleBA = JSON.stringify({
      version: 1,
      collections: [],
      tidyRules: [
        {
          id: "imp-b-to-a-2",
          name: "Imp B to A Merge",
          enabled: true,
          autoWatch: true,
          targetFolder: dirB,
          recursive: false,
          maxDepth: 1,
          matchMode: "all",
          conditions: [],
          action: { kind: "move", destTemplate: dirA, conflictPolicy: "keepBoth" },
        },
      ],
    });
    const mergeRes = importSmartRulesJson(singleBA, "merge", "tidy");
    expect(mergeRes.autoWatchDisabledCount).toBe(1);
    expect(tidyRules().find((r) => r.name === "Imp B to A Merge")?.autoWatch).toBe(false);

    // Importing manual rules (autoWatch: false) forming A -> B & B -> A is never downgraded
    const manualBundle = JSON.stringify({
      version: 1,
      collections: [],
      tidyRules: [
        {
          id: "man-a",
          name: "Manual A",
          enabled: true,
          autoWatch: false,
          targetFolder: dirA,
          recursive: false,
          maxDepth: 1,
          matchMode: "all",
          conditions: [],
          action: { kind: "move", destTemplate: dirB, conflictPolicy: "keepBoth" },
        },
        {
          id: "man-b",
          name: "Manual B",
          enabled: true,
          autoWatch: false,
          targetFolder: dirB,
          recursive: false,
          maxDepth: 1,
          matchMode: "all",
          conditions: [],
          action: { kind: "move", destTemplate: dirA, conflictPolicy: "keepBoth" },
        },
      ],
    });
    const manRes = importSmartRulesJson(manualBundle, "replace", "tidy");
    expect(manRes.autoWatchDisabledCount).toBe(0);
  } finally {
    setTidyRulesForTest([]);
  }
});
