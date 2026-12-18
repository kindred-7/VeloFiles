// Core E2E smoke tests: Explorer shell, navigation, keyboard selection, watchers, search, Recycle Bin, and windows.
import { expect, open, test } from "nsh/test";
import { FileSystem } from "explorer-fs";
import { OsShell } from "os-shell";
import { folderTitleFromPath } from "./src/format";
import {
  createRelaunchCoordinator,
  isWindowsShellNamespacePath,
  parseLaunchTarget,
  parseVirtualShellNamespaceArg,
} from "./src/store";
import { DESKTOP, enterFolder } from "./tests/testHelpers";

test("renders Arke-style explorer shell and lists current project files", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitFor("App.tsx");
  expect(app.texts()).toContain("Home");
  expect(app.texts()).toContain("This PC");
  expect(app.texts()).toContain("nsh.json");
  expect(app.texts()).toContain("Date modified");
  expect(app.texts()).toContain("Type");
  expect(app.texts()).toContain("Size");
});

test("filters files in the current folder and switches view modes", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitFor("App.tsx");

  await app.type("id:search-input", "nsh.json");
  await app.waitFor("README.md", { state: "gone" });
  expect(app.texts()).toContain("nsh.json");

  await app.press("label:Clear filter");
  await app.waitFor("README.md");

  // Toggle to Grid view, Columns view, and back to Details view
  await app.press("label:Grid view >> nth=0");
  expect(app.texts()).toContain("App.tsx");
  await app.press("label:Columns view >> nth=0");
  await app.waitFor("id:columns-view");
  expect(app.texts()).toContain("App.tsx");
  await app.press("label:Details view >> nth=0");
  expect(app.texts()).toContain("Date modified");
});

test("selects a file and inspects it in the details pane", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitFor("nsh.json");

  await app.press("nsh.json");
  await app.press("label:Show details pane");
  await app.waitFor("Quick Look");
  expect(app.texts()).toContain("JSON File");
  expect(app.texts()).not.toContain("Preview");

  await app.press("label:Hide details pane");
  await app.waitFor("Quick Look", { state: "gone" });

  // Also verify toggling details pane & left sidebar while in Columns view
  await app.press("label:Columns view >> nth=0");
  await app.waitFor("id:columns-view");
  await app.press("label:Show details pane");
  await app.waitFor("Quick Look");
  await app.press("label:Hide details pane");
  await app.waitFor("Quick Look", { state: "gone" });

  await app.press("label:Hide sidebar");
  await app.waitFor("This PC", { state: "gone" });
  await app.press("label:Show sidebar");
  await app.waitFor("This PC");
});

test("opens a new Home tab and closes it", async () => {
  const curDirName = folderTitleFromPath(FileSystem.currentDir());
  const app = await open("./App.tsx", DESKTOP);
  await app.waitFor("App.tsx");

  await app.press("label:New tab");
  await app.waitFor("Recent locations");
  await app.waitFor(`label:Close ${curDirName} tab`);
  await app.press(`label:Close ${curDirName} tab`);
  await app.waitFor(`label:Close ${curDirName} tab`, { state: "gone" });
});

test("moves to Recycle Bin without confirmation prompt while keeping confirmation for permanent delete", async () => {
  let trashedPaths: string[] = [];
  const app = await open("./App.tsx", {
    ...DESKTOP,
    modules: {
      "os-shell": {
        "OsShell.startTrashJob": (paths: string[]) => {
          trashedPaths = paths;
          return 91;
        },
        "OsShell.pollTrashJob": () => ({
          jobId: 91,
          state: "done",
          totalItems: 1,
          processedItems: 1,
          currentName: "nsh.json",
          error: null,
        }),
        "OsShell.releaseTrashJob": () => {},
      },
    },
  });
  await app.waitFor("nsh.json");

  await app.press("nsh.json");
  await app.press("label:Move to Recycle Bin");
  await app.waitFor("1 item moved to Recycle Bin");
  expect(trashedPaths.length).toBe(1);
  expect(app.dialogs().length).toBe(0);

  // Permanent delete (Shift+Delete) still shows a destructive confirmation dialog
  await app.press("label:App.tsx");
  await app.waitUntil(() => app.texts().some((s) => s.startsWith("1 selected")));
  app.onDialog((dialog) => {
    expect(dialog.title).toContain("permanently");
    return "Cancel";
  });
  await app.keyboard.press("shift+delete");
  await app.waitUntil(() => app.dialogs().length === 1);
});

test("pins and unpins the current folder in Favorites", async () => {
  const curDir = FileSystem.currentDir();
  const curDirName = folderTitleFromPath(curDir);
  const deadDirName = `stale-fav-${Date.now()}`;
  const deadDir = FileSystem.createDir(`${curDir}\\.nsh`, deadDirName);
  const app = await open("./App.tsx", DESKTOP);
  try {
    await app.waitFor("App.tsx");

    await app.press("label:Pin folder to Favorites");
    await app.waitFor("id:sidebar-favorites");
    await app.waitFor(`label:Favorite ${curDirName}`);

    await app.press("label:Unpin folder from Favorites");
    await app.waitFor("id:sidebar-favorites", { state: "gone" });

    // Pin a temp folder, delete it externally, click its stale favorite -> offers one-click removal
    await enterFolder(app, deadDir);
    await app.waitFor("This folder is empty");
    await app.press("label:Pin folder to Favorites");
    await app.waitFor(`label:Favorite ${deadDirName}`);
    await enterFolder(app, curDir);
    await app.waitFor("App.tsx");
    FileSystem.deleteEntries([deadDir]);

    await app.press(`label:Favorite ${deadDirName}`);
    await app.waitFor("Could not open folder");
    await app.waitFor("Unpin from Favorites");
    await app.press("role:button[Unpin from Favorites]");
    await app.waitFor("Recent locations");
    await app.waitFor(`label:Favorite ${deadDirName}`, { state: "gone" });
  } finally {
    try {
      FileSystem.deleteEntries([deadDir]);
    } catch {
      // already deleted during test
    }
  }
});

test("opens Properties via Alt+Enter and computes SHA-256 hash", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitFor("nsh.json");

  await app.press("nsh.json");
  await app.keyboard.press("alt+enter");
  await app.waitFor("id:properties-dialog");
  await app.waitFor("Calculate SHA-256");
  await app.waitFor("label:Open system Properties dialog");

  await app.press("role:button[Calculate SHA-256]");
  await app.waitFor("id:properties-sha256");

  await app.keyboard.press("escape");
  await app.waitFor("id:properties-dialog", { state: "gone" });
});

test("supports keyboard arrow navigation and Shift range multi-selection", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitFor("App.tsx");

  // Down arrow selects the first item
  await app.keyboard.press("down");
  await app.waitFor("1 selected");

  // Shift+Down extends selection cleanly to 3 items
  await app.keyboard.press("shift+down");
  await app.waitFor("2 selected");
  await app.keyboard.press("shift+down");
  await app.waitFor("3 selected");

  // End jumps to the last item and Home jumps back to the first folder
  await app.keyboard.press("end");
  await app.waitFor("3 selected", { state: "gone" });
  expect(app.texts().some((t) => t.startsWith("1 selected"))).toBe(true);
  await app.keyboard.press("home");
  await app.waitFor("1 selected");

  // Escape clears selection
  await app.keyboard.press("escape");
  await app.waitFor("1 selected", { state: "gone" });

  // Clicking a folder row focuses it; Enter must open it instead of re-selecting
  await app.press("label:src");
  await app.waitFor("1 selected");
  await app.keyboard.press("enter");
  await app.waitFor("components");

  // Selecting an item and clicking blank space below the list clears selection
  await app.press("label:components");
  await app.waitFor("1 selected");
  await app.press("id:pane-left-list");
  await app.waitFor("1 selected", { state: "gone" });

  // Backspace returns to parent folder
  await app.keyboard.press("backspace");
  await app.waitFor("App.tsx");
});

test("auto-refreshes open folder when files are created or deleted externally", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitFor("App.tsx");

  const tempBase = `${FileSystem.currentDir()}\\.nsh`;
  const watchDirName = `live-watch-test-${Date.now()}`;
  const watchDir = FileSystem.createDir(tempBase, watchDirName);

  try {
    await enterFolder(app, watchDir);
    await app.waitFor("This folder is empty");

    // Externally create a file: ReadDirectoryChangesW should auto-refresh the list without F5
    const createdPath = FileSystem.createFile(watchDir, "external-live.txt");
    await app.waitFor("external-live.txt", { timeout: 3000 });

    // Externally delete the file: list should auto-refresh back to empty
    FileSystem.deleteEntries([createdPath]);
    await app.waitFor("external-live.txt", { state: "gone", timeout: 3000 });
  } finally {
    try {
      FileSystem.deleteEntries([watchDir]);
    } catch {
      // Ignore cleanup errors if already removed
    }
  }
});

test("autocompletes folder paths in AddressBar with Tab, arrow keys, and Enter", async () => {
  const curDir = FileSystem.currentDir();
  const app = await open("./App.tsx", DESKTOP);
  await app.waitFor("App.tsx");
  const root = FileSystem.createDir(curDir + "\\.nsh", "autocomplete-e2e-" + Date.now());
  try {
    const a1 = FileSystem.createDir(root, "alpha-one");
    const a2 = FileSystem.createDir(root, "alpha-two");
    const b1 = FileSystem.createDir(root, "beta-dir");
    FileSystem.createFile(root, "alpha-file.txt");
    FileSystem.createFile(a2, "marker-two.txt");
    FileSystem.createFile(b1, "marker-beta.txt");
    expect(a1.length).toBeGreaterThan(0);

    // 1. Click AddressBar to edit -> entire path is auto-selected so a single Backspace clears it
    await app.press("label:Edit path");
    await app.waitFor("id:path-input");
    await app.keyboard.press("backspace");
    await app.type("id:path-input", `${root}\\alp`);

    await app.waitFor("id:path-autocomplete-popup");
    await app.waitFor("label:Autocomplete alpha-one");
    await app.waitFor("label:Autocomplete alpha-two");
    await app.waitFor("label:Autocomplete alpha-file.txt", { state: "gone" });

    await app.keyboard.press("tab");
    await app.waitFor("label:Autocomplete alpha-one");
    await app.keyboard.press("down");
    await app.keyboard.press("down");
    await app.keyboard.press("enter");

    await app.waitFor("label:marker-two.txt");

    // 2. Ctrl+L also auto-selects the whole path so Backspace + typing replaces it directly
    await app.keyboard.press("mod+l");
    await app.waitFor("id:path-input");
    await app.keyboard.press("backspace");
    await app.type("id:path-input", `${root}\\bet`);

    await app.waitFor("label:Autocomplete beta-dir");
    await app.keyboard.press("tab");
    await app.keyboard.press("enter");

    await app.waitFor("label:marker-beta.txt");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("opens Recycle Bin view, filters trashed items, and restores a trashed file", async () => {
  const curDir = FileSystem.currentDir();
  const stamp = Date.now();
  const root = FileSystem.createDir(curDir + "\\.nsh", "recycle-e2e-" + stamp);
  const fileName = `recycle-probe-${stamp}.txt`;
  try {
    const targetFile = FileSystem.createFile(root, fileName);
    expect(OsShell.trashEntries([targetFile])).toBe(1);
    expect((await FileSystem.listDir(root, true)).entries.length).toBe(0);

    const app = await open("./App.tsx", DESKTOP);
    await app.waitFor("App.tsx");

    await app.press("label:Recycle Bin");
    await app.waitFor("id:trash-view");

    await app.type("id:trash-filter-input", fileName);
    await app.waitFor(`label:${fileName}`);
    await app.press(`label:${fileName}`);
    await app.press("id:trash-restore-btn");

    await app.waitFor(`label:${fileName}`, { state: "gone" });
    expect((await FileSystem.listDir(root, true)).entries.map((e) => e.name)).toContain(
      fileName,
    );
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("AddressBar toggles between current folder filter and in-explorer full-disk search", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitFor("App.tsx");

  // AddressBar has no zap Quick Launcher button, and shows the Folder/All-disks toggle
  expect(app.shows("label:Quick Launcher")).toBe(false);
  await app.waitFor("id:search-scope-toggle");
  expect(app.texts()).toContain("Folder");

  // Toggle to All disks via Ctrl+K and search directly in the file list
  await app.keyboard.press("mod+k");
  await app.waitFor("All disks");
  await app.type("id:search-input", "nsh.json");
  await app.waitFor("id:global-search-banner");
  await app.waitFor("Location", { timeout: 15000 });
  await app.waitFor("Actions");
  await app.waitFor("nsh.json");

  // Pressing ArrowDown from the search box moves focus into the result list and selects the first hit
  await app.keyboard.press("down");
  expect(app.texts().some((t) => t.startsWith("1 selected"))).toBe(true);

  // One-click Quick Look button works directly on a search result row
  await app.press("label:Quick Look nsh.json >> nth=0");
  await app.waitFor("id:quick-look-modal");
  await app.keyboard.press("escape");
  await app.waitFor("id:quick-look-modal", { state: "gone" });

  // One-click Open Location button jumps directly to the containing folder and clears search
  await app.press("label:Open location for nsh.json >> nth=0");
  await app.waitFor("id:global-search-banner", { state: "gone" });
  await app.waitFor("nsh.json");
});

test("opens independent Explorer windows with Ctrl+N, closes secondary windows cleanly, and toggles Single Window", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitFor("App.tsx");
  expect(app.windowIds()).toEqual(["main"]);

  // Open a second independent Explorer window with Ctrl+N
  await app.keyboard.press("mod+n");
  await app.waitFor("id:explorer-window-win-2");
  expect(app.windowIds()).toEqual(["main", "win-2"]);

  // Closing the secondary window leaves main window open and app running
  await app.window("win-2").pressClose();
  await app.waitFor("id:explorer-window-win-2", { state: "gone" });
  expect(app.windowIds()).toEqual(["main"]);
  expect(app.quit()).toBe(false);
  expect(app.texts()).toContain("App.tsx");

  // Single Window mode toggle is available under Settings -> General -> Startup
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.waitFor("Single window");
  await app.press("label:Enable single window mode");
  await app.press("label:Enable single window mode");

  // Opening another window via Ctrl+N and closing via pressClose works repeatedly
  await app.press("label:Close Settings tab");
  await app.keyboard.press("mod+n");
  expect(app.windowIds().length).toBe(2);
  const newestId = app.windowIds().find((id) => id !== "main")!;
  await app.window(newestId).pressClose();
  expect(app.windowIds()).toEqual(["main"]);
});

test("re-launching while hidden in system tray restores one window instead of opening two", async () => {
  // 1. Unit coverage of paired `reopen` + `secondInstance` launch coordination
  let visible = false;
  let singleWin = false;
  let clockMs = 1000;
  const events: string[] = [];
  const coord = createRelaunchCoordinator({
    hasVisibleWindow: () => visible,
    isSingleWindowMode: () => singleWin,
    showActiveWindow: () => {
      visible = true;
      events.push("show");
    },
    openNewTab: (p) => events.push(p ? `tab:${p}` : "tab"),
    openNewWindow: () => events.push("newWindow"),
    openTargetInActiveWindow: (p) => {
      visible = true;
      events.push(`activeTarget:${p}`);
    },
    openTargetInNewWindow: (p) => events.push(`newWinTarget:${p}`),
    deferReopenMs: 25,
    now: () => clockMs,
  });

  // Hidden in tray + multi-window mode + bare relaunch -> restores ONLY the hidden window (no 2nd window)
  coord.handleReopen();
  clockMs += 5;
  coord.handleSecondInstance("");
  await new Promise((r) => setTimeout(r, 40));
  expect(events).toEqual(["show"]);
  expect(visible).toBe(true);

  // Already visible + multi-window mode + bare relaunch -> opens a 2nd window
  events.length = 0;
  clockMs += 500;
  coord.handleReopen();
  clockMs += 5;
  coord.handleSecondInstance("");
  await new Promise((r) => setTimeout(r, 40));
  expect(events).toEqual(["newWindow"]);

  // Hidden in tray + multi-window mode + folder path -> opens in restored window (not 2 windows)
  events.length = 0;
  visible = false;
  clockMs += 500;
  coord.handleReopen();
  clockMs += 5;
  coord.handleSecondInstance("D:\\Downloads");
  await new Promise((r) => setTimeout(r, 40));
  expect(events).toEqual(["activeTarget:D:\\Downloads"]);

  // Hidden in tray + single-window mode + bare relaunch -> restores without adding an extra tab
  events.length = 0;
  visible = false;
  singleWin = true;
  clockMs += 500;
  coord.handleReopen();
  clockMs += 5;
  coord.handleSecondInstance("");
  await new Promise((r) => setTimeout(r, 40));
  expect(events).toEqual(["show"]);

  // Already visible + single-window mode + bare relaunch -> focuses + opens a new tab
  events.length = 0;
  visible = true;
  clockMs += 500;
  coord.handleReopen();
  clockMs += 5;
  coord.handleSecondInstance("");
  await new Promise((r) => setTimeout(r, 40));
  expect(events).toEqual(["show", "tab"]);

  // Extreme lag: `secondInstance` arrives AFTER defer timer already fired -> still restores only 1 window
  events.length = 0;
  visible = false;
  singleWin = false;
  clockMs += 500;
  coord.handleReopen();
  await new Promise((r) => setTimeout(r, 40));
  expect(events).toEqual(["show"]);
  clockMs += 40;
  coord.handleSecondInstance("");
  expect(events).toEqual(["show", "show"]); // still no `newWindow`!

  // Standalone `reopen` (e.g. macOS Dock click, no secondInstance) restores hidden window
  events.length = 0;
  visible = false;
  clockMs += 500;
  coord.handleReopen();
  await new Promise((r) => setTimeout(r, 40));
  expect(events).toEqual(["show"]);
  coord.dispose();

  // 2. End-to-end headless check: minimize to tray + reopen keeps exactly 1 Explorer window
  const app = await open("./App.tsx", {
    ...DESKTOP,
    storage: { "explorer.prefs.v1": JSON.stringify({ minimizeToTray: true }) },
  });
  await app.waitFor("App.tsx");
  await app.window("main").pressClose();
  await app.waitUntil(() => app.window("main").state()?.visible === false);
  expect(app.quit()).toBe(false);
  expect(app.windowIds()).toEqual(["main"]);

  await app.reopen();
  await app.wait(100);
  await app.waitUntil(() => app.window("main").state()?.visible === true);
  expect(app.windowIds()).toEqual(["main"]);
});

test("parses Explorer /select CLI arguments and selects target file on cold start", async () => {
  expect(parseLaunchTarget(['D:"'], "F:\\work")).toEqual({ path: "D:\\", select: false });
  expect(parseLaunchTarget(['/select,"C:\\Users\\me\\file.txt"'], "F:\\work")).toEqual({
    path: "C:\\Users\\me\\file.txt",
    select: true,
  });
  expect(parseLaunchTarget(["/select", "sub\\doc.md"], "F:\\work")).toEqual({
    path: "F:\\work\\sub\\doc.md",
    select: true,
  });
  expect(parseLaunchTarget(["--select=C:\\Dir\\MyFolder"], "F:\\work")).toEqual({
    path: "C:\\Dir\\MyFolder",
    select: true,
  });
  expect(parseLaunchTarget(["file:///C:/Users/me/My%20File.txt"], "F:\\work")).toEqual({
    path: "C:\\Users\\me\\My File.txt",
    select: false,
  });
  expect(parseLaunchTarget(["C:\\Users\\me\\Downloads"], "F:\\work")).toEqual({
    path: "C:\\Users\\me\\Downloads",
    select: false,
  });

  const repoDir = FileSystem.currentDir();
  const targetFile = `${repoDir}\\nsh.json`;

  const app = await open("./App.tsx", {
    ...DESKTOP,
    modules: {
      "os-shell": {
        "OsShell.launchArgs": [`/select,"${targetFile}"`],
      },
    },
  });
  await app.waitFor("nsh.json");
  // Wait for cold-start inspection to select `nsh.json` inside the repo directory
  await app.waitUntil(() => app.accessibility("label:nsh.json")?.selected === true);
  expect(app.accessibility("label:nsh.json")?.selected).toBe(true);

  // Also verify Windows `SHOpenFolderAndSelectItems` flow: shell launches folder path only,
  // and `OsShell.captureShellSelection` delivers the exact child file to select.
  const shellRevealApp = await open("./App.tsx", {
    ...DESKTOP,
    modules: {
      "os-shell": {
        "OsShell.launchArgs": [repoDir],
        "OsShell.captureShellSelection": [targetFile],
      },
    },
  });
  await shellRevealApp.waitFor("nsh.json");
  await shellRevealApp.waitUntil(
    () => shellRevealApp.accessibility("label:nsh.json")?.selected === true,
  );
  expect(shellRevealApp.accessibility("label:nsh.json")?.selected).toBe(true);
});

test("forwards Windows virtual Shell namespaces (e.g. Control Panel) to Explorer without opening VeloFiles", async () => {
  const controlPanelClsid = "::{26EE0668-A00A-44D7-9371-BEB064C98683}";
  const programsApplet =
    "::{26EE0668-A00A-44D7-9371-BEB064C98683}\\8\\::{7B81BE6A-CE2B-4676-A29E-EB907A5126C5}";
  const godModeDir = "C:\\Users\\me\\Desktop\\GodMode.{ED7BA470-8E54-465E-825C-99712043E01C}";

  expect(isWindowsShellNamespacePath(controlPanelClsid)).toBe(true);
  expect(isWindowsShellNamespacePath(programsApplet)).toBe(true);
  expect(isWindowsShellNamespacePath("shell:ControlPanelFolder")).toBe(true);
  expect(isWindowsShellNamespacePath("shell:::{26EE0668-A00A-44D7-9371-BEB064C98683}")).toBe(true);
  expect(isWindowsShellNamespacePath("search-ms:query=test")).toBe(true);
  expect(isWindowsShellNamespacePath(godModeDir)).toBe(true);

  expect(isWindowsShellNamespacePath("C:\\Users\\me\\Downloads")).toBe(false);
  expect(isWindowsShellNamespacePath("\\\\wsl.localhost\\Ubuntu\\home")).toBe(false);
  expect(parseVirtualShellNamespaceArg([controlPanelClsid])).toBe(controlPanelClsid);
  expect(parseVirtualShellNamespaceArg([`"${programsApplet}"`])).toBe(programsApplet);
  expect(parseVirtualShellNamespaceArg(["C:\\Users\\me\\Downloads"])).toBeNull();
  expect(parseVirtualShellNamespaceArg(['/select,"C:\\Users\\me\\file.txt"'])).toBeNull();

  // Coordinator must suppress any pending reopen when a second-instance launch is forwarded.
  const events: string[] = [];
  let now = 1000;
  const coord = createRelaunchCoordinator({
    hasVisibleWindow: () => false,
    isSingleWindowMode: () => false,
    showActiveWindow: () => events.push("show"),
    openNewTab: () => events.push("tab"),
    openNewWindow: () => events.push("window"),
    openTargetInActiveWindow: () => events.push("target-active"),
    openTargetInNewWindow: () => events.push("target-new"),
    deferReopenMs: 25,
    now: () => now,
  });
  coord.handleReopen();
  now += 5;
  coord.suppressNextReopen();
  await new Promise((r) => setTimeout(r, 50));
  expect(events).toEqual([]);
  coord.dispose();

  // Cold start with Control Panel CLSID forwards to system Explorer and exits without opening any window.
  const forwardedCold: string[] = [];
  const coldApp = await open("./App.tsx", {
    ...DESKTOP,
    modules: {
      "os-shell": {
        "OsShell.launchArgs": [controlPanelClsid],
        "OsShell.openInSystemExplorer": (target: string) => {
          forwardedCold.push(target);
        },
      },
    },
  });
  expect(forwardedCold).toEqual([controlPanelClsid]);
  expect(coldApp.quit()).toBe(true);
  expect(coldApp.accessibility()?.children ?? []).toEqual([]);
});
