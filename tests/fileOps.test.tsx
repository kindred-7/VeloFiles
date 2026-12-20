// E2E tests for file transfer, conflicts, undo/redo, tags, batch rename, drag & drop, and folder sizes.
import { expect, open, test } from "nsh/test";
import { FileSystem } from "explorer-fs";
import { renameSelectionEnd } from "../src/components/InlineRenameInput";
import { formatBytes, pathToFileUrl } from "../src/format";
import { createExternalDrop } from "../src/components/file-list/fileListInteractions";
import { externalDropMode, internalDropMode } from "../src/store/dropMode";
import { APP_ENTRY, DESKTOP, enterFolder } from "./testHelpers";

// Keep file-operation tests off the developer's real Windows clipboard.
const clipboardDesktop = {
  ...DESKTOP,
  modules: {
    "os-shell": {
      "OsShell.writeFileClipboard": 1,
      "OsShell.clipboardSequence": 1,
    },
  },
};

test("publishes the selected paths and preferred effect for copy and cut", async () => {
  const writes: unknown[] = [];
  const app = await open(APP_ENTRY, {
    ...DESKTOP,
    modules: {
      "os-shell": {
        "OsShell.writeFileClipboard": (...args: unknown[]) => writes.push(args),
      },
    },
  });
  await app.waitFor("App.tsx");
  await app.press("label:App.tsx");
  await app.keyboard.press("mod+c");
  await app.keyboard.press("mod+x");
  const file = FileSystem.currentDir() + "\\App.tsx";
  expect(writes).toEqual([[[file], false, 0], [[file], true, 0]]);
});

test("does not move a file after another app replaces the cut", async () => {
  let reads = 0;
  const app = await open(APP_ENTRY, {
    ...DESKTOP,
    modules: {
      "os-shell": {
        "OsShell.writeFileClipboard": 1,
        "OsShell.clipboardSequence": 2,
      },
      nsh: { "Clipboard.readFiles": () => { reads++; return []; } },
    },
  });
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "clipboard-" + Date.now());
  try {
    const dest = FileSystem.createDir(root, "destination");
    FileSystem.createFile(root, "sample.txt");
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:sample.txt");
    await app.press("label:sample.txt");
    await app.keyboard.press("mod+x");
    await enterFolder(app, dest);
    await app.waitFor("This folder is empty");
    const before = reads;
    await app.keyboard.press("mod+v");
    await app.waitUntil(() => reads > before);
    expect((await FileSystem.listDir(dest, true)).entries.length).toBe(0);
    expect((await FileSystem.listDir(root, true)).entries.some((e) => e.name === "sample.txt")).toBe(true);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("supports Ctrl+Z / Ctrl+Y undo and redo for rename and copy", async () => {
  const app = await open(APP_ENTRY, clipboardDesktop);
  await app.waitFor("App.tsx");

  const tempBase = `${FileSystem.currentDir()}\\.nsh`;
  const undoDir = FileSystem.createDir(tempBase, `undo-test-${Date.now()}`);
  FileSystem.createFile(undoDir, "alpha.txt");

  try {
    await enterFolder(app, undoDir);
    await app.waitFor("alpha.txt");

    // Select alpha.txt and rename it inline via F2 (no modal dialog, stem pre-selected, Escape cancels)
    await app.press("label:alpha.txt");
    await app.waitFor("1 selected");
    await app.keyboard.press("f2");
    await app.waitFor("id:inline-rename-input");
    expect(app.shows("id:dialog-name-input")).toBe(false);
    await app.keyboard.press("escape");
    await app.waitFor("id:inline-rename-input", { state: "gone" });
    await app.waitFor("label:alpha.txt");

    // Re-enter inline rename; verify stem selection calculation and commit rename via Enter
    expect(renameSelectionEnd("46abdc885a643700841f7f5f5340b192 - Copy.gif", false)).toBe(39);
    expect(renameSelectionEnd("Screenshots", true)).toBe(11);
    expect(renameSelectionEnd(".gitignore", false)).toBe(10);

    await app.keyboard.press("f2");
    await app.waitFor("id:inline-rename-input");
    await app.keyboard.press("mod+a");
    await app.keyboard.press("backspace");
    await app.type("id:inline-rename-input", "beta.txt");
    await app.submit("id:inline-rename-input");
    await app.waitFor("id:inline-rename-input", { state: "gone" });
    await app.waitFor("beta.txt");

    // Ctrl+Z undoes rename back to alpha.txt; Ctrl+Y redoes back to beta.txt
    await app.keyboard.press("mod+z");
    await app.waitFor("alpha.txt");
    await app.keyboard.press("mod+y");
    await app.waitFor("beta.txt");

    // Copy & Paste creates "beta - Copy.txt"; Ctrl+Z deletes the copy; Ctrl+Y recreates it
    await app.press("label:beta.txt");
    await app.keyboard.press("mod+c");
    await app.keyboard.press("mod+v");
    await app.waitFor("beta - Copy.txt");

    await app.keyboard.press("mod+z");
    await app.waitFor("beta - Copy.txt", { state: "gone" });

    await app.keyboard.press("mod+y");
    await app.waitFor("beta - Copy.txt");

    await app.waitUntil(() => app.texts().some((text) => text.includes("Redid") && text.includes("Copy")));
    // Replace the redo output with a different file at the same path.
    const copy = undoDir + "\\beta - Copy.txt";
    FileSystem.renameEntry(copy, "saved.txt");
    FileSystem.createFile(undoDir, "beta - Copy.txt");
    await app.keyboard.press("mod+z");
    await app.waitUntil(() => app.texts().some((text) => text.includes("Undo stopped")));
    expect((await FileSystem.statEntries([copy])).length).toBe(1);
  } finally {
    try {
      FileSystem.deleteEntries([undoDir]);
    } catch {
      // Ignore cleanup errors
    }
  }
});

test("redo without a copy snapshot leaves the preceding undo available", async () => {
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "redo-snapshot-" + Date.now());
  try {
    const original = FileSystem.createFile(root, "item.txt");
    let recycled = 0;
    const app = await open(APP_ENTRY, {
      ...clipboardDesktop,
      modules: {
        ...clipboardDesktop.modules,
        "os-shell": {
          ...clipboardDesktop.modules["os-shell"],
          "OsShell.trashEntriesAsync": (...args: unknown[]) => {
            const [path] = args[0] as string[];
            FileSystem.renameEntry(path, "recycled-" + ++recycled + ".txt");
            return 1;
          },
        },
        "explorer-fs": {
          "FileSystem.transferEntriesAsync": () => {
            const [copy] = FileSystem.copyEntriesDetailed([original], root);
            return { completed: [{ from: original, to: copy.to }] };
          },
        },
      },
    });
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:item.txt");
    await app.press("label:item.txt");
    await app.keyboard.press("mod+c");
    await app.keyboard.press("mod+v");
    await app.waitFor("label:item - Copy.txt");
    await app.keyboard.press("mod+v");
    await app.waitFor("label:item - Copy (2).txt");
    await app.keyboard.press("mod+z");
    await app.waitFor("label:recycled-1.txt");
    await app.keyboard.press("mod+y");
    await app.waitUntil(() => app.texts().some((text) => text.includes("without a verification snapshot")));
    await app.waitFor("label:item - Copy (2).txt");
    await app.keyboard.press("mod+z");
    await app.waitFor("label:item - Copy.txt", { state: "gone" });
    expect(app.shows("label:item - Copy (2).txt")).toBe(true);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("assigns colored file tags, filters via Sidebar Tags view, and searches tag:red in Launcher", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");

  // Select App.tsx and assign the Red tag via the CommandBar tag menu
  await app.press("label:App.tsx");
  expect(app.texts().some((t) => t.startsWith("1 selected"))).toBe(true);
  await app.press("label:Assign tags");
  await app.waitFor("Clear tags");
  await app.press("label:Red");

  // Switch to the Tags tab inside Favorites and open the Red Tag view -> App.tsx must appear
  await app.press("label:Tags tab");
  await app.waitFor("label:Tag Red");
  await app.press("label:Tag Red");
  await app.waitFor("Red Tag");
  await app.waitFor("App.tsx");

  // External Quick Launcher tag:red query should also surface App.tsx via Alt+Space
  await app.keyboard.press("alt+space");
  await app.waitFor("id:launcher-search-input");
  await app.type("id:launcher-search-input", "tag:red");
  await app.waitFor("Open Red Tag view");
  await app.keyboard.press("escape");
  await app.waitFor("id:launcher-search-input", { state: "gone" });

  // Clear the Red tag -> Red Tag view becomes empty
  await app.press("label:App.tsx");
  await app.press("label:Assign tags");
  await app.waitFor("Clear tags");
  await app.press("label:Clear tags");
  await app.waitFor("No Red-tagged items");

  // Toggling Colored file tags off in Settings hides the Tags tab cleanly
  await app.press("label:Settings");
  await app.waitFor("id:settings-view");
  await app.press("id:settings-nav-files");
  await app.waitFor("Colored file tags");
  await app.press("label:Enable colored file tags");
  await app.waitFor("label:Tags tab", { state: "gone" });
  await app.press("label:Enable colored file tags");
  await app.waitFor("label:Tags tab");
  await app.press("label:Close Settings tab");
  await app.waitFor("id:settings-view", { state: "gone" });
});

test("moves tags to the other pane and restores their paths on undo and redo", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "tag-transfer-" + Date.now());
  try {
    const source = FileSystem.createDir(root, "source");
    const dest = FileSystem.createDir(root, "destination");
    const file = FileSystem.createFile(source, "tagged.txt");
    const moved = dest + "\\tagged.txt";
    const tagPaths = () => Object.keys(JSON.parse(app.storage()["explorer.tags.v1"] ?? "{}"));
    await enterFolder(app, dest);
    await app.waitFor("This folder is empty");
    await app.press("label:Dual pane >> nth=0");
    await app.waitFor("id:pane-right");
    await enterFolder(app, source);
    await app.waitFor("label:tagged.txt");
    await app.press("label:tagged.txt");
    await app.press("label:Assign tags");
    await app.press("label:Red");
    await app.waitUntil(() => tagPaths().includes(file.toLowerCase()));

    await app.rightClick("label:tagged.txt");
    await app.press("label:Move to other pane");
    await app.waitUntil(() => tagPaths().includes(moved.toLowerCase()));
    expect(tagPaths().includes(file.toLowerCase())).toBe(false);
    expect((await FileSystem.listDir(dest, true)).entries.length).toBe(1);
    await app.keyboard.press("mod+z");
    await app.waitUntil(() => tagPaths().includes(file.toLowerCase()));
    expect((await FileSystem.listDir(dest, true)).entries.length).toBe(0);
    await app.keyboard.press("mod+y");
    await app.waitUntil(() => tagPaths().includes(moved.toLowerCase()));
    expect((await FileSystem.listDir(source, true)).entries.length).toBe(0);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("partially completed cut can be undone, redone and retried for remaining files", async () => {
  const app = await open(APP_ENTRY, clipboardDesktop);
  await app.waitFor("App.tsx");
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "partial-transfer-" + Date.now());
  try {
    const source = FileSystem.createDir(root, "source");
    const dest = FileSystem.createDir(root, "destination");
    FileSystem.createFile(source, "a.txt");
    const missing = FileSystem.createFile(source, "b.txt");
    await enterFolder(app, source);
    await app.waitFor("label:b.txt");
    await app.press("label:a.txt");
    await app.keyboard.press("mod+a");
    await app.waitFor("2 selected");
    await app.keyboard.press("mod+x");
    await enterFolder(app, dest);
    await app.waitFor("This folder is empty");
    FileSystem.deleteEntries([missing]);
    await app.keyboard.press("mod+v");
    await app.waitFor("label:a.txt");
    await app.waitUntil(() => app.texts().some((text) => text.includes("Moved 1 of 2")));
    await app.keyboard.press("mod+z");
    await app.waitFor("This folder is empty");
    expect((await FileSystem.listDir(source, true)).entries[0].name).toBe("a.txt");
    await app.keyboard.press("mod+y");
    await app.waitFor("label:a.txt");

    FileSystem.createFile(source, "b.txt");
    await app.keyboard.press("mod+v");
    await app.waitFor("label:b.txt");
    expect((await FileSystem.listDir(dest, true)).entries.length).toBe(2);
    await app.keyboard.press("mod+z");
    await app.waitFor("label:b.txt", { state: "gone" });
    expect((await FileSystem.listDir(dest, true)).entries[0].name).toBe("a.txt");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("a failed link prompts once and continues the same copy after Skip", async () => {
  const root = FileSystem.createDir(
    FileSystem.currentDir() + "\\.nsh",
    "link-prompt-" + Date.now(),
  );
  try {
    const source = FileSystem.createDir(root, "source");
    const dest = FileSystem.createDir(root, "destination");
    const link = source + "\\logs";
    const calls: string[] = [];
    let skipped = false;
    const app = await open(APP_ENTRY, {
      ...DESKTOP,
      modules: {
        ...clipboardDesktop.modules,
        "explorer-fs": {
          "FileSystem.startTransferJob": () => {
            calls.push("start");
            return 92;
          },
          "FileSystem.pollTransferJob": () => ({
            jobId: 92,
            state: skipped ? "done" : "running",
            totalItems: 1,
            processedItems: skipped ? 1 : 0,
            currentName: "source",
            totalBytes: 0,
            transferredBytes: 0,
            linkIssue: skipped ? null : { path: link, error: "Access denied", skipItem: null },
            skippedLinks: skipped ? 1 : 0,
            completed: skipped
              ? [{ from: source, to: dest + "\\source", copySnapshot: "snapshot" }]
              : [],
            overwrittenDestinations: [],
            skippedCount: 0,
            skippedSources: [],
            error: null,
          }),
          "FileSystem.skipTransferLink": () => {
            calls.push("skip");
            skipped = true;
          },
          "FileSystem.cancelTransferJob": () => {
            calls.push("cancel");
          },
          "FileSystem.releaseTransferJob": () => {
            calls.push("release");
          },
        },
      },
    });
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:source");
    await app.press("label:source");
    await app.keyboard.press("mod+c");
    await enterFolder(app, dest);
    await app.waitFor("This folder is empty");
    app.onDialog((dialog) => {
      expect(dialog.message).toContain(link);
      expect(dialog.message).toContain("Access denied");
      return "Skip";
    });
    await app.keyboard.press("mod+v");
    await app.waitUntil(() => app.texts().some((text) => text.includes("Skipped links: 1")));
    expect(calls).toEqual(["start", "skip", "release"]);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("blocks deleting the destination during a copy and requires a manual retry", async () => {
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "copy-busy-" + Date.now());
  try {
    const dest = FileSystem.createDir(root, "destination");
    FileSystem.createFile(root, "source.txt");
    let cancelled = false;
    let trashStarts = 0;
    let trashFinished = false;
    const app = await open(APP_ENTRY, {
      ...DESKTOP,
      modules: {
        "os-shell": {
          ...clipboardDesktop.modules["os-shell"],
          "OsShell.startTrashJob": () => {
            trashStarts++;
            return 81;
          },
          "OsShell.pollTrashJob": () => ({
            jobId: 81,
            state: "done",
            totalItems: 1,
            processedItems: 1,
            totalBytes: 0,
            processedBytes: 0,
            currentName: "destination",
            error: null,
          }),
          "OsShell.releaseTrashJob": () => {
            trashFinished = true;
          },
        },
        "explorer-fs": {
          "FileSystem.startTransferJob": () => 80,
          "FileSystem.pollTransferJob": () => ({
            jobId: 80,
            state: cancelled ? "cancelled" : "running",
            totalItems: 1,
            processedItems: 0,
            totalBytes: 2,
            transferredBytes: 1,
            currentName: "source.txt",
            completed: [],
            overwrittenDestinations: [],
            skippedCount: 0,
            skippedSources: [],
            error: null,
          }),
          "FileSystem.cancelTransferJob": () => {
            cancelled = true;
          },
          "FileSystem.releaseTransferJob": () => {},
        },
      },
    });
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:source.txt");
    await app.press("label:source.txt");
    await app.keyboard.press("mod+c");
    await enterFolder(app, dest);
    await app.waitFor("This folder is empty");
    await app.keyboard.press("mod+v");
    await app.waitFor("id:transfer-progress-banner");
    await enterFolder(app, root);
    await app.waitFor("label:destination");
    await app.press("label:destination");
    await app.keyboard.press("mod+d");
    await app.waitUntil(() => app.texts().some((text) => text.includes("Operation blocked")));
    expect(trashStarts).toBe(0);
    await app.press("id:transfer-cancel-btn");
    await app.waitFor("id:transfer-progress-banner", { state: "gone" });
    expect(trashStarts).toBe(0);
    await app.press("label:source.txt");
    await app.press("label:destination");
    await app.keyboard.press("mod+d");
    await app.waitUntil(() => trashFinished);
    expect(trashStarts).toBe(1);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("a committed copy with cleanup errors leaves only unprocessed paths on the cut clipboard", async () => {
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "cut-cleanup-" + Date.now());
  try {
    const src = FileSystem.createDir(root, "source");
    const dest = FileSystem.createDir(root, "dest");
    const pending = FileSystem.createFile(src, "a.txt");
    const committed = FileSystem.createFile(src, "b.txt");
    const backup = dest + "\\previous";
    const plans: string[][] = [];
    const app = await open(APP_ENTRY, {
      ...clipboardDesktop,
      modules: {
        ...clipboardDesktop.modules,
        "explorer-fs": {
          "FileSystem.startTransferJob": (items: { source: string }[]) => {
            plans.push(items.map((item) => item.source));
            return 91;
          },
          "FileSystem.pollTransferJob": () => ({
            jobId: 91, state: "error", totalBytes: 2, transferredBytes: 1,
            totalItems: 2, processedItems: 1, currentName: "a.txt",
            completed: [{
              from: committed, to: dest + "\\b.txt",
              cleanup: { stage: "source", backupPath: backup, detail: "in use" },
            }],
            overwrittenDestinations: [dest + "\\b.txt"],
            skippedCount: 0, skippedSources: [], error: "Could not read file: denied",
          }),
          "FileSystem.releaseTransferJob": () => {},
        },
      },
    });
    await app.waitFor("App.tsx");
    await enterFolder(app, src);
    await app.waitFor("label:b.txt");
    await app.press("label:a.txt");
    await app.keyboard.press("mod+a");
    await app.waitFor("2 selected");
    await app.keyboard.press("mod+x");
    await enterFolder(app, dest);
    await app.waitFor("This folder is empty");
    await app.keyboard.press("mod+v");
    await app.waitUntil(() => app.texts().some((text) =>
      text.includes("Copy kept") && text.includes(backup) && text.includes("denied"),
    ));
    await app.keyboard.press("mod+v");
    await app.waitUntil(() => plans.length === 2);
    expect(plans[1]).toEqual([pending]);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("move undo consumes a committed restore with a cleanup warning and keeps both tags", async () => {
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "undo-cleanup-" + Date.now());
  try {
    const source = FileSystem.createDir(root, "source");
    const dest = FileSystem.createDir(root, "destination");
    const original = FileSystem.createFile(source, "item.txt");
    const moved = dest + "\\item.txt";
    let attempts = 0;
    const app = await open(APP_ENTRY, {
      ...clipboardDesktop,
      modules: {
        ...clipboardDesktop.modules,
        "explorer-fs": {
          "FileSystem.moveExactAsync": () => {
            attempts++;
            FileSystem.copyEntries([moved], source);
            return { stage: "source", detail: "file locked" };
          },
        },
      },
    });
    await app.waitFor("App.tsx");
    await enterFolder(app, source);
    await app.waitFor("label:item.txt");
    await app.press("label:item.txt");
    await app.press("label:Assign tags");
    await app.press("label:Red");
    const tags = () => Object.keys(JSON.parse(app.storage()["explorer.tags.v1"] ?? "{}"));
    await app.waitUntil(() => tags().includes(original.toLowerCase()));
    await app.keyboard.press("mod+x");
    await enterFolder(app, dest);
    await app.waitFor("This folder is empty");
    await app.keyboard.press("mod+v");
    await app.waitUntil(() => tags().includes(moved.toLowerCase()));
    await enterFolder(app, source);
    await app.waitFor("This folder is empty");
    await app.keyboard.press("mod+z");
    await app.waitFor("label:item.txt");
    await app.waitUntil(() => app.texts().some((text) =>
      text.includes("Copy kept at “" + original + "”") && text.includes(moved) && text.includes("file locked"),
    ));
    expect(tags()).toContain(original.toLowerCase());
    expect(tags()).toContain(moved.toLowerCase());
    await app.keyboard.press("mod+y");
    await app.keyboard.press("mod+z");
    expect(attempts).toBe(1);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("retries a partially blocked move undo without replaying files already restored", async () => {
  const app = await open(APP_ENTRY, clipboardDesktop);
  await app.waitFor("App.tsx");
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "partial-undo-" + Date.now());
  try {
    const source = FileSystem.createDir(root, "source");
    const dest = FileSystem.createDir(root, "destination");
    FileSystem.createFile(source, "a.txt");
    FileSystem.createFile(source, "b.txt");
    await enterFolder(app, source);
    await app.waitFor("label:b.txt");
    await app.press("label:a.txt");
    await app.keyboard.press("mod+a");
    await app.keyboard.press("mod+x");
    await enterFolder(app, dest);
    await app.waitFor("This folder is empty");
    await app.keyboard.press("mod+v");
    await app.waitFor("label:b.txt");

    // b is restored first. A new a at the source prevents the second restore.
    const conflict = FileSystem.createFile(source, "a.txt");
    await app.keyboard.press("mod+z");
    await app.waitFor("label:b.txt", { state: "gone" });
    expect((await FileSystem.listDir(dest, true)).entries[0].name).toBe("a.txt");
    expect((await FileSystem.listDir(source, true)).entries.length).toBe(2);
    FileSystem.deleteEntries([conflict]);
    await app.keyboard.press("mod+z");
    await app.waitFor("This folder is empty");
    await app.keyboard.press("mod+y");
    await app.waitFor("label:a.txt");
    await app.keyboard.press("mod+y");
    await app.waitFor("label:b.txt");
    expect((await FileSystem.listDir(source, true)).entries.length).toBe(0);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("cutting a folder preserves nested tags at the collision-resolved destination", async () => {
  const app = await open(APP_ENTRY, clipboardDesktop);
  await app.waitFor("App.tsx");
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "folder-tags-" + Date.now());
  try {
    const source = FileSystem.createDir(root, "source");
    const folder = FileSystem.createDir(source, "docs");
    const file = FileSystem.createFile(folder, "notes.txt");
    const dest = FileSystem.createDir(root, "destination");
    FileSystem.createDir(dest, "docs");
    const tagPaths = () => Object.keys(JSON.parse(app.storage()["explorer.tags.v1"] ?? "{}"));
    await enterFolder(app, folder);
    await app.waitFor("label:notes.txt");
    await app.press("label:notes.txt");
    await app.press("label:Assign tags");
    await app.press("label:Red");
    await app.waitUntil(() => tagPaths().includes(file.toLowerCase()));
    await enterFolder(app, source);
    await app.waitFor("label:docs");
    await app.press("label:docs");
    await app.keyboard.press("mod+x");
    await enterFolder(app, dest);
    await app.keyboard.press("mod+v");
    await app.waitFor("id:transfer-conflict-dialog");
    await app.press("id:conflict-keep-both");
    await app.waitFor("label:docs - Copy");
    const moved = (dest + "\\docs - Copy\\notes.txt").toLowerCase();
    await app.waitUntil(() => tagPaths().includes(moved));
    expect(tagPaths().includes(file.toLowerCase())).toBe(false);
    await app.keyboard.press("mod+z");
    await app.waitUntil(() => tagPaths().includes(file.toLowerCase()));
    expect(tagPaths().includes(moved)).toBe(false);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("resolves copy and move name conflicts with Overwrite, Skip, Keep both, and Apply to all", async () => {
  const curDir = FileSystem.currentDir();
  const app = await open(APP_ENTRY, clipboardDesktop);
  await app.waitFor("App.tsx");
  const root = FileSystem.createDir(curDir + "\\.nsh", "conflict-e2e-" + Date.now());
  try {
    const src = FileSystem.createDir(root, "source");
    const dst = FileSystem.createDir(root, "dest");

    const makeNonEmpty = (dir: string, name: string) => {
      const copied = FileSystem.transferEntries([curDir + "\\nsh.json"], dir, "copy");
      return FileSystem.renameEntry(copied.completed[0].to, name);
    };

    makeNonEmpty(src, "a.txt");
    makeNonEmpty(src, "b.txt");
    makeNonEmpty(src, "c.txt");
    makeNonEmpty(src, "d.txt");
    FileSystem.createFile(dst, "a.txt");
    FileSystem.createFile(dst, "b.txt");
    FileSystem.createFile(dst, "c.txt");

    const nonEmptySize = (await FileSystem.inspectProperties(curDir + "\\nsh.json")).totalBytes;

    await enterFolder(app, src);
    await app.waitFor("label:d.txt");
    await app.press("label:a.txt");
    await app.keyboard.press("mod+a");
    await app.keyboard.press("mod+c");

    await enterFolder(app, dst);
    await app.waitFor("label:c.txt");
    await app.keyboard.press("mod+v");

    await app.waitFor("id:transfer-conflict-dialog");
    await app.waitFor("Destination already has “a.txt”");
    await app.press("id:conflict-overwrite");

    await app.waitFor("Destination already has “b.txt”");
    await app.press("id:conflict-skip");

    await app.waitFor("Destination already has “c.txt”");
    await app.press("id:conflict-keep-both");

    await app.waitFor("id:transfer-conflict-dialog", { state: "gone" });
    await app.waitFor("label:d.txt");
    await app.waitFor("label:c - Copy.txt");

    const dstEntries = new Map(
      (await FileSystem.listDir(dst, true)).entries.map((e) => [e.name, e.size]),
    );
    expect(dstEntries.get("a.txt")).toBe(nonEmptySize);
    expect(dstEntries.get("b.txt")).toBe(0);
    expect(dstEntries.get("c.txt")).toBe(0);
    expect(dstEntries.get("c - Copy.txt")).toBe(nonEmptySize);
    expect(dstEntries.get("d.txt")).toBe(nonEmptySize);

    const batchSrc = FileSystem.createDir(root, "batch-src");
    makeNonEmpty(batchSrc, "x.txt");
    makeNonEmpty(batchSrc, "y.txt");
    FileSystem.createFile(dst, "x.txt");
    FileSystem.createFile(dst, "y.txt");

    await enterFolder(app, batchSrc);
    await app.waitFor("label:y.txt");
    await app.press("label:x.txt");
    await app.keyboard.press("mod+a");
    await app.keyboard.press("mod+x");

    await enterFolder(app, dst);
    await app.waitFor("label:y.txt");
    await app.keyboard.press("mod+v");

    await app.waitFor("id:transfer-conflict-dialog");
    await app.waitFor("Conflict 1 of 2");
    await app.press("label:Apply to all remaining conflicts");
    await app.press("id:conflict-overwrite");
    await app.waitFor("id:transfer-conflict-dialog", { state: "gone" });

    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("Moved 2 items")),
    );
    expect((await FileSystem.listDir(batchSrc, true)).entries.length).toBe(0);
    const afterBatch = new Map(
      (await FileSystem.listDir(dst, true)).entries.map((e) => [e.name, e.size]),
    );
    expect(afterBatch.get("x.txt")).toBe(nonEmptySize);
    expect(afterBatch.get("y.txt")).toBe(nonEmptySize);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("typing replaces the default new folder name", async () => {
  const app = await open(APP_ENTRY, {
    ...DESKTOP,
    storage: { "explorer.prefs.v1": JSON.stringify({ newFolderDialog: true }) },
  });
  await app.waitFor("App.tsx");
  await app.keyboard.press("mod+shift+n");
  await app.waitFor("id:dialog-name-input");
  expect(app.value("id:dialog-name-input")).toBe("New folder");
  await app.keyboard.press("x");
  await app.keyboard.press("y");
  expect(app.value("id:dialog-name-input")).toBe("xy");
});

test("batch renames multiple selected files with F2, live preview, and Ctrl+Z / Ctrl+Y undo", async () => {
  const curDir = FileSystem.currentDir();
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");
  const root = FileSystem.createDir(curDir + "\\.nsh", "batch-rename-e2e-" + Date.now());
  try {
    FileSystem.createFile(root, "IMG_01.txt");
    FileSystem.createFile(root, "IMG_02.txt");
    FileSystem.createFile(root, "IMG_03.txt");

    await enterFolder(app, root);
    await app.waitFor("label:IMG_03.txt");

    await app.press("label:IMG_01.txt");
    await app.keyboard.press("mod+a");
    await app.waitFor("3 selected");
    await app.keyboard.press("f2");

    await app.waitFor("id:batch-rename-dialog");
    await app.waitFor("Batch rename 3 items");

    await app.type("id:batch-find-input", "IMG_");
    await app.type("id:batch-replace-input", "Photo_");
    await app.waitFor("Photo_01.txt");
    await app.waitFor("Photo_02.txt");
    await app.waitFor("Photo_03.txt");

    await app.press("id:batch-rename-submit");
    await app.waitFor("id:batch-rename-dialog", { state: "gone" });
    await app.waitFor("label:Photo_01.txt");
    await app.waitFor("label:Photo_03.txt");

    // Ctrl+Z undoes all 3 renames together; Ctrl+Y redoes all 3 together
    await app.keyboard.press("mod+z");
    await app.waitFor("label:IMG_01.txt");
    await app.waitFor("label:IMG_03.txt");

    await app.keyboard.press("mod+y");
    await app.waitFor("label:Photo_01.txt");
    await app.waitFor("label:Photo_03.txt");

    // Reopen via F2 (all 3 remain selected after undo/redo), switch to Numbering mode
    await app.keyboard.press("f2");
    await app.waitFor("id:batch-rename-dialog");
    await app.press("id:batch-mode-number");
    await app.type("id:batch-base-input", "Trip");
    await app.waitFor("Trip_01.txt");
    await app.waitFor("Trip_03.txt");
    await app.press("id:batch-rename-submit");
    await app.waitFor("id:batch-rename-dialog", { state: "gone" });
    await app.waitFor("label:Trip_01.txt");
    await app.waitFor("label:Trip_03.txt");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("drop modes respect volume boundaries, explicit modifiers and native move negotiation", () => {
  const src = ["C:\\source\\a", "c:/source/b"];
  expect(internalDropMode(src, "C:\\target", false, false)).toBe("move");
  expect(internalDropMode(src, "D:\\target", false, false)).toBe("copy");
  expect(internalDropMode(src, "D:\\target", false, true)).toBe("move");
  expect(internalDropMode(src, "C:\\target", true, false)).toBe("copy");
  expect(internalDropMode(src, "C:\\target", true, true)).toBe(null);
  expect(internalDropMode([...src, "D:\\b"], "C:\\", false, false)).toBe("copy");
  const share = ["\\\\server\\share\\folder"];
  expect(internalDropMode(share, "\\\\SERVER\\share", false, false)).toBe("move");
  expect(internalDropMode(share, "\\\\server\\other", false, false)).toBe("copy");
  expect(externalDropMode()).toBe("copy");
  expect(externalDropMode(["text/plain"])).toBe("copy");
  expect(externalDropMode(["application/x-velofiles-move"])).toBe("move");
});

test("external drops copy into breadcrumbs and directory tabs without changing the active path", async () => {
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "external-crumb-" + Date.now());
  try {
    const parent = FileSystem.createDir(root, "DropParent");
    const current = FileSystem.createDir(parent, "DropCurrent");
    const sibling = FileSystem.createDir(root, "DropSibling");
    FileSystem.createFile(current, "visible.txt");
    const first = FileSystem.createFile(root, "crumb.txt");
    const second = FileSystem.createFile(root, "tab.txt");
    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, sibling);
    await app.waitFor("This folder is empty");
    await app.press("label:New tab");
    await app.waitFor("Recent locations");
    await enterFolder(app, current);
    await app.waitFor("label:visible.txt");
    await app.dropFiles("label:Navigate to DropParent", [pathToFileUrl(first)]);
    await app.waitUntil(() => app.texts().some((t) => t.includes("Copied 1 item to DropParent")));
    await app.dropFiles("role:tab[DropSibling]", [pathToFileUrl(second)]);
    await app.waitUntil(() => app.texts().some((t) => t.includes("Copied 1 item to DropSibling")));
    const names = async (dir: string) =>
      (await FileSystem.listDir(dir, true)).entries.map((e) => e.name);
    expect(await names(parent)).toContain("crumb.txt");
    expect(await names(sibling)).toContain("tab.txt");
    expect(await names(root)).toContain("crumb.txt");
    expect(await names(root)).toContain("tab.txt");
    expect(app.shows("label:visible.txt")).toBe(true);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("breadcrumb drops move folders and Ctrl-copy files to an ancestor", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "crumb-" + Date.now());
  try {
    const parent = FileSystem.createDir(root, "DMCM");
    const current = FileSystem.createDir(parent, "P1DC4");
    const folder = FileSystem.createDir(current, "P310C");
    FileSystem.createFile(folder, "nested.txt");
    FileSystem.createFile(current, "report.txt");
    await enterFolder(app, current);
    await app.waitFor("label:P310C");
    const dragToParent = async (name: string) => {
      const from = app.layout("label:" + name)!;
      const to = app.layout("label:Navigate to DMCM")!;
      await app.dragAndHold("label:" + name, {
        x: to.x + to.width / 2 - (from.x + from.width / 2),
        y: to.y + to.height / 2 - (from.y + from.height / 2),
      });
    };
    const names = async (dir: string) =>
      (await FileSystem.listDir(dir, true)).entries.map((e) => e.name);
    await dragToParent("P310C");
    await app.waitFor("Move to DMCM");
    await app.drop();
    await app.waitFor("label:P310C", { state: "gone" });
    expect(await names(parent + "\\P310C")).toContain("nested.txt");
    await app.keyboard.down("ctrl");
    await dragToParent("report.txt");
    await app.waitFor("Copy to DMCM");
    await app.drop();
    await app.keyboard.up("ctrl");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Copied 1 item to DMCM")));
    expect(await names(parent)).toContain("report.txt");
    expect(await names(current)).toEqual(["report.txt"]);

    // Pressing Ctrl after reaching the target still copies on release.
    FileSystem.createFile(current, "late.txt");
    await app.keyboard.press("f5");
    await app.waitFor("label:late.txt");
    await dragToParent("late.txt");
    await app.waitFor("Move to DMCM");
    await app.keyboard.down("ctrl");
    await app.drop();
    await app.keyboard.up("ctrl");
    for (let i = 0; i < 50 && !(await names(parent)).includes("late.txt"); i++) {
      await app.wait(40);
    }
    expect(await names(parent)).toContain("late.txt");
    expect(await names(current)).toContain("late.txt");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("moves a folder into a sibling folder in a long details list", async () => {
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "siblings-" + Date.now());
  try {
    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    for (const name of ["crank", "doc", "ec-box", "hyperframe", "lin_bus", "nsh", "nsh-dasi", "nsh-si"]) {
      FileSystem.createDir(root, name);
    }
    for (let i = 0; i < 50; i++) FileSystem.createDir(root, "other-" + i);
    const files = FileSystem.createDir(root, "previous");
    for (let i = 0; i < 30; i++) FileSystem.createFile(files, "example-" + i + ".txt");
    await enterFolder(app, files);
    await app.waitFor("label:example-1.txt");
    await enterFolder(app, root);
    await app.waitFor("label:nsh-dasi");
    const from = app.layout("label:doc")!;
    const to = app.layout("label:nsh-dasi")!;
    await app.dragAndHold("label:doc", {
      x: to.x + 145 - (from.x + from.width / 2),
      y: to.y + to.height / 2 - (from.y + from.height / 2),
    });
    await app.waitFor("Move to nsh-dasi");
    await app.scroll("id:pane-left-list", 32);
    await app.waitFor("Move to nsh-si");
    await app.scroll("id:pane-left-list", -32);
    await app.waitFor("Move to nsh-dasi");
    await app.drop();
    await app.waitFor("label:doc", { state: "gone" });
    expect((await FileSystem.listDir(root + "\\nsh-dasi", true)).entries.map((e) => e.name)).toContain("doc");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("drags files into a subfolder (move & Ctrl-copy) and across tabs with Undo", async () => {
  const curDir = FileSystem.currentDir();
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");
  const root = FileSystem.createDir(curDir + "\\.nsh", "dragdrop-e2e-" + Date.now());
  try {
    const destSub = FileSystem.createDir(root, "dest-sub");
    const otherTabDir = FileSystem.createDir(curDir + "\\.nsh", "dragdrop-tab-" + Date.now());
    try {
      FileSystem.createFile(root, "dragme.txt");

      await enterFolder(app, root);
      await app.waitFor("label:dest-sub");
      await app.waitFor("label:dragme.txt");

      // 1. Drag dragme.txt up onto dest-sub -> shows ghost + moves file
      const srcBox1 = app.layout("label:dragme.txt")!;
      const subBox1 = app.layout("label:dest-sub")!;
      await app.dragAndHold("label:dragme.txt", {
        x: subBox1.x + subBox1.width / 2 - (srcBox1.x + srcBox1.width / 2),
        y: subBox1.y + subBox1.height / 2 - (srcBox1.y + srcBox1.height / 2),
      });
      await app.waitFor("id:file-drag-ghost");
      await app.waitFor("Move to dest-sub");
      await app.drop();

      await app.waitFor("label:dragme.txt", { state: "gone" });
      expect((await FileSystem.listDir(destSub, true)).entries.map((e) => e.name)).toContain(
        "dragme.txt",
      );

      // Ctrl+Z undoes the drag-move back into root
      await app.keyboard.press("mod+z");
      await app.waitFor("label:dragme.txt");
      expect((await FileSystem.listDir(destSub, true)).entries.length).toBe(0);

      // 2. Ctrl-drag copies dragme.txt into dest-sub while keeping source
      const srcBox2 = app.layout("label:dragme.txt")!;
      const subBox2 = app.layout("label:dest-sub")!;
      await app.keyboard.down("ctrl");
      await app.dragAndHold("label:dragme.txt", {
        x: subBox2.x + subBox2.width / 2 - (srcBox2.x + srcBox2.width / 2),
        y: subBox2.y + subBox2.height / 2 - (srcBox2.y + srcBox2.height / 2),
      });
      await app.waitFor("Copy to dest-sub");
      await app.drop();
      await app.keyboard.up("ctrl");

      await app.waitUntil(
        () => app.texts().some((t) => t.includes("Copied 1 item to dest-sub")),
      );
      expect((await FileSystem.listDir(root, true)).entries.map((e) => e.name)).toContain(
        "dragme.txt",
      );
      expect((await FileSystem.listDir(destSub, true)).entries.map((e) => e.name)).toContain(
        "dragme.txt",
      );

      // 2b. Ctrl-dragging back onto the same source pane must NOT duplicate the file in place
      await app.keyboard.down("ctrl");
      await app.dragAndHold("label:dragme.txt", { x: 0, y: 120 });
      await app.waitFor("id:file-drag-ghost");
      await app.drop();
      await app.keyboard.up("ctrl");
      expect((await FileSystem.listDir(root, true)).entries.map((e) => e.name).sort()).toEqual([
        "dest-sub",
        "dragme.txt",
      ]);

      // 3. Open second tab at otherTabDir, switch back to root tab, and drag dragme.txt onto second tab
      await app.press("label:New tab");
      await app.waitFor("Recent locations");
      await enterFolder(app, otherTabDir);
      await app.waitFor("This folder is empty");

      const rootName = root.split("\\").pop() ?? root;
      const otherName = otherTabDir.split("\\").pop() ?? otherTabDir;
      await app.press(`label:${rootName}`);
      await app.waitFor("label:dragme.txt");

      const srcBox3 = app.layout("label:dragme.txt")!;
      const tabBox = app.layout(`role:tab[${otherName}]`)!;
      expect(tabBox).not.toBeNull();
      await app.dragAndHold("label:dragme.txt", {
        x: tabBox.x + tabBox.width / 2 - (srcBox3.x + srcBox3.width / 2),
        y: tabBox.y + tabBox.height / 2 - (srcBox3.y + srcBox3.height / 2),
      });
      await app.waitFor("id:file-drag-ghost");
      await app.waitFor(`Move to ${otherName}`);
      await app.drop();

      await app.waitFor("label:dragme.txt", { state: "gone" });
      expect((await FileSystem.listDir(otherTabDir, true)).entries.map((e) => e.name)).toContain(
        "dragme.txt",
      );
    } finally {
      FileSystem.deleteEntries([otherTabDir]);
    }
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("calculates folder sizes on demand, sorts by size, and supports auto-calculate setting", async () => {
  const curDir = FileSystem.currentDir();
  const stamp = Date.now();
  const root = FileSystem.createDir(curDir + "\\.nsh", "folder-size-e2e-" + stamp);
  const autoRoot = FileSystem.createDir(curDir + "\\.nsh", "folder-size-auto-" + stamp);
  try {
    const smallDir = FileSystem.createDir(root, "small-dir");
    FileSystem.createFile(smallDir, "empty.txt");

    const largeDir = FileSystem.createDir(root, "large-dir");
    FileSystem.copyEntries([curDir + "\\App.tsx", curDir + "\\README.md"], largeDir);
    const largeProps = await FileSystem.inspectProperties(largeDir);
    const largeFormatted = formatBytes(largeProps.totalBytes);

    const autoNested = FileSystem.createDir(autoRoot, "auto-sub");
    FileSystem.copyEntries([curDir + "\\App.tsx"], autoNested);
    const autoProps = await FileSystem.inspectProperties(autoNested);
    const autoFormatted = formatBytes(autoProps.totalBytes);

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:small-dir");
    await app.waitFor("label:large-dir");

    // 1. Calculate all folder sizes via CommandBar Sort menu and verify same-folder selection
    // updates never cancel the in-flight scan before results arrive.
    await app.press("label:Sort");
    await app.waitFor("label:Calculate folder sizes");
    await app.press("label:Calculate folder sizes");
    await app.press("label:small-dir");
    await app.waitFor(largeFormatted);
    await app.waitFor("0 B");

    await app.press("label:Sort by Size");
    await app.press("label:large-dir");
    await app.waitFor(`1 selected (${largeFormatted})`);

    // 3. Enable Auto-calculate folder sizes in Settings and verify auto-population
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-view");
    await app.type("id:settings-search-input", "folder size");
    await app.waitFor("Auto-calculate folder sizes");
    await app.press("label:Auto-calculate folder sizes");

    await enterFolder(app, autoRoot);
    await app.waitFor("label:auto-sub");
    await app.waitFor(autoFormatted);
  } finally {
    FileSystem.deleteEntries([root, autoRoot]);
  }
});

test("warns before permanent delete when Recycle Bin reports item is too large", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(curDir + "\\.nsh", "recycle-overflow-" + Date.now());
  try {
    FileSystem.createFile(root, "huge-archive.bin");
    const limitBytes = 22524 * 1024 * 1024;
    let confirmFallback = false;

    const app = await open(APP_ENTRY, {
      ...DESKTOP,
      modules: {
        "os-shell": {
          "OsShell.startTrashJob": () => 42,
          "OsShell.pollTrashJob": () => ({
            jobId: 42,
            state: "error",
            totalItems: 1,
            processedItems: 0,
            totalBytes: 0,
            processedBytes: 0,
            currentName: "huge-archive.bin",
            error: `RECYCLE_TOO_LARGE:${limitBytes}`,
          }),
          "OsShell.releaseTrashJob": () => {},
        },
      },
    });
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:huge-archive.bin");

    app.onDialog((dialog) => {
      if (dialog.title?.includes("Too large for the Recycle Bin")) {
        expect(dialog.message).toContain("21.9 GB");
        return confirmFallback ? "Delete permanently" : "Cancel";
      }
      return "Move to Recycle Bin";
    });

    // 1. User chooses Move to Recycle Bin -> secondary warning pops up -> Cancel preserves file
    await app.press("label:huge-archive.bin");
    await app.press("label:Move to Recycle Bin");
    await app.waitUntil(() => app.dialogs().length >= 1);
    expect(app.shows("label:huge-archive.bin")).toBe(true);

    // 2. User confirms permanent delete -> file is deleted and notice accurately says permanently deleted
    confirmFallback = true;
    await app.press("label:Move to Recycle Bin");
    await app.waitFor("label:huge-archive.bin", { state: "gone" });
    await app.waitFor("1 item permanently deleted");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("shows live non-blocking delete progress banner and supports cancelling mid-delete", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(curDir + "\\.nsh", "delete-progress-" + Date.now());
  try {
    FileSystem.createDir(root, "big-folder");
    FileSystem.createFile(root, "keep-me.txt");
    let jobCancelled = false;

    const app = await open(APP_ENTRY, {
      ...DESKTOP,
      modules: {
        "explorer-fs": {
          "FileSystem.startDeleteJob": () => 77,
          "FileSystem.pollDeleteJob": () => ({
            jobId: 77,
            state: jobCancelled ? "cancelled" : "running",
            totalItems: 100,
            processedItems: 35,
            totalBytes: 1024 * 1024 * 100,
            deletedBytes: 1024 * 1024 * 35,
            currentName: "chunk_035.bin",
            removedTopLevel: [],
            error: null,
          }),
          "FileSystem.cancelDeleteJob": () => {
            jobCancelled = true;
          },
          "FileSystem.releaseDeleteJob": () => {},
        },
      },
    });
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:big-folder");

    app.onDialog(() => "Delete permanently");
    await app.press("label:big-folder");
    await app.keyboard.press("shift+delete");

    // Progress banner shows live delete heading, current file, and cancel button without blocking selection
    await app.waitFor("id:transfer-progress-banner");
    expect(app.texts().some((t) => t.includes("Deleting big-folder") && t.includes("chunk_035.bin"))).toBe(true);
    await app.press("label:keep-me.txt");
    expect(app.shows("id:transfer-progress-banner")).toBe(true);

    // Clicking Cancel cancels the background delete job and removes the banner
    await app.press("id:transfer-cancel-btn");
    await app.waitFor("id:transfer-progress-banner", { state: "gone" });
    await app.waitFor("Deletion cancelled");
    expect(jobCancelled).toBe(true);

  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("hands off to native OLE external drag when dragging a file outside the window bounds", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(curDir + "\\.nsh", "drag-out-e2e-" + Date.now());
  try {
    FileSystem.createFile(root, "share-me.png");
    let handedOffPaths: string[] = [];

    const app = await open(APP_ENTRY, {
      ...DESKTOP,
      modules: {
        "os-shell": {
          "OsShell.startExternalFileDrag": async (paths: string[]) => {
            handedOffPaths = paths;
            return { effect: "copy", cancelled: false };
          },
        },
      },
    });
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:share-me.png");

    const srcBox = app.layout("label:share-me.png")!;
    // Drag past the left edge of the window (starting from the row center) so OLE drag-out takes over cleanly
    await app.dragAndHold("label:share-me.png", {
      x: -(srcBox.x + srcBox.width / 2) - 40,
      y: 0,
    });
    await app.waitUntil(() => handedOffPaths.length === 1);
    expect(handedOffPaths[0].toLowerCase().endsWith("share-me.png")).toBe(true);
    expect(app.shows("id:file-drag-ghost")).toBe(false);
    await app.drop();
    expect(app.shows("label:share-me.png")).toBe(true);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

for (const mode of ["Details", "List", "Small icons", "Columns view"]) {
  test(`external file drops target the hovered folder in ${mode}`, async () => {
    const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "ext-drop-" + Date.now());
    try {
      const pane = FileSystem.createDir(root, "pane");
      const folder = FileSystem.createDir(pane, "drop-target");
      const source = FileSystem.createFile(root, "external file.txt");
      const app = await open(APP_ENTRY, DESKTOP);
      await app.waitFor("App.tsx");
      await enterFolder(app, pane);
      await app.waitFor("label:drop-target");
      if (mode === "Columns view") {
        await app.press("label:Columns view >> nth=0");
        await app.waitFor("id:columns-view");
      } else if (mode !== "Details") {
        await app.press("id:view-menu-trigger");
        await app.waitFor(`label:${mode}`);
        await app.press(`label:${mode}`);
        await app.waitFor(mode === "List" ? "id:pane-left-compact-list" : "id:pane-left-grid");
      }
      await app.waitFor("label:drop-target");
      await app.dropFiles("label:drop-target", [pathToFileUrl(source)]);
      await app.waitUntil(() => app.texts().some((t) => t.includes("Copied 1 item to")));
      const names = async (dir: string) => (await FileSystem.listDir(dir, true)).entries.map((e) => e.name);
      expect(await names(folder)).toEqual(["external file.txt"]);
      expect(await names(pane)).toEqual(["drop-target"]);
      expect(await names(root)).toContain("external file.txt");
    } finally {
      FileSystem.deleteEntries([root]);
    }
  });
}

for (const action of ["F2", "context menu"]) {
  test(`renames a non-first Details row via ${action}`, async () => {
    const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "多文件-" + Date.now());
    const names = ["Report clear.DC1.txt", "Report clear.DC2.txt", "Report clear.DC3.txt", "Report.A.txt"];
    try {
      for (const name of names) FileSystem.createFile(root, name);
      const app = await open(APP_ENTRY, DESKTOP);
      await app.waitFor("App.tsx");
      await enterFolder(app, root);
      const row = "label:" + names[1];
      await app.waitFor(row);
      if (action === "F2") {
        await app.press(row);
        await app.waitFor("1 selected");
        await app.keyboard.press("f2");
      } else {
        await app.rightClick(row);
        await app.waitFor("label:Rename");
        await app.press("label:Rename >> nth=1");
      }
      await app.waitFor("id:inline-rename-input");
      await app.wait(500);
      expect(app.value("id:inline-rename-input")).toBe(names[1]);
      await app.keyboard.press("mod+a");
      await app.keyboard.press("backspace");
      await app.type("id:inline-rename-input", "changed.txt");
      await app.submit("id:inline-rename-input");
      await app.waitFor("label:changed.txt");
      expect(app.shows("label:" + names[0])).toBe(true);
    } finally {
      FileSystem.deleteEntries([root]);
    }
  });
}

test("external file drops return to the current folder over files and blank space", async () => {
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "drop-pane-" + Date.now());
  try {
    const pane = FileSystem.createDir(root, "pane");
    const folder = FileSystem.createDir(pane, "child");
    FileSystem.createFile(pane, "existing.txt");
    const entries = (await FileSystem.listDir(pane, true)).entries;
    const child = entries.find((e) => e.isDir)!;
    const file = entries.find((e) => !e.isDir)!;
    const drag = createExternalDrop(() => pane);
    drag.enter(child);
    expect(drag.hovered(child)).toBe(true);
    expect(drag.target()).toBe(folder);
    drag.leave();
    expect(drag.target()).toBe("");
    drag.enter(file);
    expect(drag.target()).toBe(pane);
    drag.leave();
    drag.enter();
    expect(drag.target()).toBe(pane);
    drag.leave();

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, pane);
    await app.waitFor("label:existing.txt");
    const a = FileSystem.createFile(root, "over-file.txt");
    const b = FileSystem.createFile(root, "over-blank.txt");
    await app.dropFiles("label:existing.txt", [pathToFileUrl(a)]);
    await app.waitFor("label:over-file.txt");
    await app.dropFiles("id:pane-left-row-gutter >> nth=0", [pathToFileUrl(b)]);
    await app.waitFor("label:over-blank.txt");
    expect((await FileSystem.listDir(folder, true)).entries.length).toBe(0);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("supports Ctrl+D as a default shortcut alias for moving selected items to Recycle Bin", async () => {
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "ctrl-d-trash-" + Date.now());
  try {
    const first = FileSystem.createFile(root, "trash-via-ctrl-d.txt");
    FileSystem.createFile(root, "stay-while-editing.txt");
    const trashedBatches: string[][] = [];

    const app = await open(APP_ENTRY, {
      ...DESKTOP,
      modules: {
        "os-shell": {
          "OsShell.startTrashJob": (paths: string[]) => {
            trashedBatches.push([...paths]);
            FileSystem.deleteEntries(paths);
            return 91;
          },
          "OsShell.pollTrashJob": () => ({
            jobId: 91,
            state: "done",
            totalItems: 1,
            processedItems: 1,
            totalBytes: 0,
            processedBytes: 0,
            currentName: "trash-via-ctrl-d.txt",
            error: null,
          }),
          "OsShell.releaseTrashJob": () => {},
        },
      },
    });
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:trash-via-ctrl-d.txt");

    // Select a file and press Ctrl+D -> moves to Recycle Bin
    await app.press("label:trash-via-ctrl-d.txt");
    await app.keyboard.press("mod+d");
    await app.waitFor("label:trash-via-ctrl-d.txt", { state: "gone" });
    expect(trashedBatches).toEqual([[first]]);

    // While typing inside an input (when: "notEditing"), Ctrl+D must not delete selected files
    await app.press("label:stay-while-editing.txt");
    await app.keyboard.press("mod+f");
    await app.keyboard.press("mod+d");
    await app.waitFor("label:stay-while-editing.txt");
    expect(trashedBatches.length).toBe(1);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});
