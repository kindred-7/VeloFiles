// Headless desktop E2E tests for opt-in Smart Collections (`smart://`), Settings toggle, Sidebar, and Rule Editor.
import { expect, open, test } from "nsh/test";
import { FileSystem } from "explorer-fs";
import { APP_ENTRY, DESKTOP, enterFolder } from "./testHelpers";

function makeTempFixture(tag: string): string {
  const base = FileSystem.currentDir();
  return FileSystem.createDir(
    base,
    `.smart_e2e_${tag}_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
  );
}

test("Smart Collections are opt-in: hidden by default, enabled via Settings, and clean up tabs when disabled", async () => {
  const fixture = makeTempFixture("optin");
  try {
    const dirA = FileSystem.createDir(fixture, "folderA");
    const dirB = FileSystem.createDir(fixture, "folderB");
    FileSystem.writeTextFile(`${dirA}\\report_2026.pdf`, "report-a");
    FileSystem.writeTextFile(`${dirA}\\ignore.txt`, "ignore");
    FileSystem.writeTextFile(`${dirB}\\report_2025.pdf`, "report-b");

    const customCollections = [
      {
        id: "e2e-reports",
        name: "E2E Reports",
        icon: "sparkles",
        roots: [dirA, dirB],
        recursive: true,
        maxDepth: 2,
        matchMode: "all",
        conditions: [
          { id: "c1", field: "name", op: "regex", value: "^report_\\d{4}\\.pdf$" },
        ],
      },
    ];

    const app = await open(APP_ENTRY, {
      ...DESKTOP,
      storage: {
        "explorer.smartCollections.v1": JSON.stringify(customCollections),
      },
    });
    await app.waitFor("App.tsx");

    // 1. Hidden by default when smartCollectionsEnabled is false
    expect(await app.count("id:sidebar-smart-section")).toBe(0);

    // 2. Open Settings -> Smart Collections & Rules and enable the toggle
    await app.press("label:Settings");
    await app.waitFor("id:settings-view");
    await app.press("id:settings-nav-smart");
    await app.waitFor("id:settings-smart-toggle");
    await app.press("id:settings-smart-toggle");

    // 3. Sidebar section appears immediately with our collection
    await app.waitFor("id:sidebar-smart-section");
    await app.waitFor("id:sidebar-smart-e2e-reports");

    // 4. Click collection in sidebar -> opens smart:// view with banner & matched files from both roots
    await app.press("id:sidebar-smart-e2e-reports");
    await app.waitFor("id:smart-collection-banner");
    await app.waitFor("report_2026.pdf");
    await app.waitFor("report_2025.pdf");
    expect(await app.count("ignore.txt")).toBe(0);

    // 5. Open Edit Rules dialog from banner and save cleanly
    await app.press("id:smart-banner-edit-btn");
    await app.waitFor("id:smart-collection-dialog");
    await app.press("id:smart-dialog-save-btn");
    await app.waitFor("id:smart-collection-dialog", { state: "gone" });

    // 6. Save-filter-as-Smart-Collection flow from a real folder
    await enterFolder(app, dirA);
    await app.waitFor("report_2026.pdf");
    await app.type("id:search-input", "ignore");
    await app.waitFor("id:save-filter-smart-btn");
    await app.press("id:save-filter-smart-btn");
    await app.waitFor("id:smart-collection-dialog");
    await app.press("id:smart-dialog-save-btn");
    await app.waitFor("id:smart-collection-dialog", { state: "gone" });
    await app.waitFor("id:smart-collection-banner");
    await app.waitFor("ignore.txt");

    // 7. Disable Smart Collections in Settings -> sidebar hides and smart:// tabs are closed/reset
    await app.press("label:Settings");
    await app.waitFor("id:settings-view");
    await app.press("id:settings-nav-smart");
    await app.press("id:settings-smart-toggle");
    await app.waitFor("id:sidebar-smart-section", { state: "gone" });
  } finally {
    FileSystem.deleteEntries([fixture]);
  }
});

test("Folder Auto-Tidy banner previews Dry-Run plan, skips unchecked items, applies tidy, and undoes atomically with Ctrl+Z", async () => {
  const fixture = makeTempFixture("tidy");
  try {
    FileSystem.writeTextFile(`${fixture}\\installer_a.exe`, "exe-a");
    FileSystem.writeTextFile(`${fixture}\\installer_b.exe`, "exe-b");
    FileSystem.writeTextFile(`${fixture}\\keep.txt`, "keep");

    const customTidyRules = [
      {
        id: "e2e-tidy-exe",
        name: "Sort EXE",
        enabled: true,
        targetFolder: fixture,
        recursive: false,
        maxDepth: 1,
        matchMode: "all",
        conditions: [{ id: "tc1", field: "extension", op: "in", value: "exe" }],
        action: { kind: "move", destTemplate: "SortedExe", conflictPolicy: "keepBoth" },
      },
    ];

    const app = await open(APP_ENTRY, {
      ...DESKTOP,
      storage: {
        "explorer.prefs.v1": JSON.stringify({ smartCollectionsEnabled: true }),
        "explorer.tidyRules.v1": JSON.stringify(customTidyRules),
      },
    });
    await app.waitFor("App.tsx");

    // Navigate to fixture folder -> Auto-Tidy banner appears
    await enterFolder(app, fixture);
    await app.waitFor("installer_a.exe");
    await app.waitFor("id:tidy-folder-banner");

    // Open Dry-Run preview dialog -> uncheck installer_b.exe -> Apply Tidy
    await app.press("id:tidy-banner-preview-btn");
    await app.waitFor("id:tidy-dryrun-dialog");
    await app.waitFor("id:tidy-plan-row-installer_a.exe");
    await app.waitFor("id:tidy-plan-row-installer_b.exe");
    await app.press("id:tidy-plan-row-installer_b.exe");
    await app.press("id:tidy-dryrun-apply-btn");
    await app.waitFor("id:tidy-dryrun-dialog", { state: "gone" });

    // installer_a.exe moved into SortedExe/, installer_b.exe remained in fixture
    await app.waitFor("SortedExe");
    await app.waitFor("installer_b.exe");
    expect(await app.count("installer_a.exe")).toBe(0);

    // Ctrl+Z atomically restores installer_a.exe and removes empty SortedExe/ folder
    await app.keyboard.press("mod+z");
    await app.waitFor("installer_a.exe");
    await app.waitFor("SortedExe", { state: "gone" });
  } finally {
    FileSystem.deleteEntries([fixture]);
  }
});
