// Unit tests for ReadonlyListSource adapters and marquee hit-testing on large directories.
import { expect, test } from "nsh/test";
import type { FileEntry } from "explorer-fs";
import type { EntryGroup } from "../../format";
import {
  createArrayListSource,
  createDetailsListSource,
  createGridListSource,
} from "./listSources";
import {
  estimateDetailsContentHeight,
  estimateGridContentHeight,
  hitTestDetailsRows,
  hitTestGridRows,
} from "./marqueeSelection";

function makeEntries(count: number): FileEntry[] {
  const out: FileEntry[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const name = `file_${String(i).padStart(5, "0")}.txt`;
    out[i] = {
      name,
      path: `C:\\HugeDir\\${name}`,
      isDir: false,
      isHidden: false,
      size: 1024 + i,
      modifiedMs: 1_700_000_000_000 + i * 1000,
      extension: "txt",
      kind: "document",
    };
  }
  return out;
}

test("flat Details and Grid ReadonlyListSource lazily index 25,000 entries and hit-test accurately", () => {
  const entries = makeEntries(25_000);

  const arrSrc = createArrayListSource(entries);
  expect(arrSrc.length).toBe(25_000);
  expect(arrSrc.at(0).name).toBe("file_00000.txt");
  expect(arrSrc.at(24_999).name).toBe("file_24999.txt");

  const detailsSrc = createDetailsListSource(entries, null);
  expect(detailsSrc.length).toBe(25_000);
  expect(detailsSrc.groupCount).toBe(0);
  const midRow = detailsSrc.at(12_345);
  expect(midRow.kind).toBe("entry");
  if (midRow.kind === "entry") {
    expect(midRow.entry.name).toBe("file_12345.txt");
  }
  // Case-insensitive lookup on Windows paths
  expect(detailsSrc.findEntryIndex("c:\\hugedir\\FILE_24999.TXT")).toBe(24_999);
  expect(detailsSrc.findEntryIndex("C:\\HugeDir\\missing.txt")).toBe(-1);

  // Fast O(1) height estimate & O(visible) marquee hit-test deep inside 25,000 rows
  expect(estimateDetailsContentHeight(detailsSrc, false)).toBe(4 + 25_000 * 28 + 24_999 * 4);
  const hitStartRow = 10_000;
  const hitTop = 2 + hitStartRow * (28 + 4) + 2;
  const hitBottom = hitTop + 28 * 3 + 4 * 2 - 4;
  const detailsHits = hitTestDetailsRows(
    detailsSrc,
    { left: 20, top: hitTop, right: 200, bottom: hitBottom },
    { compact: false, rowWidth: 600 },
  );
  expect(detailsHits).toEqual([
    "C:\\HugeDir\\file_10000.txt",
    "C:\\HugeDir\\file_10001.txt",
    "C:\\HugeDir\\file_10002.txt",
  ]);

  // Grid ReadonlyListSource over 25,000 items with 5 columns -> 5,000 virtual rows
  const gridSrc = createGridListSource(entries, null, 5, "md");
  expect(gridSrc.length).toBe(5_000);
  expect(gridSrc.groupCount).toBe(0);
  const lastGridRow = gridSrc.at(4_999);
  expect(lastGridRow.kind).toBe("items");
  if (lastGridRow.kind === "items") {
    expect(lastGridRow.items.length).toBe(5);
    expect(lastGridRow.items[4].name).toBe("file_24999.txt");
  }
  expect(gridSrc.findEntryRowIndex("C:\\HugeDir\\file_12347.txt")).toBe(Math.floor(12_347 / 5));

  expect(estimateGridContentHeight(gridSrc, false, 100)).toBe(24 + 5_000 * 100 + 4_999 * 8);
  const gridRowY = 12 + 2_000 * (100 + 8) + 10;
  const gridHits = hitTestGridRows(
    gridSrc,
    { left: 16, top: gridRowY, right: 120, bottom: gridRowY + 40 },
    { compact: false, cols: 5, viewportWidth: 600, estimatedRowHeight: 100 },
  );
  expect(gridHits).toEqual(["C:\\HugeDir\\file_10000.txt"]);
});

test("grouped Details and Grid ReadonlyListSource resolve group headers and entries via binary search", () => {
  const entries = makeEntries(12);
  const groups: EntryGroup[] = [
    { id: "g1", label: "Group A", items: entries.slice(0, 5) },
    { id: "g2", label: "Group B", items: entries.slice(5, 12) },
  ];

  const detailsSrc = createDetailsListSource(entries, groups);
  // 2 group headers + 12 entries = 14 rows
  expect(detailsSrc.length).toBe(14);
  expect(detailsSrc.groupCount).toBe(2);
  expect(detailsSrc.at(0)).toEqual({
    kind: "group",
    id: "group:g1",
    groupId: "g1",
    label: "Group A",
    count: 5,
    collapsed: false,
  });
  expect(detailsSrc.at(1).id).toBe("C:\\HugeDir\\file_00000.txt");
  expect(detailsSrc.at(6)).toEqual({
    kind: "group",
    id: "group:g2",
    groupId: "g2",
    label: "Group B",
    count: 7,
    collapsed: false,
  });
  expect(detailsSrc.at(7).id).toBe("C:\\HugeDir\\file_00005.txt");
  expect(detailsSrc.findEntryIndex("C:\\HugeDir\\file_00005.txt")).toBe(7);

  // Collapsing Group A keeps its header (with count=5) and hides its 5 item rows
  const collapsedDetails = createDetailsListSource(entries, groups, new Set(["g1"]));
  expect(collapsedDetails.length).toBe(9);
  expect(collapsedDetails.at(0)).toEqual({
    kind: "group",
    id: "group:g1",
    groupId: "g1",
    label: "Group A",
    count: 5,
    collapsed: true,
  });
  expect(collapsedDetails.at(1)).toEqual({
    kind: "group",
    id: "group:g2",
    groupId: "g2",
    label: "Group B",
    count: 7,
    collapsed: false,
  });
  expect(collapsedDetails.findEntryIndex("C:\\HugeDir\\file_00000.txt")).toBe(-1);
  expect(collapsedDetails.findEntryIndex("C:\\HugeDir\\file_00005.txt")).toBe(2);

  const gridSrc = createGridListSource(entries, groups, 3, "md");
  // Group A: 1 header + ceil(5/3)=2 rows = 3; Group B: 1 header + ceil(7/3)=3 rows = 4 -> total 7
  expect(gridSrc.length).toBe(7);
  expect(gridSrc.at(0)).toEqual({
    kind: "group",
    id: "group:g1",
    groupId: "g1",
    label: "Group A",
    count: 5,
    collapsed: false,
  });
  const g1Row2 = gridSrc.at(2);
  expect(g1Row2.kind).toBe("items");
  if (g1Row2.kind === "items") {
    expect(g1Row2.items.map((e) => e.name)).toEqual(["file_00003.txt", "file_00004.txt"]);
  }
  expect(gridSrc.at(3)).toEqual({
    kind: "group",
    id: "group:g2",
    groupId: "g2",
    label: "Group B",
    count: 7,
    collapsed: false,
  });
  expect(gridSrc.findEntryRowIndex("C:\\HugeDir\\file_00011.txt")).toBe(6);

  const collapsedGrid = createGridListSource(entries, groups, 3, "md", new Set(["g1"]));
  expect(collapsedGrid.length).toBe(5);
  expect(collapsedGrid.at(0)).toEqual({
    kind: "group",
    id: "group:g1",
    groupId: "g1",
    label: "Group A",
    count: 5,
    collapsed: true,
  });
  expect(collapsedGrid.findEntryRowIndex("C:\\HugeDir\\file_00000.txt")).toBe(-1);
  expect(collapsedGrid.findEntryRowIndex("C:\\HugeDir\\file_00011.txt")).toBe(4);
});
