// Shared primitives, section registry, and keyword-matching helpers for SettingsView.
import type { JSX } from "nsh";
import { platform, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { OsShell } from "os-shell";
import { t } from "../../i18n";
import { indexStatus } from "../../store";
import { Icon, MOTION_CLASSES, Text, type IconName } from "../../ui";

export type SettingsSectionId =
  | "general"
  | "appearance"
  | "files"
  | "preview"
  | "shortcuts"
  | "launcher"
  | "disktree"
  | "smart"
  | "tidy"
  | "git"
  | "about";

const _requestedSettingsSection = signal<SettingsSectionId | null>(null);

export const requestedSettingsSection = () => _requestedSettingsSection();

export function requestSettingsSection(section: SettingsSectionId) {
  _requestedSettingsSection.set(section);
}

export function clearRequestedSettingsSection() {
  _requestedSettingsSection.set(null);
}

export interface SettingsTabUiState {
  section: SettingsSectionId;
  query: string;
  scrollY: number;
}

const _settingsTabStates = new Map<string, SettingsTabUiState>();

export function getSettingsTabState(tabKey: string): SettingsTabUiState | undefined {
  return _settingsTabStates.get(tabKey);
}

export function saveSettingsTabState(tabKey: string, state: SettingsTabUiState) {
  _settingsTabStates.delete(tabKey);
  _settingsTabStates.set(tabKey, state);
  if (_settingsTabStates.size > 32) {
    const oldest = _settingsTabStates.keys().next().value;
    if (oldest !== undefined) _settingsTabStates.delete(oldest);
  }
}

export type ShowCardFn = (section: SettingsSectionId, keywords: string) => boolean;

export const STARTUP_GROUP_KEYWORDS =
  "startup background tray system tray minimize notification area close restore tabs session open folder default handler explorer win+e single window multi window launch login autostart new tab default location home desktop downloads documents user 启动 后台 托盘 系统托盘 通知区域 关闭 恢复 标签页 默认 文件夹 资源管理器 单一窗口 多窗口 开机 自启动 打开位置 主页 桌面 下载 文档 用户目录";

export const PREVIEW_KEYWORDS =
  "file preview quick look space spacebar video audio autoplay mute muted silent loop repeat code wrap soft wrap markdown rendered source text limit size details pane 3d model webgl 文件 预览 快速预览 空格 空格键 视频 音频 自动播放 静音 循环 代码 自动换行 源码 体积 上限 详细信息 窗格 模型";

export const DISK_TREE_KEYWORDS =
  "disk space analyzer disktree treemap storage size files age sort oldest newest hidden apparent depth workers miser balanced aggressive battery 磁盘 空间 分析 树图 大小 文件 线程 深度";

export const SMART_COLLECTIONS_KEYWORDS =
  "smart collections virtual folder filter regex glob presets subfolder depth import export json 智能合集 智能文件夹 虚拟目录 筛选 正则 通配符 预设 子文件夹 深度 导入 导出";

export const AUTO_TIDY_KEYWORDS =
  "auto tidy organize rules watch background debounce automation banner dry run undo audit log rollback import export json 自动整理 文件整理 规则 提示条 后台 监听 防抖 预览 撤销 日志 回滚 导入 导出";

export const GIT_KEYWORDS =
  "git status overlay badge tortoise branch repo repository clean ignored untracked conflict modified deleted added executable path live watch auto refresh timeout concurrency workers cache local drives 状态 角标 图标 分支 仓库 干净 忽略 冲突 修改 路径 实时 监听 自动刷新 超时 并发 缓存 本地磁盘";

export const ABOUT_KEYWORDS =
  "about version build app id platform windows rust nsh velofiles github environment update updates upgrade check auto latest log logs diagnostics 关于 版本 软件 信息 环境 更新 检查 升级 自动更新 日志 诊断";

export const SETTINGS_KEYWORDS = {
  language: "language locale english chinese 简体中文 语言 跟随系统",
  theme: "appearance theme dark light gray color mode 主题 深色 浅色 深灰 外观",
  accent: "accent color swatch blue purple green orange rose slate 强调色 颜色",
  backdrop: "window material backdrop mica translucent solid 窗口 材质 云母 纯色",
  typography: "font family size typography noto sans sc system fonts 字体 字号 思源黑体 大小 微软雅黑",
  icons: "file icons lucide windows system native 图标 系统",
  folderView: "remember view per folder global layout details grid columns icon size 按文件夹 记忆 视图 全局 分栏 图标 布局",
  hidden: "show hidden items dotfiles system folders 隐藏 文件 文件夹",
  fileTags: "file tags colored labels finder sidebar red blue 彩色 标签",
  folderSizes: "auto-calculate folder size calculate auto details column recursive 自动计算 文件夹 大小",
  quickAccess: "windows quick access sync pinned favorites 快速访问 同步 收藏夹",
  pinnedMenu: "context menu pinned shell extensions order sort reorder drag more options 右键 菜单 固定 扩展 排序 拖拽",
  shortcuts: "keyboard shortcuts keybindings hotkey custom rebind reset conflict navigation tabs files workspace quick look 快捷键 按键 键位 自定义 修改 冲突 恢复默认 导航 标签页 文件",
  launcher: "quick launcher search listary ntfs mft refs service hotkey floating popup 快速启动器 搜索 索引 服务 快捷键 悬浮窗",
} as const;

export interface SectionDef {
  id: SettingsSectionId;
  label: () => string;
  icon: IconName;
  description: () => string;
}

export const SECTIONS: SectionDef[] = [
  {
    id: "general",
    label: () => t("settings.sections.general"),
    icon: "settings",
    description: () => t("settings.sections.generalDesc"),
  },
  {
    id: "appearance",
    label: () => t("settings.sections.appearance"),
    icon: "contrast",
    description: () => t("settings.sections.appearanceDesc"),
  },
  {
    id: "files",
    label: () => t("settings.sections.files"),
    icon: "folder",
    description: () => t("settings.sections.filesDesc"),
  },
  {
    id: "preview",
    label: () => t("settings.sections.preview"),
    icon: "eye",
    description: () => t("settings.sections.previewDesc"),
  },
  {
    id: "shortcuts",
    label: () => t("settings.sections.shortcuts"),
    icon: "keyboard",
    description: () => t("settings.sections.shortcutsDesc"),
  },
  {
    id: "launcher",
    label: () => t("settings.sections.launcher"),
    icon: "zap",
    description: () => t("settings.sections.launcherDesc"),
  },
  {
    id: "disktree",
    label: () => t("settings.sections.disktree"),
    icon: "chart-pie",
    description: () => t("settings.sections.disktreeDesc"),
  },
  {
    id: "smart",
    label: () => t("settings.sections.smart"),
    icon: "sparkles",
    description: () => t("settings.sections.smartDesc"),
  },
  {
    id: "tidy",
    label: () => t("settings.sections.tidy"),
    icon: "folder-input",
    description: () => t("settings.sections.tidyDesc"),
  },
  {
    id: "git",
    label: () => t("settings.sections.git"),
    icon: "git-branch",
    description: () => t("settings.sections.gitDesc"),
  },
  {
    id: "about",
    label: () => t("settings.sections.about"),
    icon: "info",
    description: () => t("settings.sections.aboutDesc"),
  },
];

let cachedWindowsVersionLabel: string | null | undefined;

export function formatPlatformName(): string {
  if (platform.os === "windows") {
    if (cachedWindowsVersionLabel === undefined) {
      try {
        cachedWindowsVersionLabel = OsShell.osVersionLabel?.() ?? null;
      } catch {
        cachedWindowsVersionLabel = null;
      }
    }
    if (cachedWindowsVersionLabel) {
      return cachedWindowsVersionLabel;
    }
  }
  const osName =
    platform.os === "windows"
      ? "Windows"
      : platform.os === "macos"
        ? "macOS"
        : platform.os === "linux"
          ? "Linux"
          : platform.os;
  return platform.version && platform.version !== "0.0"
    ? `${osName} ${platform.version}`
    : osName;
}

export function formatIndexSummary(): string {
  const st = indexStatus();
  if (st.state === "indexing") {
    return st.serviceConnected
      ? t("settings.launcher.summaryServiceScanning")
      : t("settings.launcher.summaryLocalScanning");
  }
  if (st.mode === "service" || st.mode === "ntfs-mft") {
    const label =
      st.mode === "service"
        ? t("settings.launcher.summaryService")
        : t("settings.launcher.summaryMft");
    const vols = st.indexedVolumes.map((v) => v.replace(/\\$/, "")).join(", ");
    const params = {
      label,
      vols,
      files: st.indexedFiles.toLocaleString(),
      apps: st.indexedApps,
    };
    return st.usnWatching
      ? t("settings.launcher.summaryReadyLive", params)
      : t("settings.launcher.summaryReady", params);
  }
  if (st.mode === "fallback") {
    return t("settings.launcher.summaryFallback", {
      files: st.indexedFiles.toLocaleString(),
      apps: st.indexedApps,
    });
  }
  return t("common.disabled");
}

export function matchesFilter(query: string, keywords: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return q
    .split(/\s+/)
    .filter(Boolean)
    .every((tok) => keywords.toLowerCase().includes(tok));
}

export function OptionChip(props: {
  label: string;
  selected: boolean;
  icon?: IconName;
  a11y?: string;
  testID?: string;
  onPress: () => void;
}) {
  return (
    <BaseButton
      selected={props.selected}
      testID={props.testID}
      accessibilityLabel={props.a11y ?? props.label}
      onPress={props.onPress}
      class={`h-8 flex-1 flex-row items-center justify-center gap-1.5 rounded-(--radius) border px-3 focus-visible:outline-2 focus-visible:outline-ring ${
        props.selected
          ? "border-primary bg-accent"
          : "border-border bg-card hover:bg-muted"
      } ${MOTION_CLASSES.hoverWash}`}
    >
      <If when={props.icon}>
        {(ic) => <Icon name={ic()} size={13} tone={props.selected ? "primary" : "muted"} />}
      </If>
      <Text
        class={`truncate text-xs ${
          props.selected ? "font-semibold text-foreground" : "text-muted-foreground"
        }`}
      >
        {props.label}
      </Text>
    </BaseButton>
  );
}

export function SettingCard(props: {
  title: string;
  description?: string;
  right?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <View class="gap-3 rounded-xl border border-border bg-background/50 p-4">
      <View class="flex-row items-center justify-between gap-4">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-[13px] font-medium text-foreground">{props.title}</Text>
          <If when={props.description}>
            {(desc) => <Text class="text-xs text-muted-foreground">{desc()}</Text>}
          </If>
        </View>
        {props.right}
      </View>
      <If when={props.children}>{props.children}</If>
    </View>
  );
}

export function SettingGroupRow(props: {
  icon: IconName;
  title: string;
  description?: string;
  note?: string | null;
  last?: boolean;
  right?: JSX.Element;
}) {
  return (
    <View class={`gap-1.5 px-4 py-3.5 ${props.last ? "" : "border-b border-border/60"}`}>
      <View class="flex-row items-center justify-between gap-4">
        <View class="flex-1 min-w-0 flex-row items-center gap-3">
          <View class="w-5 shrink-0 items-center justify-center">
            <Icon name={props.icon} size={15} tone="muted" />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-[13px] font-medium text-foreground">{props.title}</Text>
            <If when={props.description}>
              {(desc) => <Text class="text-xs text-muted-foreground">{desc()}</Text>}
            </If>
          </View>
        </View>
        <View class="shrink-0">{props.right}</View>
      </View>
      <If when={props.note}>
        {(note) => <Text class="pl-8 text-xs text-muted-foreground">{note()}</Text>}
      </If>
    </View>
  );
}
