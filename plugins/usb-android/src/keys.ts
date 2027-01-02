import { AndroidKeyCode, AndroidKeyEventMeta } from "@yume-chan/scrcpy";

export const ANDROID_KEYCODE_APP_SWITCH = 187;

export type OspSystemKey = "home" | "back" | "enter" | "escape" | "backspace" | "app_switch";
export type OspKeyModifier = "ctrl" | "alt" | "shift" | "meta";

export interface MappedAndroidKey {
  readonly keyCode: number;
  readonly metaState: number;
}

const MODIFIER_ALIASES: Record<string, OspKeyModifier> = {
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  option: "alt",
  shift: "shift",
  meta: "meta",
  cmd: "meta",
  command: "meta",
  super: "meta",
  win: "meta",
  windows: "meta",
};

const SINGLE_CHAR_KEYCODES: Record<string, number> = {
  " ": AndroidKeyCode.Space,
  ",": AndroidKeyCode.Comma,
  ".": AndroidKeyCode.Period,
  "-": AndroidKeyCode.Minus,
  "=": AndroidKeyCode.Equal,
  "[": AndroidKeyCode.BracketLeft,
  "]": AndroidKeyCode.BracketRight,
  "\\": AndroidKeyCode.Backslash,
  ";": AndroidKeyCode.Semicolon,
  "'": AndroidKeyCode.Quote,
  "/": AndroidKeyCode.Slash,
  "`": AndroidKeyCode.Backquote,
  "@": AndroidKeyCode.At,
  "*": AndroidKeyCode.Star,
  "#": AndroidKeyCode.Pound,
  "+": AndroidKeyCode.Plus,
};

const NAMED_KEYCODES: Record<string, number> = {
  arrowup: AndroidKeyCode.ArrowUp,
  up: AndroidKeyCode.ArrowUp,
  dpadup: AndroidKeyCode.ArrowUp,
  arrowdown: AndroidKeyCode.ArrowDown,
  down: AndroidKeyCode.ArrowDown,
  dpaddown: AndroidKeyCode.ArrowDown,
  arrowleft: AndroidKeyCode.ArrowLeft,
  left: AndroidKeyCode.ArrowLeft,
  dpadleft: AndroidKeyCode.ArrowLeft,
  arrowright: AndroidKeyCode.ArrowRight,
  right: AndroidKeyCode.ArrowRight,
  dpadright: AndroidKeyCode.ArrowRight,
  tab: AndroidKeyCode.Tab,
  enter: AndroidKeyCode.Enter,
  return: AndroidKeyCode.Enter,
  backspace: AndroidKeyCode.Backspace,
  del: AndroidKeyCode.Delete,
  delete: AndroidKeyCode.Delete,
  forwarddelete: AndroidKeyCode.Delete,
  forwarddel: AndroidKeyCode.Delete,
  escape: AndroidKeyCode.Escape,
  esc: AndroidKeyCode.Escape,
  home: AndroidKeyCode.Home,
  movehome: AndroidKeyCode.Home,
  end: AndroidKeyCode.End,
  moveend: AndroidKeyCode.End,
  pageup: AndroidKeyCode.PageUp,
  pgup: AndroidKeyCode.PageUp,
  pagedown: AndroidKeyCode.PageDown,
  pgdn: AndroidKeyCode.PageDown,
  insert: AndroidKeyCode.Insert,
  space: AndroidKeyCode.Space,
  spacebar: AndroidKeyCode.Space,
  capslock: AndroidKeyCode.CapsLock,
  printscreen: AndroidKeyCode.PrintScreen,
  pause: AndroidKeyCode.Pause,
  contextmenu: AndroidKeyCode.ContextMenu,
  menu: AndroidKeyCode.ContextMenu,
  control: AndroidKeyCode.ControlLeft,
  ctrl: AndroidKeyCode.ControlLeft,
  shift: AndroidKeyCode.ShiftLeft,
  alt: AndroidKeyCode.AltLeft,
  meta: AndroidKeyCode.MetaLeft,
  back: AndroidKeyCode.AndroidBack,
  appswitch: ANDROID_KEYCODE_APP_SWITCH,
  audiovolumeup: AndroidKeyCode.VolumeUp,
  volumeup: AndroidKeyCode.VolumeUp,
  audiovolumedown: AndroidKeyCode.VolumeDown,
  volumedown: AndroidKeyCode.VolumeDown,
  audiovolumemute: AndroidKeyCode.VolumeMute,
  volumemute: AndroidKeyCode.VolumeMute,
  f1: AndroidKeyCode.F1,
  f2: AndroidKeyCode.F2,
  f3: AndroidKeyCode.F3,
  f4: AndroidKeyCode.F4,
  f5: AndroidKeyCode.F5,
  f6: AndroidKeyCode.F6,
  f7: AndroidKeyCode.F7,
  f8: AndroidKeyCode.F8,
  f9: AndroidKeyCode.F9,
  f10: AndroidKeyCode.F10,
  f11: AndroidKeyCode.F11,
  f12: AndroidKeyCode.F12,
};

const EDIT_KEY_ALIASES: Record<string, MappedAndroidKey> = {
  selectall: {
    keyCode: AndroidKeyCode.KeyA,
    metaState: AndroidKeyEventMeta.Ctrl | AndroidKeyEventMeta.CtrlLeft,
  },
  copy: { keyCode: AndroidKeyCode.AndroidCopy, metaState: 0 },
  paste: { keyCode: AndroidKeyCode.AndroidPaste, metaState: 0 },
  cut: { keyCode: AndroidKeyCode.AndroidCut, metaState: 0 },
};

function metaStateForModifiers(modifiers: readonly OspKeyModifier[] = []): number {
  let metaState = 0;
  for (const raw of modifiers) {
    const mod = MODIFIER_ALIASES[String(raw).trim().toLowerCase()];
    if (mod === "ctrl") metaState |= AndroidKeyEventMeta.Ctrl | AndroidKeyEventMeta.CtrlLeft;
    else if (mod === "alt") metaState |= AndroidKeyEventMeta.Alt | AndroidKeyEventMeta.AltLeft;
    else if (mod === "shift") metaState |= AndroidKeyEventMeta.Shift | AndroidKeyEventMeta.ShiftLeft;
    else if (mod === "meta") metaState |= AndroidKeyEventMeta.Meta | AndroidKeyEventMeta.MetaLeft;
  }
  return metaState;
}

function parseKeyChord(
  key: string,
  modifiers: readonly OspKeyModifier[],
): { key: string; modifiers: readonly OspKeyModifier[] } {
  if (!key.includes("+") || key.length === 1) return { key, modifiers };
  const parts = key.split("+");
  const base = parts.at(-1);
  if (parts.length < 2 || !base) return { key, modifiers };
  const merged: OspKeyModifier[] = [...modifiers];
  for (const part of parts.slice(0, -1)) {
    const mod = MODIFIER_ALIASES[part.trim().toLowerCase()];
    if (!mod) return { key, modifiers };
    merged.push(mod);
  }
  const normalizedBase = base.length === 1 && base >= "A" && base <= "Z" ? base.toLowerCase() : base;
  return { key: normalizedBase, modifiers: merged };
}

function normalizeKeyToken(raw: string): string {
  let token = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (token.startsWith("keycode") && token.length > "keycode".length) {
    token = token.slice("keycode".length);
  }
  return token;
}

function mapSingleCharKey(key: string, metaState: number): MappedAndroidKey | null {
  if (key.length !== 1) return null;
  const code = key.charCodeAt(0);
  if (code >= 97 && code <= 122) return { keyCode: AndroidKeyCode.KeyA + (code - 97), metaState };
  if (code >= 65 && code <= 90) {
    return { keyCode: AndroidKeyCode.KeyA + (code - 65), metaState: metaState | AndroidKeyEventMeta.Shift };
  }
  if (code >= 48 && code <= 57) return { keyCode: AndroidKeyCode.Digit0 + (code - 48), metaState };
  const punct = SINGLE_CHAR_KEYCODES[key];
  if (punct !== undefined) return { keyCode: punct, metaState };
  return null;
}

/** Maps OSP `system_key` names (Android navigation/edit aliases) to Android keycode + metastate. */
export function mapSystemKeyWithMetaToAndroid(key: string): MappedAndroidKey | null {
  switch (normalizeKeyToken(key)) {
    case "home":
      return { keyCode: AndroidKeyCode.AndroidHome, metaState: 0 };
    case "back":
      return { keyCode: AndroidKeyCode.AndroidBack, metaState: 0 };
    case "enter":
    case "return":
      return { keyCode: AndroidKeyCode.Enter, metaState: 0 };
    case "escape":
    case "esc":
      return { keyCode: AndroidKeyCode.Escape, metaState: 0 };
    case "backspace":
      return { keyCode: AndroidKeyCode.Backspace, metaState: 0 };
    case "appswitch":
      return { keyCode: ANDROID_KEYCODE_APP_SWITCH, metaState: 0 };
    case "tab":
      return { keyCode: AndroidKeyCode.Tab, metaState: 0 };
    case "del":
    case "delete":
    case "forwarddelete":
    case "forwarddel":
      return { keyCode: AndroidKeyCode.Delete, metaState: 0 };
    case "movehome":
      return { keyCode: AndroidKeyCode.Home, metaState: 0 };
    case "moveend":
      return { keyCode: AndroidKeyCode.End, metaState: 0 };
    case "pageup":
      return { keyCode: AndroidKeyCode.PageUp, metaState: 0 };
    case "pagedown":
      return { keyCode: AndroidKeyCode.PageDown, metaState: 0 };
    case "copy":
      return EDIT_KEY_ALIASES.copy!;
    case "paste":
      return EDIT_KEY_ALIASES.paste!;
    case "cut":
      return EDIT_KEY_ALIASES.cut!;
    case "selectall":
      return EDIT_KEY_ALIASES.selectall!;
    default:
      return null;
  }
}

/** Maps OSP `system_key` names that require no modifier metastate to Android keycodes. */
export function mapSystemKeyToAndroid(key: string): number | null {
  const mapped = mapSystemKeyWithMetaToAndroid(key);
  return mapped && mapped.metaState === 0 ? mapped.keyCode : null;
}

/**
 * Normalized key-name -> Android keycode + metastate mapping. Supports W3C names,
 * lowercase/underscore/KEYCODE_* aliases, single ASCII characters, editing aliases
 * (`select_all`/`copy`/`paste`/`cut`), and `ctrl+<key>` chord strings.
 */
export function mapW3cKeyToAndroid(key: string, modifiers: readonly OspKeyModifier[] = []): MappedAndroidKey | null {
  const chord = parseKeyChord(key, modifiers);
  const metaState = metaStateForModifiers(chord.modifiers);
  const direct = mapSingleCharKey(chord.key, metaState);
  if (direct) return direct;
  const token = normalizeKeyToken(chord.key);
  if (!token) return null;
  const normalizedSingle = mapSingleCharKey(token, metaState);
  if (normalizedSingle) return normalizedSingle;
  const edit = EDIT_KEY_ALIASES[token];
  if (edit) return { keyCode: edit.keyCode, metaState: metaState | edit.metaState };
  const named = NAMED_KEYCODES[token];
  if (named !== undefined) return { keyCode: named, metaState };
  return null;
}
