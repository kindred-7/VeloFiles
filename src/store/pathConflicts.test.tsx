import { expect, test } from "nsh/test";
import { copyVariant, pathConflict, reservePaths, withPaths } from "./pathConflicts";

test("concurrent copies share reads but protect both directory trees across windows", async () => {
  await withPaths({ read: ["C:\\Work\\Src"], write: ["D:\\Dest\\Src"] }, async () => {
    expect(pathConflict({ read: ["C:/WORK/src/a"] })).toBe(null);
    expect(pathConflict({ write: ["C:/work/src2", "D:/dest/other"] })).toBe(null);
    for (const path of [
      "C:/work",
      "c:/work/src/",
      "C:/work/other/../src/new",
      "D:/",
      "D:/dest",
      "D:/dest/src/child",
    ]) {
      expect(!!pathConflict({ write: [path] })).toBe(true);
    }
    expect(!!pathConflict({ read: ["\\\\?\\D:\\DEST\\src"] })).toBe(true);
    expect(!!pathConflict({ read: ["D:/dest"] })).toBe(true);
    expect(typeof reservePaths({ write: ["E:/free", "C:/work"] })).toBe("string");
    expect(pathConflict({ write: ["E:/free"] })).toBe(null);
  });
  expect(pathConflict({ write: ["C:/work", "D:/dest"] })).toBe(null);
});

test("keep-both and archive output reservations cover numbered children in either order", async () => {
  const numbered = [copyVariant("//server/share/a.txt"), "C:/out/files.tar.gz", "C:/out/project"];
  const outputs = [
    "\\\\?\\UNC\\SERVER\\share\\a - Copy (2).txt",
    "C:/out/files (3).tar.gz",
    "C:/out/project (2)/data",
  ];
  await withPaths({ numbered }, async () => {
    for (const path of outputs) expect(!!pathConflict({ read: [path] })).toBe(true);
    expect(pathConflict({ write: ["C:/out/project-old", "//server/share/a.txt"] })).toBe(null);
  });
  await withPaths({ read: outputs }, async () => {
    for (const path of numbered) expect(!!pathConflict({ numbered: [path] })).toBe(true);
  });
});

test("rejects busy work before scheduling, never replays it, and releases after failure", async () => {
  let starts = 0;
  let finish!: () => void;
  const pending = withPaths(
    { write: ["/work"], trash: "add" },
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  expect(!!pathConflict({ trash: "manage" })).toBe(true);
  expect(pathConflict({ trash: "add" })).toBe(null);
  const blocked = await withPaths({ read: ["/work/a"] }, async () => {
    starts++;
  }).catch((err) => err);
  expect(blocked instanceof Error).toBe(true);
  finish();
  await pending;
  expect(starts).toBe(0);
  await withPaths({ write: ["/work/a"], trash: "manage" }, async () => {
    throw new Error("failed");
  }).catch((err) => expect(err.message).toBe("failed"));
  expect(pathConflict({ write: ["/work"], trash: "manage" })).toBe(null);
});

test("normalizes leading/trailing whitespace and dot-only segments on Windows paths", async () => {
  await withPaths({ write: ["C:\\Work\\Src"] }, async () => {
    expect(!!pathConflict({ read: ["  C:\\Work\\Src\\file.txt  "] })).toBe(true);
    expect(!!pathConflict({ read: ["C:\\Work\\...\\Src"] })).toBe(true);
  });
});
