import type { PlatformKind, StarterPromptCard } from "../types";

type PickFn = (en: string, zh: string) => string;

const identityPick: PickFn = (en) => en;

export function getMobileStarterPrompts(pick: PickFn): readonly StarterPromptCard[] {
  return [
    {
      id: "mobile-settings-roundtrip",
      title: pick("Inspect Settings", "检查系统设置"),
      subtitle: pick("Open Settings, scroll categories, and check layout", "打开系统设置并滚动核验主要分类"),
      icon: "inspect",
      stepCount: 3,
      prompt: pick(
        "1. Open System Settings on the device and confirm the main settings list is visible.\n" +
          "2. Scroll down to view additional system categories.\n" +
          "3. Report the top visible section headings and confirm no crash or error dialog appeared.",
        "1. 打开设备系统设置，确认主设置列表可见。\n" +
          "2. 向下滚动查看更多系统分类。\n" +
          "3. 汇总顶部可见分类标题，并确认没有崩溃或报错弹窗。",
      ),
    },
    {
      id: "mobile-screen-health",
      title: pick("Verify Active Screen", "核验当前屏幕"),
      subtitle: pick("Capture a screenshot and summarize visible controls", "截取当前画面并总结可见控件与状态"),
      icon: "play",
      stepCount: 2,
      prompt: pick(
        "1. Capture the current device screen.\n" +
          "2. Summarize the active app, key visible controls, and any warning or alert dialogs.",
        "1. 截取当前设备屏幕。\n" +
          "2. 总结当前应用、核心可见控件及任何告警或弹窗。",
      ),
    },
    {
      id: "mobile-back-home",
      title: pick("Home Navigation", "桌面导航检查"),
      subtitle: pick("Press Home and confirm launcher renders cleanly", "返回主屏幕并确认桌面布局渲染正常"),
      icon: "layers",
      stepCount: 2,
      prompt: pick(
        "1. Press the Home system key.\n" +
          "2. Confirm the launcher home screen is visible without layout issues.",
        "1. 按下系统 Home 键。\n" +
          "2. 确认桌面主屏显示正常且无布局异常。",
      ),
    },
    {
      id: "mobile-dialog-check",
      title: pick("Check App Diagnostics", "诊断设备状态"),
      subtitle: pick("Inspect foreground activity, battery, and alerts", "查看前台页面、系统弹窗与运行状态"),
      icon: "bug",
      stepCount: 2,
      prompt: pick(
        "1. Capture device diagnostics and current foreground screen state.\n" +
          "2. Report any blocking system dialog, crash, or abnormal status.",
        "1. 获取设备诊断信息和当前前台状态。\n" +
          "2. 汇报任何阻塞性弹窗、崩溃或异常状态。",
      ),
    },
  ];
}

export function getBrowserStarterPrompts(pick: PickFn): readonly StarterPromptCard[] {
  return [
    {
      id: "web-navigate-diagnose",
      title: pick("Open & Diagnose Page", "打开并诊断页面"),
      subtitle: pick("Check DOM readiness, HTTP status, and console logs", "检查 DOM 就绪状态、HTTP 响应与控制台日志"),
      icon: "inspect",
      stepCount: 3,
      prompt: pick(
        "1. Navigate to https://example.org and wait for load.\n" +
          "2. Run page_diagnostics and eval_console_errors.\n" +
          "3. Summarize page title, readiness status, and any HTTP or JS errors.",
        "1. 打开 https://example.org 并等待加载完成。\n" +
          "2. 调用 page_diagnostics 与 eval_console_errors。\n" +
          "3. 汇总页面标题、就绪状态及任何 HTTP 或 JS 错误。",
      ),
    },
    {
      id: "web-locate-interact",
      title: pick("Locate & Click Control", "定位并点击控件"),
      subtitle: pick("Use locate_elements to target controls precisely", "使用 locate_elements 精准定位后执行点击"),
      icon: "play",
      stepCount: 3,
      prompt: pick(
        "1. Inspect the active browser page using page_diagnostics.\n" +
          "2. Locate the primary visible link or button with locate_elements.\n" +
          "3. Click it and verify the resulting page state.",
        "1. 调用 page_diagnostics 检查当前浏览器页面。\n" +
          "2. 使用 locate_elements 定位主可见链接或按钮。\n" +
          "3. 点击并验证操作后的页面状态。",
      ),
    },
    {
      id: "web-network-check",
      title: pick("Audit Network Log", "检查网络请求"),
      subtitle: pick("Inspect HTTP counts and verify zero 4xx/5xx errors", "查看已捕获的 HTTP 响应并排查 4xx/5xx 异常"),
      icon: "bug",
      stepCount: 2,
      prompt: pick(
        "1. Run http_count on the active tab to inspect captured HTTP responses.\n" +
          "2. Report total requests, any 4xx/5xx responses, and console errors.",
        "1. 对当前标签页调用 http_count 检查 HTTP 响应。\n" +
          "2. 汇总总请求数、4xx/5xx 异常及控制台报错。",
      ),
    },
    {
      id: "web-multi-tab",
      title: pick("Review Open Tabs", "核验标签页状态"),
      subtitle: pick("List active tabs and verify the focused target URL", "列出所有标签页并确认当前聚焦页面地址"),
      icon: "layers",
      stepCount: 2,
      prompt: pick(
        "1. Call list_tabs to inspect all open pages in this browser instance.\n" +
          "2. Summarize each tab title, URL, and which tab is currently active.",
        "1. 调用 list_tabs 获取当前浏览器全部标签页。\n" +
          "2. 汇总每个标签页的标题、地址及当前激活页。",
      ),
    },
  ];
}

export function getDesktopStarterPrompts(pick: PickFn): readonly StarterPromptCard[] {
  return [
    {
      id: "desktop-inspect",
      title: pick("Inspect Desktop", "检查桌面状态"),
      subtitle: pick("Capture viewport and summarize open windows", "截取远程桌面并总结已打开窗口与焦点"),
      icon: "inspect",
      stepCount: 2,
      prompt: pick(
        "1. Capture a screenshot of the remote desktop.\n" +
          "2. List the visible windows and active application.",
        "1. 截取远程桌面当前画面。\n" +
          "2. 列出可见窗口及当前活动应用。",
      ),
    },
    {
      id: "desktop-terminal-check",
      title: pick("Check Terminal", "检查终端输出"),
      subtitle: pick("Inspect terminal prompt and responsiveness", "查看终端窗口并核验命令执行状态"),
      icon: "play",
      stepCount: 2,
      prompt: pick(
        "1. Locate the open terminal window on the desktop.\n" +
          "2. Report its visible prompt or output and verify the desktop is responsive.",
        "1. 定位桌面中打开的终端窗口。\n" +
          "2. 汇报可见提示符或输出并确认桌面响应正常。",
      ),
    },
    {
      id: "desktop-resolution",
      title: pick("Verify Display Layout", "核验显示布局"),
      subtitle: pick("Check taskbar, window edges, and scaling clarity", "检查任务栏、窗口边界及分辨率缩放清晰度"),
      icon: "layers",
      stepCount: 2,
      prompt: pick(
        "1. Capture the full desktop screen.\n" +
          "2. Confirm taskbar, menus, and window title bars are unclipped and readable.",
        "1. 截取完整远程桌面画面。\n" +
          "2. 确认任务栏、菜单和窗口标题栏清晰无裁剪。",
      ),
    },
    {
      id: "desktop-health",
      title: pick("Audit Active Alerts", "排查系统弹窗"),
      subtitle: pick("Scan desktop for error dialogs or stuck prompts", "扫描画面中的错误弹窗或阻塞提示"),
      icon: "bug",
      stepCount: 2,
      prompt: pick(
        "1. Capture the current desktop viewport.\n" +
          "2. Report any visible error dialog, crash notice, or stalled window.",
        "1. 截取当前远程桌面画面。\n" +
          "2. 汇报任何可见报错弹窗、崩溃提示或卡死窗口。",
      ),
    },
  ];
}

export function getPlatformStarterPrompts(platform: PlatformKind, pick: PickFn): readonly StarterPromptCard[] {
  if (platform === "web") return getBrowserStarterPrompts(pick);
  if (platform === "desktop") return getDesktopStarterPrompts(pick);
  return getMobileStarterPrompts(pick);
}

export const STARTER_PROMPTS: readonly StarterPromptCard[] = getMobileStarterPrompts(identityPick);
export const BROWSER_STARTER_PROMPTS: readonly StarterPromptCard[] = getBrowserStarterPrompts(identityPick);
export const PLATFORM_STARTER_PROMPTS: Partial<Record<PlatformKind, readonly StarterPromptCard[]>> = {
  android: STARTER_PROMPTS,
  ios: STARTER_PROMPTS,
  harmony: STARTER_PROMPTS,
  web: BROWSER_STARTER_PROMPTS,
  desktop: getDesktopStarterPrompts(identityPick),
};
