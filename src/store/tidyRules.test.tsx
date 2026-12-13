// Unit tests for Auto-Tidy template expansion, Dry-Run planning, execution, and atomic Ctrl+Z batch undo/redo.
import { expect, test } from "nsh/test";
import { FileSystem, type FileEntry } from "explorer-fs";
import {
  clearTagsOnPaths,
  createTidyRule,
  executeTidyPlan,
  hasTag,
  isTempDownloadEntry,
  planFolderTidy,
  redoLastAction,
  resolveTidyDestDir,
  resolveTidyRenameTarget,
  setTidyRulesForTest,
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
