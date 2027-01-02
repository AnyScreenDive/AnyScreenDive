export interface PageSelectOptionSnapshot {
  readonly text: string;
  readonly value?: string;
  readonly selected?: boolean;
  readonly disabled?: boolean;
}

export interface PageFormControlSnapshot {
  readonly tag: string;
  readonly type?: string;
  readonly role?: string;
  readonly name?: string;
  readonly id?: string;
  readonly label?: string;
  readonly value?: string;
  readonly checked?: boolean;
  readonly selected?: boolean;
  readonly selectedText?: string;
  readonly disabled?: boolean;
  readonly options?: readonly PageSelectOptionSnapshot[];
  readonly optionsTruncated?: boolean;
}

export const MAX_PAGE_FORM_CONTROLS = 100;
export const MAX_PAGE_CONTROL_VALUE_CHARS = 200;
export const MAX_PAGE_CONTROL_LABEL_CHARS = 120;
export const MAX_PAGE_SELECT_OPTIONS = 25;
export const MAX_PAGE_SELECT_OPTION_TEXT_CHARS = 60;
export const DEFAULT_PAGE_TEXT_CONTROL_LIMIT = 40;
export const MAX_PAGE_TEXT_CONTROLS_JSON_CHARS = 3_000;
export const MAX_REPETITIVE_UNLABELED_CONTROLS = 3;
export const MAX_PAGE_TEXT_CONTROLS_SHARE = 0.35;

export function computePageTextControlsBudget(maxChars: number): number {
  const safeMax = Number.isFinite(maxChars) ? Math.max(0, Math.trunc(maxChars)) : 4_000;
  return Math.min(MAX_PAGE_TEXT_CONTROLS_JSON_CHARS, Math.floor(safeMax * MAX_PAGE_TEXT_CONTROLS_SHARE));
}

/** Shared self-contained `<select>` option extractor (reused in locate_elements and get_page_text). */
export function readSelectOptions(
  target: any,
  maxOptions = MAX_PAGE_SELECT_OPTIONS,
  maxOptionText = MAX_PAGE_SELECT_OPTION_TEXT_CHARS,
): { options?: PageSelectOptionSnapshot[]; truncated: boolean } {
  if (!target || target.nodeType !== 1 || String(target.tagName || "").toLowerCase() !== "select") {
    return { options: undefined, truncated: false };
  }
  try {
    const raw = target.options;
    const total = raw && typeof raw.length === "number" ? raw.length : 0;
    const options: PageSelectOptionSnapshot[] = [];
    let truncated = false;
    for (let i = 0; i < total; i += 1) {
      if (options.length >= maxOptions) {
        truncated = true;
        break;
      }
      const opt = raw[i];
      if (!opt) continue;
      const cleaned = String(opt.text || opt.label || opt.textContent || "").replace(/\s+/g, " ").trim();
      const text = cleaned.length > maxOptionText ? cleaned.slice(0, maxOptionText) : cleaned;
      if (!text) continue;
      const item: any = { text };
      const rawVal = typeof opt.value === "string" ? opt.value : String(opt.value == null ? "" : opt.value);
      if (rawVal !== text) item.value = rawVal.length > maxOptionText ? rawVal.slice(0, maxOptionText) : rawVal;
      if (opt.selected === true) item.selected = true;
      if (opt.disabled === true) item.disabled = true;
      options.push(item as PageSelectOptionSnapshot);
    }
    return { options: options.length ? options : undefined, truncated };
  } catch {
    return { options: undefined, truncated: false };
  }
}

/** Normalizes raw `<select>` options into a bounded list. */
export function normalizeSelectOptions(
  rawOptions: unknown,
  rawTruncated = false,
): { options?: PageSelectOptionSnapshot[]; optionsTruncated: boolean } {
  const options: PageSelectOptionSnapshot[] = [];
  let optionsTruncated = rawTruncated === true;
  const list = Array.isArray(rawOptions) ? rawOptions : [];
  for (const rawOption of list) {
    if (options.length >= MAX_PAGE_SELECT_OPTIONS) {
      optionsTruncated = true;
      break;
    }
    const opt = typeof rawOption === "string" ? { text: rawOption } : rawOption;
    if (!opt || typeof opt !== "object") continue;
    const optRec = opt as Record<string, unknown>;
    const optText = typeof optRec.text === "string" ? optRec.text.trim().slice(0, MAX_PAGE_SELECT_OPTION_TEXT_CHARS) : "";
    if (!optText) continue;
    const optItem: Record<string, unknown> = { text: optText };
    if (typeof optRec.value === "string") optItem.value = optRec.value.slice(0, MAX_PAGE_SELECT_OPTION_TEXT_CHARS);
    if (optRec.selected === true) optItem.selected = true;
    if (optRec.disabled === true) optItem.disabled = true;
    options.push(optItem as unknown as PageSelectOptionSnapshot);
  }
  return { options: options.length ? options : undefined, optionsTruncated };
}

/**
 * Self-contained DOM extractor injected into Runtime.evaluate via Function.toString().
 * Collects objective standard HTML/ARIA form-control state without site-specific logic.
 */
export function extractPageFormControls(root: any): { controls: PageFormControlSnapshot[]; truncated: boolean } {
  const MAX_CONTROLS = 100;
  const MAX_VALUE = 200;
  const MAX_LABEL = 120;
  const MAX_OPTIONS = 25;
  const MAX_OPTION_TEXT = 60;
  const clean = (s: any) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  const cap = (s: any, max: number) => {
    const t = String(s == null ? "" : s);
    return t.length > max ? t.slice(0, max) : t;
  };
  const tagOf = (n: any) => (n && n.tagName ? String(n.tagName).toLowerCase() : "");
  const roleOf = (n: any) => clean((n && n.getAttribute && n.getAttribute("role")) || "").toLowerCase();
  const inputTypeOf = (n: any) => String((n && n.getAttribute && n.getAttribute("type")) || "text").toLowerCase();
  const isFormNode = (n: any) => {
    if (!n || n.nodeType !== 1) return false;
    const t = tagOf(n);
    if (t === "input" || t === "textarea" || t === "select") return true;
    const r = roleOf(n);
    return r === "radio" || r === "checkbox" || r === "switch";
  };
  const labelOf = (n: any) => {
    let text = "";
    try {
      if (n.labels && n.labels.length > 0) {
        text = clean(n.labels[0].innerText || n.labels[0].textContent || "");
      }
    } catch {}
    if (!text && n.getAttribute) {
      text = clean(n.getAttribute("aria-label") || "");
      if (!text) {
        const ids = String(n.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean);
        if (ids.length > 0 && n.ownerDocument && n.ownerDocument.getElementById) {
          const parts: string[] = [];
          for (let i = 0; i < ids.length; i += 1) {
            const ref = n.ownerDocument.getElementById(ids[i]);
            if (ref) parts.push(clean(ref.innerText || ref.textContent || ""));
          }
          text = clean(parts.join(" "));
        }
      }
      if (!text) text = clean(n.getAttribute("placeholder") || n.getAttribute("title") || "");
    }
    return cap(text, MAX_LABEL);
  };
  const associatedControl = (n: any) => {
    if (!n || n.nodeType !== 1) return null;
    const t = tagOf(n);
    if (t === "input" || t === "textarea" || t === "select") return n;
    if (isFormNode(n)) return n;
    if (t === "label") {
      try {
        if (n.control) return n.control;
      } catch {}
      const forId = n.getAttribute && n.getAttribute("for");
      if (forId && n.ownerDocument && n.ownerDocument.getElementById) {
        const ref = n.ownerDocument.getElementById(forId);
        if (ref) return ref;
      }
      return n.querySelector ? n.querySelector('input,textarea,select,[role="radio"],[role="checkbox"],[role="switch"]') : null;
    }
    return null;
  };
  const checkedOf = (el: any, control: any) => {
    const candidates = control && control !== el ? [el, control] : [el];
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      if (!c || c.nodeType !== 1) continue;
      const t = tagOf(c);
      const r = roleOf(c);
      if (t === "input" && (inputTypeOf(c) === "checkbox" || inputTypeOf(c) === "radio")) return c.checked === true;
      if (r === "checkbox" || r === "radio" || r === "switch") {
        const a = c.getAttribute && c.getAttribute("aria-checked");
        if (a === "true") return true;
        if (a === "false") return false;
      }
    }
    return undefined;
  };
  const selectedOf = (el: any, control: any) => {
    const candidates = control && control !== el ? [el, control] : [el];
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      if (!c || c.nodeType !== 1) continue;
      if (tagOf(c) === "option") return c.selected === true;
      if (c.hasAttribute && c.hasAttribute("aria-selected")) return c.getAttribute("aria-selected") === "true";
    }
    return undefined;
  };
  const controlValueOf = (el: any, control: any) => {
    const target = control || el;
    if (!target || target.nodeType !== 1) return undefined;
    const t = tagOf(target);
    if (t === "input") {
      const ty = inputTypeOf(target);
      if (ty === "password" || ty === "hidden") return undefined;
      if ((ty === "checkbox" || ty === "radio") && !(target.hasAttribute && target.hasAttribute("value"))) return undefined;
      return cap(typeof target.value === "string" ? target.value : String(target.value == null ? "" : target.value), MAX_VALUE);
    }
    if (t === "textarea" || t === "select" || t === "option") {
      return cap(typeof target.value === "string" ? target.value : String(target.value == null ? "" : target.value), MAX_VALUE);
    }
    if (target.hasAttribute && target.hasAttribute("aria-valuetext")) {
      const text = clean(target.getAttribute("aria-valuetext"));
      return text ? cap(text, MAX_VALUE) : undefined;
    }
    return undefined;
  };
  const selectedTextOf = (el: any, control: any) => {
    const target = control || el;
    if (!target || target.nodeType !== 1 || tagOf(target) !== "select") return undefined;
    try {
      const opts = target.selectedOptions ? Array.from(target.selectedOptions) : [];
      const parts: string[] = [];
      for (let i = 0; i < opts.length; i += 1) {
        const opt = opts[i] as any;
        const text = clean(opt.text || opt.label || opt.textContent || "");
        if (text) parts.push(text);
      }
      const joined = parts.join(", ");
      return joined ? cap(joined, MAX_LABEL) : undefined;
    } catch {
      return undefined;
    }
  };
  const selectOptionsOf = (el: any, control: any) => readSelectOptions(control || el, MAX_OPTIONS, MAX_OPTION_TEXT);
  const nodes: any[] = [];
  const seen = new Set<any>();
  const addNode = (n: any) => {
    if (!n || n.nodeType !== 1) return;
    if (!isFormNode(n) && tagOf(n) !== "option") {
      if (tagOf(n) !== "label") return;
      const ctl = associatedControl(n);
      if (!ctl || !isFormNode(ctl) || seen.has(ctl)) return;
      seen.add(ctl);
      nodes.push(ctl);
      return;
    }
    if (seen.has(n)) return;
    seen.add(n);
    nodes.push(n);
  };
  if (isFormNode(root) || tagOf(root) === "label" || tagOf(root) === "option") addNode(root);
  if (root && root.querySelectorAll) {
    const found = root.querySelectorAll('input,textarea,select,[role="radio"],[role="checkbox"],[role="switch"]');
    for (let i = 0; i < found.length; i += 1) addNode(found[i]);
    const labels = root.querySelectorAll("label");
    for (let i = 0; i < labels.length; i += 1) addNode(labels[i]);
  }
  const MAX_REPEAT_UNLABELED = 3;
  const primary: PageFormControlSnapshot[] = [];
  const fallback: PageFormControlSnapshot[] = [];
  const repeatCounts = new Map<string, number>();
  let truncated = false;
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    const t = tagOf(el);
    if (t === "input" && inputTypeOf(el) === "hidden") continue;
    const control = associatedControl(el) || el;
    const item: any = { tag: t };
    if (t === "input") item.type = inputTypeOf(el);
    const role = roleOf(el);
    if (role) item.role = role;
    const name = el.getAttribute && el.getAttribute("name");
    if (name) item.name = cap(clean(name), MAX_LABEL);
    const id = el.getAttribute && el.getAttribute("id");
    if (id) item.id = cap(clean(id), MAX_LABEL);
    const label = labelOf(el);
    if (label) item.label = label;
    const isToggle =
      (t === "input" && (item.type === "checkbox" || item.type === "radio")) ||
      role === "checkbox" ||
      role === "radio" ||
      role === "switch";
    const isUnlabeledToggle = isToggle && !label;
    if (isUnlabeledToggle) {
      const rKey = `${t}|${item.type || ""}|${role}|${item.name || ""}`;
      const seenCount = repeatCounts.get(rKey) ?? 0;
      if (seenCount >= MAX_REPEAT_UNLABELED) {
        truncated = true;
        continue;
      }
      repeatCounts.set(rKey, seenCount + 1);
    }
    const value = controlValueOf(el, control);
    if (value !== undefined) item.value = value;
    const checked = checkedOf(el, control);
    if (typeof checked === "boolean") item.checked = checked;
    const selected = selectedOf(el, control);
    if (typeof selected === "boolean") item.selected = selected;
    const selectedText = selectedTextOf(el, control);
    if (selectedText !== undefined) item.selectedText = selectedText;
    if (tagOf(control) === "select" || t === "select") {
      const selectFacts = selectOptionsOf(el, control);
      if (selectFacts.options) item.options = selectFacts.options;
      if (selectFacts.truncated) item.optionsTruncated = true;
    }
    if (el.disabled === true || (el.getAttribute && el.getAttribute("aria-disabled") === "true")) item.disabled = true;
    if (isUnlabeledToggle) fallback.push(item as PageFormControlSnapshot);
    else primary.push(item as PageFormControlSnapshot);
  }
  const controls: PageFormControlSnapshot[] = [];
  for (let i = 0; i < primary.length; i += 1) {
    if (controls.length >= MAX_CONTROLS) { truncated = true; break; }
    controls.push(primary[i]!);
  }
  for (let i = 0; i < fallback.length; i += 1) {
    if (controls.length >= MAX_CONTROLS) { truncated = true; break; }
    controls.push(fallback[i]!);
  }
  return { controls, truncated };
}

/** Defensively normalizes page-provided control facts and strips sensitive values. */
export function normalizePageFormControls(raw: unknown): PageFormControlSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const out: PageFormControlSnapshot[] = [];
  for (const entry of raw) {
    if (out.length >= MAX_PAGE_FORM_CONTROLS) break;
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const tag = typeof rec.tag === "string" && rec.tag.trim() ? rec.tag.trim().toLowerCase().slice(0, 24) : "";
    if (!tag) continue;
    const item: Record<string, unknown> = { tag };
    const readText = (key: string, max: number): string | undefined => {
      const value = rec[key];
      if (typeof value !== "string") return undefined;
      const trimmed = value.trim();
      return trimmed ? value.slice(0, max) : undefined;
    };
    const type = readText("type", 32);
    if (type) item.type = type.toLowerCase();
    const role = readText("role", 32);
    if (role) item.role = role.toLowerCase();
    const name = readText("name", MAX_PAGE_CONTROL_LABEL_CHARS);
    if (name) item.name = name;
    const id = readText("id", MAX_PAGE_CONTROL_LABEL_CHARS);
    if (id) item.id = id;
    const label = readText("label", MAX_PAGE_CONTROL_LABEL_CHARS);
    if (label) item.label = label;
    const sensitive = tag === "input" && (item.type === "password" || item.type === "hidden");
    if (!sensitive && typeof rec.value === "string") item.value = rec.value.slice(0, MAX_PAGE_CONTROL_VALUE_CHARS);
    if (typeof rec.checked === "boolean") item.checked = rec.checked;
    if (typeof rec.selected === "boolean") item.selected = rec.selected;
    const selectedText = readText("selectedText", MAX_PAGE_CONTROL_LABEL_CHARS);
    if (selectedText) item.selectedText = selectedText;
    if (rec.disabled === true) item.disabled = true;
    if (Array.isArray(rec.options) || rec.optionsTruncated === true) {
      const normalizedOpts = normalizeSelectOptions(rec.options, rec.optionsTruncated === true);
      if (normalizedOpts.options) item.options = normalizedOpts.options;
      if (normalizedOpts.optionsTruncated) item.optionsTruncated = true;
    }
    out.push(item as unknown as PageFormControlSnapshot);
  }
  return out;
}

export interface BoundedPageFormControls {
  readonly controls: PageFormControlSnapshot[];
  readonly truncated: boolean;
}

/**
 * Compacts and bounds form-control facts for get_page_text responses.
 * Self-contained so it can be stringified into Runtime.evaluate.
 */
export function compactPageFormControlsForText(
  rawControls: readonly PageFormControlSnapshot[],
  rawTruncated: boolean,
  maxControls: number,
  maxJsonChars: number,
): BoundedPageFormControls {
  const capText = (value: unknown, max: number): string => {
    const s = String(value == null ? "" : value);
    return s.length > max ? s.slice(0, max) : s;
  };
  const list = Array.isArray(rawControls) ? rawControls : [];
  const primary: any[] = [];
  const fallback: any[] = [];
  const repeatCounts = new Map<string, number>();
  let truncated = rawTruncated === true;
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i] as any;
    if (!raw || typeof raw !== "object") continue;
    const tag = capText(raw.tag, 24);
    if (!tag) continue;
    const type = typeof raw.type === "string" && raw.type ? capText(raw.type, 32) : "";
    const role = typeof raw.role === "string" && raw.role ? capText(raw.role, 32) : "";
    const name = typeof raw.name === "string" && raw.name ? capText(raw.name, 120) : "";
    const label = typeof raw.label === "string" && raw.label ? capText(raw.label, 120) : "";
    const isToggle =
      (tag === "input" && (type === "checkbox" || type === "radio")) ||
      role === "checkbox" ||
      role === "radio" ||
      role === "switch";
    if (isToggle && !label) {
      const rKey = `${tag}|${type}|${role}|${name}`;
      const seenCount = repeatCounts.get(rKey) ?? 0;
      if (seenCount >= 3) {
        truncated = true;
        continue;
      }
      repeatCounts.set(rKey, seenCount + 1);
      fallback.push(raw);
    } else {
      primary.push(raw);
    }
  }
  const ordered = primary.concat(fallback);
  const out: PageFormControlSnapshot[] = [];
  let used = 2;
  const maxCount = Math.max(0, Math.trunc(maxControls));
  const maxJson = Math.max(0, Math.trunc(maxJsonChars));
  for (let i = 0; i < ordered.length; i += 1) {
    const raw = ordered[i] as any;
    const tag = capText(raw.tag, 24);
    if (out.length >= maxCount) {
      truncated = true;
      break;
    }
    const item: Record<string, unknown> = { tag };
    if (typeof raw.type === "string" && raw.type) item.type = capText(raw.type, 32);
    if (typeof raw.role === "string" && raw.role) item.role = capText(raw.role, 32);
    if (typeof raw.name === "string" && raw.name) item.name = capText(raw.name, 120);
    if (typeof raw.id === "string" && raw.id) item.id = capText(raw.id, 120);
    if (typeof raw.label === "string" && raw.label && raw.label !== raw.name && raw.label !== raw.id) {
      item.label = capText(raw.label, 120);
    }
    if (typeof raw.value === "string" && raw.value.length > 0) item.value = capText(raw.value, 200);
    if (typeof raw.checked === "boolean") item.checked = raw.checked;
    if (typeof raw.selected === "boolean") item.selected = raw.selected;
    if (typeof raw.selectedText === "string" && raw.selectedText) item.selectedText = capText(raw.selectedText, 120);
    if (raw.disabled === true) item.disabled = true;
    let optionsTruncated = raw.optionsTruncated === true;
    if (Array.isArray(raw.options) && raw.options.length) {
      const options: Array<Record<string, unknown>> = [];
      for (let j = 0; j < raw.options.length; j += 1) {
        if (options.length >= 25) {
          optionsTruncated = true;
          break;
        }
        const opt = raw.options[j];
        if (!opt || typeof opt !== "object") continue;
        const text = capText(String(opt.text == null ? "" : opt.text).replace(/\s+/g, " ").trim(), 60);
        if (!text) continue;
        const optItem: Record<string, unknown> = { text };
        if (typeof opt.value === "string") optItem.value = capText(opt.value, 60);
        if (opt.selected === true) optItem.selected = true;
        if (opt.disabled === true) optItem.disabled = true;
        options.push(optItem);
      }
      if (options.length) item.options = options;
    }
    if (optionsTruncated) item.optionsTruncated = true;
    const serialized = JSON.stringify(item);
    const addition = serialized.length + (out.length > 0 ? 1 : 0);
    if (used + addition > maxJson) {
      truncated = true;
      break;
    }
    out.push(item as unknown as PageFormControlSnapshot);
    used += addition;
  }
  return { controls: out, truncated };
}
