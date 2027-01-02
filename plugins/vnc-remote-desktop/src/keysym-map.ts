export type ModifierName = "ctrl" | "alt" | "shift" | "meta";
export type SystemKeyName = "home" | "back" | "enter" | "escape" | "backspace" | "app_switch";

const NAMED_KEYSYMS: Record<string, number> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Return: 0xff0d,
  Pause: 0xff13,
  ScrollLock: 0xff14,
  Escape: 0xff1b,
  Esc: 0xff1b,
  Delete: 0xffff,
  Del: 0xffff,
  Home: 0xff50,
  ArrowLeft: 0xff51,
  Left: 0xff51,
  ArrowUp: 0xff52,
  Up: 0xff52,
  ArrowRight: 0xff53,
  Right: 0xff53,
  ArrowDown: 0xff54,
  Down: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  PrintScreen: 0xff61,
  Insert: 0xff63,
  ContextMenu: 0xff67,
  NumLock: 0xff7f,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
  Shift: 0xffe1,
  ShiftLeft: 0xffe1,
  ShiftRight: 0xffe2,
  Control: 0xffe3,
  ControlLeft: 0xffe3,
  ControlRight: 0xffe4,
  CapsLock: 0xffe5,
  Meta: 0xffeb,
  MetaLeft: 0xffeb,
  MetaRight: 0xffec,
  Super: 0xffeb,
  Alt: 0xffe9,
  AltLeft: 0xffe9,
  AltRight: 0xffea,
  AltGraph: 0xfe03,
  Space: 0x0020,
  " ": 0x0020,
};

const LOWERCASE_KEYSYMS = new Map<string, number>(
  Object.entries(NAMED_KEYSYMS).map(([k, v]) => [k.toLowerCase(), v]),
);

const MODIFIER_KEYSYMS: Record<ModifierName, number> = {
  ctrl: 0xffe3,
  alt: 0xffe9,
  shift: 0xffe1,
  meta: 0xffeb,
};

const SYSTEM_KEY_CHORDS: Record<SystemKeyName, readonly number[]> = {
  enter: [0xff0d],
  escape: [0xff1b],
  backspace: [0xff08],
  home: [0xffeb],
  back: [0xffe9, 0xff51],
  app_switch: [0xffe9, 0xff09],
};

export function codePointToKeySym(codePoint: number): number | null {
  if (codePoint === 0x0a || codePoint === 0x0d) return 0xff0d;
  if (codePoint === 0x09) return 0xff09;
  if (codePoint === 0x08) return 0xff08;
  if ((codePoint >= 0x20 && codePoint <= 0x7e) || (codePoint >= 0xa0 && codePoint <= 0xff)) {
    return codePoint;
  }
  if (codePoint >= 0x100 && codePoint <= 0x10ffff) {
    return 0x01000000 | codePoint;
  }
  return null;
}

export function keyToKeySym(key: string): number | null {
  const exact = NAMED_KEYSYMS[key];
  if (exact !== undefined) return exact;

  const chars = Array.from(key);
  if (chars.length === 1) {
    const cp = chars[0]!.codePointAt(0);
    return cp === undefined ? null : codePointToKeySym(cp);
  }

  return LOWERCASE_KEYSYMS.get(key.toLowerCase()) ?? null;
}

export function modifierToKeySym(modifier: ModifierName): number {
  return MODIFIER_KEYSYMS[modifier];
}

export function systemKeyToKeySyms(key: SystemKeyName): readonly number[] {
  return SYSTEM_KEY_CHORDS[key];
}

const ANDROID_KEYCODE_TO_SYSTEM_KEY: Record<number, SystemKeyName> = {
  3: "home",
  4: "back",
  66: "enter",
  67: "backspace",
  111: "escape",
  187: "app_switch",
};

/**
 * Maps OSP binary `0x00` key packets strictly to explicit protocol system keys.
 * Unknown numeric keycodes (e.g. Android TAB=61) return `null` so they never leak
 * into X11 KeySyms (regular keys travel as JSON `KeyboardEvent.key` events).
 */
export function resolveBinaryKeyInput(keycode: number): SystemKeyName | null {
  return ANDROID_KEYCODE_TO_SYSTEM_KEY[keycode] ?? null;
}

export function textToKeySyms(text: string): number[] {
  const keysyms: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    const sym = codePointToKeySym(cp);
    if (sym !== null) keysyms.push(sym);
  }
  return keysyms;
}

export function parseShortcut(shortcut: string): number[] {
  const rawParts = shortcut.split("+").map((p) => p.trim());
  const hasTrailingPlus =
    rawParts.length >= 2 &&
    rawParts[rawParts.length - 1] === "" &&
    rawParts[rawParts.length - 2] === "";
  const parts = rawParts.filter((p) => p.length > 0);
  if (hasTrailingPlus) parts.push("+");
  if (parts.length === 0) return [];

  const keysyms: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i]!;
    const lower = token.toLowerCase();
    if (i < parts.length - 1) {
      if (lower === "ctrl" || lower === "control") {
        keysyms.push(MODIFIER_KEYSYMS.ctrl);
        continue;
      }
      if (lower === "alt" || lower === "option") {
        keysyms.push(MODIFIER_KEYSYMS.alt);
        continue;
      }
      if (lower === "shift") {
        keysyms.push(MODIFIER_KEYSYMS.shift);
        continue;
      }
      if (lower === "meta" || lower === "super" || lower === "cmd" || lower === "command") {
        keysyms.push(MODIFIER_KEYSYMS.meta);
        continue;
      }
    }
    const sym = keyToKeySym(token);
    if (sym === null) {
      throw new Error(`Unsupported shortcut key: "${token}"`);
    }
    keysyms.push(sym);
  }
  return keysyms;
}
