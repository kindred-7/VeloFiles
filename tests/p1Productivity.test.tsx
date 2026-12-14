// E2E tests for P1 productivity features: File Shelf, Tab Detach, and Transfer Pause/Resume.
import { expect, open, test } from "nsh/test";
import { FileSystem } from "explorer-fs";
import { APP_ENTRY, DESKTOP, enterFolder } from "./testHelpers";

test("File Shelf collects files across folders, copies them, and moves them with auto-clear", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(curDir + "\\.nsh", "shelf-e2e-" + Date.now());
  try {
    const dirA = FileSystem.createDir(root, "dir-a");
    const dirB = FileSystem.createDir(root, "dir-b");
    const copyDst = FileSystem.createDir(root, "copy-dst");
    const moveDst = FileSystem.createDir(root, "move-dst");

    const fileA = FileSystem.createFile(dirA, "alpha.txt");
    const fileB = FileSystem.createFile(dirB, "beta.txt");
    FileSystem.writeTextFile(fileA, "hello-alpha");
    FileSystem.writeTextFile(fileB, "hello-beta");

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");

    // Toggle Shelf open and closed via StatusBar button
    await app.press("id:statusbar-shelf-btn");
    await app.waitFor("id:shelf-panel");
    await app.waitFor("id:shelf-empty-hint");
    await app.press("id:shelf-close-btn");
    await app.waitFor("id:shelf-panel", { state: "gone" });

    // Navigate to dir-a, drag alpha.txt onto the collapsed Shelf drop strip that appears mid-drag
    await enterFolder(app, dirA);
    await app.waitFor("label:alpha.txt");
    const alphaBox = app.layout("label:alpha.txt")!;
    const paneBox = app.layout("id:pane-left")!;
    expect(alphaBox).not.toBeNull();
    expect(paneBox).not.toBeNull();
    await app.dragAndHold("label:alpha.txt", {
      x: 0,
      y: paneBox.y + paneBox.height - 22 - (alphaBox.y + alphaBox.height / 2),
    });
    await app.waitFor("id:shelf-drag-drop-hint");
    await app.waitFor("Drop to add to Shelf");
    await app.drop();
    await app.waitFor("id:shelf-panel");
    await app.waitFor("id:shelf-item-alpha.txt");

    // Navigate to dir-b, select beta.txt, and add to Shelf
    await enterFolder(app, dirB);
    await app.waitFor("label:beta.txt");
    await app.press("label:beta.txt");
    await app.press("id:commandbar-add-shelf-btn");
    await app.waitFor("id:shelf-item-beta.txt");

    // Navigate to copy-dst and Copy all staged items here (Shelf keeps items)
    await enterFolder(app, copyDst);
    await app.waitFor("This folder is empty");
    await app.press("id:shelf-copy-here-btn");
    await app.waitFor("label:alpha.txt");
    await app.waitFor("label:beta.txt");
    await app.waitFor("id:shelf-item-alpha.txt");
    await app.waitFor("id:shelf-item-beta.txt");

    // Navigate to move-dst and Move all staged items here (Shelf auto-clears & closes)
    await enterFolder(app, moveDst);
    await app.waitFor("This folder is empty");
    await app.press("id:shelf-move-here-btn");
    await app.waitFor("label:alpha.txt");
    await app.waitFor("label:beta.txt");
    await app.waitFor("id:shelf-panel", { state: "gone" });

    // Verify original files were moved out of dir-a and dir-b
    const listingA = await FileSystem.listDir(dirA, false);
    const listingB = await FileSystem.listDir(dirB, false);
    expect(listingA.entries.length).toBe(0);
    expect(listingB.entries.length).toBe(0);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("TransferProgressBanner supports pausing, resuming, and cancelling an active transfer", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(curDir + "\\.nsh", "pause-transfer-e2e-" + Date.now());
  try {
    const srcDir = FileSystem.createDir(root, "src");
    const dstDir = FileSystem.createDir(root, "dst");
    const srcFile = FileSystem.createFile(srcDir, "movie.mkv");
    FileSystem.writeTextFile(srcFile, "demo-bytes");

    let paused = false;
    let cancelled = false;
    let pauseCalls = 0;
    let resumeCalls = 0;

    const app = await open(APP_ENTRY, {
      ...DESKTOP,
      modules: {
        "os-shell": { "OsShell.writeFileClipboard": 0 },
        "explorer-fs": {
          "FileSystem.startTransferJob": () => 88,
          "FileSystem.pollTransferJob": () => ({
            jobId: 88,
            state: cancelled ? "cancelled" : paused ? "paused" : "running",
            totalBytes: 100 * 1024 * 1024,
            transferredBytes: 40 * 1024 * 1024,
            totalItems: 1,
            processedItems: 0,
            currentName: "movie.mkv",
            completed: [],
            overwrittenDestinations: [],
            skippedCount: 0,
            error: null,
          }),
          "FileSystem.pauseTransferJob": () => {
            pauseCalls += 1;
            paused = true;
          },
          "FileSystem.resumeTransferJob": () => {
            resumeCalls += 1;
            paused = false;
          },
          "FileSystem.cancelTransferJob": () => {
            cancelled = true;
          },
          "FileSystem.releaseTransferJob": () => {},
        },
      },
    });

    await app.waitFor("App.tsx");
    await enterFolder(app, srcDir);
    await app.waitFor("label:movie.mkv");
    await app.press("label:movie.mkv");
    await app.keyboard.press("mod+c");

    await enterFolder(app, dstDir);
    await app.waitFor("This folder is empty");
    await app.keyboard.press("mod+v");

    await app.waitFor("id:transfer-progress-banner");
    await app.waitFor("id:transfer-pause-btn");
    await app.waitFor("text:Pause");

    // Pause active transfer
    await app.press("id:transfer-pause-btn");
    await app.waitFor("text:Resume");
    expect(pauseCalls).toBe(1);
    expect(app.texts().some((txt) => txt.includes("Paused"))).toBe(true);

    // Resume transfer
    await app.press("id:transfer-pause-btn");
    await app.waitFor("text:Pause");
    expect(resumeCalls).toBe(1);

    // Cancel transfer cleanly
    await app.press("id:transfer-cancel-btn");
    await app.waitFor("id:transfer-progress-banner", { state: "gone" });
    expect(cancelled).toBe(true);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("dragging active tab below the tab bar detaches it out of the current window", async () => {
  const curDir = FileSystem.currentDir();
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");

  // Open a second tab in `src` (active tab)
  await app.press("label:New tab");
  await app.waitFor("Recent locations");
  await enterFolder(app, curDir + "\\src");
  await app.waitFor("label:store");
  await app.waitFor("role:tab[src]");

  // Drag the active `src` tab straight down below the tab bar -> detaches into a new independent window
  const srcTabBox = app.layout("role:tab[src]");
  expect(srcTabBox).not.toBeNull();
  expect(app.texts().filter((txt) => txt === "Home").length).toBe(1);
  await app.drag("role:tab[src]", { x: 0, y: 220 });

  // Original window falls back to first tab (App.tsx) while the detached second window renders `src` (store)
  await app.waitFor("App.tsx");
  await app.waitFor("label:store");
  await app.waitUntil(() => app.texts().filter((txt) => txt === "Home").length === 2);
});

test("Sidebar renders detected Cloud Drives and WSL distributions, navigates on click, and hides when empty", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(curDir + "\\.nsh", "cloud-wsl-e2e-" + Date.now());
  try {
    const fakeOneDrive = FileSystem.createDir(root, "OneDriveDemo");
    const fakeWslDir = FileSystem.createDir(root, "UbuntuDemo");
    FileSystem.createDir(fakeWslDir, "home");
    FileSystem.createFile(fakeOneDrive, "cloud-doc.txt");
    FileSystem.createFile(fakeWslDir, "bashrc.sh");

    const app = await open(APP_ENTRY, {
      ...DESKTOP,
      modules: {
        "os-shell": {
          "OsShell.cloudDrivesAsync": async () => [
            { provider: "onedrive", label: "OneDrive - Personal", path: fakeOneDrive },
          ],
          "OsShell.wslDistrosAsync": async () => [
            { name: "Ubuntu-24.04", path: fakeWslDir, version: 2, isDefault: true },
          ],
        },
      },
    });
    await app.waitFor("App.tsx");

    // Cloud Drives section and collapsed Linux root node render in Sidebar
    await app.waitFor("id:sidebar-cloud-section");
    await app.waitFor("id:sidebar-cloud-onedrive");
    await app.waitFor("id:sidebar-wsl-section");
    await app.waitFor("id:sidebar-linux-root");
    expect(app.shows("id:sidebar-wsl-Ubuntu-24.04")).toBe(false);

    // Clicking Cloud Drive navigates into its folder
    await app.press("id:sidebar-cloud-onedrive");
    await app.waitFor("label:cloud-doc.txt");

    // Clicking Linux root opens the Linux view listing all WSL distributions
    await app.press("id:sidebar-linux-root");
    await app.waitFor("label:Ubuntu-24.04");

    // Expanding Linux node reveals distros, and expanding a distro reveals its Linux subfolders
    await app.press("id:sidebar-linux-toggle");
    await app.waitFor("id:sidebar-wsl-Ubuntu-24.04");
    await app.press("id:sidebar-wsl-toggle-Ubuntu-24.04");
    await app.waitFor("label:home");

    // Clicking WSL distro navigates into its root path, and Up returns to the Linux view
    await app.press("id:sidebar-wsl-Ubuntu-24.04");
    await app.waitFor("label:bashrc.sh");
    await app.press("label:Up to parent folder");
    await app.waitFor("label:Ubuntu-24.04");

    // Collapsing both sections hides their rows cleanly
    await app.press("label:Cloud Drives section");
    await app.waitFor("id:sidebar-cloud-onedrive", { state: "gone" });
    await app.press("id:sidebar-linux-toggle");
    await app.waitFor("id:sidebar-wsl-Ubuntu-24.04", { state: "gone" });

    // When neither Cloud Drives nor WSL are present, both sections stay hidden (zero clutter)
    const emptyApp = await open(APP_ENTRY, {
      ...DESKTOP,
      modules: {
        "os-shell": {
          "OsShell.cloudDrivesAsync": async () => [],
          "OsShell.wslDistrosAsync": async () => [],
        },
      },
    });
    await emptyApp.waitFor("App.tsx");
    expect(emptyApp.shows("id:sidebar-cloud-section")).toBe(false);
    expect(emptyApp.shows("id:sidebar-wsl-section")).toBe(false);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("supports folder drag to Favorites, color Tags, and dragging from Favorites to Tab Bar and Tabs", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(curDir + "\\.nsh", "drag-fav-tab-" + Date.now());
  try {
    const pinnedFolder = FileSystem.createDir(root, "PinMeFolder");
    const tabFolder = FileSystem.createDir(root, "TabMeFolder");
    FileSystem.createFile(pinnedFolder, "inside-pin.txt");
    FileSystem.createFile(tabFolder, "inside-tab.txt");
    FileSystem.createFile(root, "tag-me.txt");

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:PinMeFolder");
    await app.waitFor("label:TabMeFolder");
    await app.waitFor("label:tag-me.txt");

    // 1. Drag PinMeFolder from file list onto Sidebar Favorites -> pins folder
    const pinSrc = app.layout("label:PinMeFolder")!;
    const favDrop = app.layout("id:sidebar-favorites-drop")!;
    expect(pinSrc).not.toBeNull();
    expect(favDrop).not.toBeNull();
    await app.dragAndHold("label:PinMeFolder", {
      x: favDrop.x + favDrop.width / 2 - (pinSrc.x + pinSrc.width / 2),
      y: favDrop.y + favDrop.height / 2 - (pinSrc.y + pinSrc.height / 2),
    });
    await app.waitFor("id:file-drag-ghost");
    await app.waitFor("Pin to Favorites");
    await app.drop();

    await app.waitFor("Pinned 1 folder to Favorites");
    await app.waitFor("id:sidebar-favorites");
    await app.waitFor("label:Favorite PinMeFolder");

    // 2. Drag TabMeFolder from file list onto Top Tab Bar empty space -> opens new tab
    const tabSrc = app.layout("label:TabMeFolder")!;
    const tabBar = app.layout("id:top-tab-bar")!;
    expect(tabSrc).not.toBeNull();
    expect(tabBar).not.toBeNull();
    await app.dragAndHold("label:TabMeFolder", {
      x: tabBar.x + tabBar.width - 48 - (tabSrc.x + tabSrc.width / 2),
      y: tabBar.y + tabBar.height / 2 - (tabSrc.y + tabSrc.height / 2),
    });
    await app.waitFor("id:file-drag-ghost");
    await app.waitFor("Open in new tab");
    await app.drop();

    await app.waitFor("role:tab[TabMeFolder]");
    await app.waitFor("label:inside-tab.txt");

    // 3. Drag PinMeFolder FROM Sidebar Favorites onto Top Tab Bar empty space -> opens PinMeFolder in a new tab
    const favItem = app.layout("label:Favorite PinMeFolder")!;
    const tabBar2 = app.layout("id:top-tab-bar")!;
    expect(favItem).not.toBeNull();
    await app.dragAndHold("label:Favorite PinMeFolder", {
      x: tabBar2.x + tabBar2.width - 48 - (favItem.x + favItem.width / 2),
      y: tabBar2.y + tabBar2.height / 2 - (favItem.y + favItem.height / 2),
    });
    await app.waitFor("id:file-drag-ghost");
    await app.waitFor("Open in new tab");
    await app.drop();

    await app.waitFor("role:tab[PinMeFolder]");
    await app.waitFor("label:inside-pin.txt");

    // 4. Ctrl-drag PinMeFolder FROM Sidebar Favorites onto existing TabMeFolder tab -> copies folder into TabMeFolder
    const favItem2 = app.layout("label:Favorite PinMeFolder")!;
    const targetTab = app.layout("role:tab[TabMeFolder]")!;
    expect(targetTab).not.toBeNull();
    await app.keyboard.down("ctrl");
    await app.dragAndHold("label:Favorite PinMeFolder", {
      x: targetTab.x + targetTab.width / 2 - (favItem2.x + favItem2.width / 2),
      y: targetTab.y + targetTab.height / 2 - (favItem2.y + favItem2.height / 2),
    });
    await app.waitFor("Copy to TabMeFolder");
    await app.drop();
    await app.keyboard.up("ctrl");

    await app.waitUntil(() =>
      app.texts().some((txt) => txt.includes("Copied 1 item to TabMeFolder")),
    );
    expect((await FileSystem.listDir(tabFolder, true)).entries.map((e) => e.name)).toContain(
      "PinMeFolder",
    );

    // 5. Switch Sidebar to Tags and drag inside-pin.txt onto Red tag -> assigns Red tag
    await app.press("id:sidebar-tags-tab-btn");
    await app.waitFor("id:sidebar-tag-red");
    const fileSrc = app.layout("label:inside-pin.txt")!;
    const redTag = app.layout("id:sidebar-tag-red")!;
    expect(fileSrc).not.toBeNull();
    expect(redTag).not.toBeNull();
    await app.dragAndHold("label:inside-pin.txt", {
      x: redTag.x + redTag.width / 2 - (fileSrc.x + fileSrc.width / 2),
      y: redTag.y + redTag.height / 2 - (fileSrc.y + fileSrc.height / 2),
    });
    await app.waitFor("id:file-drag-ghost");
    await app.waitFor("Tag as Red");
    await app.drop();

    await app.waitFor("Tagged 1 item as Red");
    await app.press("id:sidebar-tag-red >> role:button");
    await app.waitFor("label:inside-pin.txt");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});
