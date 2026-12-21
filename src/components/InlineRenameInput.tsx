import type { InputRef } from "nsh";
import { cleanup, keymap } from "nsh";
import type { FileEntry } from "explorer-fs";
import { t } from "../i18n";
import {
  cancelInlineRename,
  commitInlineRename,
  cycleInlineRename,
  inlineRename,
  inlineRenameDraft,
  setInlineRenameDraft,
} from "../store";
import { Input } from "../ui";

/** Returns the UTF-16 end index of the filename stem so extensions stay unselected during inline rename. */
export function renameSelectionEnd(name: string, isDir: boolean): number {
  if (isDir) return name.length;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? dot : name.length;
}

function InlineRenameKeys() {
  keymap.bind("escape", () => cancelInlineRename(), { when: "always" });
  keymap.bind(
    {
      tab: () => cycleInlineRename(1),
      "shift+tab": () => cycleInlineRename(-1),
    },
    { when: "always", forFocus: true, overFocused: true },
  );
  return null;
}

/** Windows Explorer-style inline rename input embedded directly inside a file row or Grid tile. */
export function InlineRenameInput(props: {
  entry: FileEntry;
  variant: "list" | "grid" | "columns";
}) {
  let inputRef: InputRef | undefined;
  let focusTimer: ReturnType<typeof setTimeout> | undefined;
  let selectTimer: ReturnType<typeof setTimeout> | undefined;
  let hasFocused = false;
  let didSelectInitial = false;

  cleanup(() => {
    if (focusTimer !== undefined) {
      clearTimeout(focusTimer);
      focusTimer = undefined;
    }
    if (selectTimer !== undefined) {
      clearTimeout(selectTimer);
      selectTimer = undefined;
    }
  });

  const applyStemSelection = () => {
    if (!inputRef) return;
    inputRef.setSelection(0, renameSelectionEnd(props.entry.name, props.entry.isDir));
  };

  const handleRef = (r: InputRef) => {
    inputRef = r;
    if (focusTimer !== undefined) clearTimeout(focusTimer);
    focusTimer = setTimeout(() => {
      focusTimer = undefined;
      if (!inputRef) return;
      if (!hasFocused) {
        inputRef.focus();
      }
      applyStemSelection();
    }, 0);
  };

  const isGrid = props.variant === "grid";
  const inputClass =
    props.variant === "grid"
      ? "h-auto min-h-7 w-full min-w-0 rounded-sm border-primary bg-card px-1 py-0.5 text-center text-xs leading-4"
      : props.variant === "columns"
        ? "h-6 flex-1 min-w-0 rounded-sm border-primary bg-card px-1.5 text-xs"
        : "h-6 flex-1 min-w-0 rounded-sm border-primary bg-card px-1.5 text-[13px]";

  return (
    <>
      <Input
        ref={handleRef}
        value={inlineRenameDraft()}
        onChange={setInlineRenameDraft}
        onFocus={() => {
          hasFocused = true;
          if (!didSelectInitial) {
            didSelectInitial = true;
            if (selectTimer !== undefined) clearTimeout(selectTimer);
            selectTimer = setTimeout(() => {
              selectTimer = undefined;
              applyStemSelection();
            }, 0);
          }
        }}
        onSubmit={() => commitInlineRename()}
        onBlur={() => {
          // Tab moves the rename to the next entry before this input unmounts;
          // only commit while this entry is still the rename target.
          if (hasFocused && inlineRename()?.entry.path === props.entry.path) {
            commitInlineRename();
          }
        }}
        multiline={isGrid}
        submitBehavior="blurAndSubmit"
        scrollbar={false}
        returnKeyType="done"
        accessibilityLabel={t("fileList.renameEntry", { name: props.entry.name })}
        testID="inline-rename-input"
        class={inputClass}
      />
      <InlineRenameKeys />
    </>
  );
}
