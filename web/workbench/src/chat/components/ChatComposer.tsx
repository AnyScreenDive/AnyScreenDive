import { ArrowUp, CornerDownRight, ListPlus, Paperclip, Square } from "lucide-react";
import {
  useCallback, useEffect, useMemo, useRef, useState,
  type ChangeEvent, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent,
} from "react";
import TextareaAutosizeRaw from "react-textarea-autosize";
import { chatPick, useChatLang } from "../lib/chatI18n";
import { formatCompactModelLabel } from "../lib/chatFormatters";
import {
  detectMentionTrigger, getSlashMenuItems, parseSlashCommandSubmission,
  resolveMentionInsertion, searchMentions, type MentionCandidate, type SlashMenuItem,
} from "../lib/mentionIndex";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";
import {
  FALLBACK_DEFAULT_MODEL, PI_ALL_THINKING_LEVELS, PI_CHAT_MODELS, PI_THINKING_LEVELS,
  resolveChatImageSrc, type ChatImageAttachment, type ContextWindowState, type FillSignal,
  type GoldenCaseEntry, type MentionSources, type PiThinkingLevel,
  type PlatformKind, type SwiftSkillDescriptor,
} from "../types";
import { ComposerDropdownMenu, resizeImageFile, SlashCommandPopover, ThinkingEffortIcon } from "./ComposerMenus";
import { ContextUsagePopover } from "./ContextUsagePopover";
import { MentionPicker } from "./MentionPicker";

const TextareaAutosize = ((TextareaAutosizeRaw as unknown as { default?: typeof TextareaAutosizeRaw }).default ?? TextareaAutosizeRaw) as typeof TextareaAutosizeRaw;

interface ChatComposerProps {
  placeholder: string; isCentered: boolean; isBusy: boolean; usePiHarness: boolean; piModel: string;
  availablePiModels?: string[]; piThinkingLevel: PiThinkingLevel;
  skills: SwiftSkillDescriptor[]; userHistory: string[]; fillSignal: FillSignal | null;
  insertSignal?: FillSignal | null; onConsumeFillSignal?: (nonce: number) => void;
  onConsumeInsertSignal?: (nonce: number) => void; contextWindowState?: ContextWindowState | null;
  mentionSources?: MentionSources | null; goldenCases?: GoldenCaseEntry[]; platform?: PlatformKind;
  hasPendingQuestion?: boolean;
  onStop: () => void; onSteer: (text: string) => void;
  onEnqueueFollowUp?: (text: string, images?: ChatImageAttachment[]) => void; onExportTranscript?: () => void;
}

const MAX_IMAGES = 4;
export const MAX_TEXT_FILE_BYTES = 512 * 1024;
const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const isSupportedImg = (f: File) => ALLOWED_MIMES.has(f.type) || (!f.type && /\.(png|jpe?g|webp)$/i.test(f.name));

export function reserveAttachmentSlots(cur: number, pending: number, incoming: number, max = MAX_IMAGES) {
  const remaining = Math.max(0, max - (Math.max(0, cur) + Math.max(0, pending)));
  const safe = Math.max(0, incoming);
  const accepted = Math.min(safe, remaining);
  return { remaining, accepted, dropped: Math.max(0, safe - accepted) };
}

export const isTextFileWithinSizeLimit = (size: number, max = MAX_TEXT_FILE_BYTES): boolean =>
  Number.isFinite(size) && size >= 0 && size <= max;

export function composeInsertedComposerText(current: string, inserted: string): { nextText: string; nextCaret: number } {
  const existing = typeof current === "string" ? current : "";
  const raw = typeof inserted === "string" ? inserted : "";
  const trim = raw.trim();
  if (!trim) return { nextText: existing, nextCaret: existing.length };
  const sm = /^(\/skill:[^\s]+)/i.exec(trim);
  if (sm) {
    const rest = trim.slice(sm[1].length).trim();
    const pfx = rest ? `${sm[1]} ${rest} ` : `${sm[1]} `;
    const ex = existing.trimStart();
    if (!ex || /^\/[^\s]*$/.test(ex)) return { nextText: pfx, nextCaret: pfx.length };
    const prev = /^(\/skill:[^\s]+)(?:\s+([\s\S]*))?$/i.exec(ex);
    const tail = prev ? (prev[2] ?? "") : ex;
    const nextText = tail ? `${pfx}${tail}` : pfx;
    return { nextText, nextCaret: tail ? nextText.length : pfx.length };
  }
  if (!existing.trim()) return { nextText: raw, nextCaret: raw.length };
  const sep = raw.includes("\n") || existing.includes("\n") ? (existing.endsWith("\n") ? "" : "\n") : /\s$/.test(existing) ? "" : " ";
  const nextText = `${existing}${sep}${raw}`;
  return { nextText, nextCaret: nextText.length };
}

export function ChatComposer(props: ChatComposerProps) {
  const { pick } = useChatLang();
  const transport = useHostTransport();
  const [draftText, setDraftText] = useState("");
  const [caretPos, setCaretPos] = useState(0);
  const [attachments, setAttachments] = useState<ChatImageAttachment[]>([]);
  const attachmentCountRef = useRef(0);
  const pendingAttachmentSlotsRef = useRef(0);
  attachmentCountRef.current = attachments.length;

  const cardRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastFillNonceRef = useRef(-1);
  const lastInsertNonceRef = useRef(-1);
  const isComposingRef = useRef(false);
  const lastCompEndRef = useRef(0);
  const historyIdxRef = useRef(-1);
  const savedDraftRef = useRef("");
  const lagSamplesRef = useRef<number[]>([]);
  const lastLagAtRef = useRef(0);

  const [isDragOver, setIsDragOver] = useState(false);
  const [openMenu, setOpenMenu] = useState<"model" | "thinking" | "context" | null>(null);
  const [manualSkillOpen, setManualSkillOpen] = useState(false);
  const [skillDismissed, setSkillDismissed] = useState(false);
  const [activeSkillIdx, setActiveSkillIdx] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [activeMentionIdx, setActiveMentionIdx] = useState(0);

  const closePopovers = useCallback(() => {
    setManualSkillOpen(false);
    setSkillDismissed(true);
    setMentionDismissed(true);
  }, []);

  const recordLag = useCallback((isComposing: boolean) => {
    const t0 = performance.now();
    requestAnimationFrame(() => {
      const lag = Math.round(performance.now() - t0);
      if (lag < 50) return;
      lagSamplesRef.current.push(lag);
      if (lagSamplesRef.current.length > 60) lagSamplesRef.current.shift();
      if (Date.now() - lastLagAtRef.current < 30_000) return;
      lastLagAtRef.current = Date.now();
      const s = lagSamplesRef.current.splice(0).sort((a, b) => a - b);
      transport.dispatch({
        type: "perfSample", kind: "input_paint_lag", maxLagMs: s[s.length - 1],
        p95LagMs: s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)] ?? s[s.length - 1],
        lagCount: s.length,
        messageCount: document.querySelectorAll(".msg-user-wrap, .msg-assistant-wrap, .assistant-turn").length,
        runCardCount: document.querySelectorAll(".run-card").length, isComposing, screenScale: window.devicePixelRatio || 1,
      });
    });
  }, [transport]);

  const modelOptions = useMemo(() => {
    const base = props.availablePiModels?.length ? props.availablePiModels.map((id) => ({ id, label: id })) : [...PI_CHAT_MODELS];
    return base.some((m) => m.id === props.piModel) ? base : [{ id: props.piModel, label: props.piModel }, ...base];
  }, [props.piModel, props.availablePiModels]);

  const thinkingOptions = useMemo(() => {
    if (PI_THINKING_LEVELS.some((l) => l.id === props.piThinkingLevel)) return [...PI_THINKING_LEVELS];
    const m = PI_ALL_THINKING_LEVELS.find((l) => l.id === props.piThinkingLevel);
    return m ? [m, ...PI_THINKING_LEVELS] : [...PI_THINKING_LEVELS];
  }, [props.piThinkingLevel]);

  const writeVal = useCallback((v: string, s?: number, e?: number) => {
    if (inputRef.current && inputRef.current.value !== v) inputRef.current.value = v;
    setDraftText((p) => (p === v ? p : v));
    setCaretPos(s !== undefined ? s : v.length);
    if (s === undefined) return;
    const focusSel = () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(Math.min(s, el.value.length), Math.min(e ?? s, el.value.length));
      if ((e ?? s) >= el.value.length) el.scrollTop = el.scrollHeight;
    };
    focusSel();
    requestAnimationFrame(focusSel);
  }, []);

  const applyFill = useCallback((t: string) => {
    const i = t.indexOf("***");
    writeVal(t, i >= 0 ? i : t.length, i >= 0 ? i + 3 : t.length);
  }, [writeVal]);

  const trimmed = draftText.trim();
  const lineCount = draftText ? draftText.split("\n").length : 0;
  const canSend = !props.isBusy && (trimmed.length > 0 || attachments.length > 0);
  const canQueue = props.isBusy && props.usePiHarness && (trimmed.length > 0 || attachments.length > 0);
  const canSteer = props.isBusy && props.usePiHarness && trimmed.length > 0 && attachments.length === 0;

  const slashMenu = useMemo(
    () => (skillDismissed ? null : getSlashMenuItems(draftText, props.skills, {
      currentModel: props.piModel, currentThinkingLevel: props.piThinkingLevel, availableModels: modelOptions, manualOpen: manualSkillOpen,
    })),
    [skillDismissed, draftText, props.skills, props.piModel, props.piThinkingLevel, modelOptions, manualSkillOpen],
  );
  const slashItems = slashMenu?.items ?? [];
  const safeSkillIdx = slashItems.length ? Math.min(activeSkillIdx, slashItems.length - 1) : 0;
  const activeMention = useMemo(() => (slashMenu || mentionDismissed ? null : detectMentionTrigger(draftText, caretPos)), [slashMenu, mentionDismissed, draftText, caretPos]);
  const mentions = useMemo(
    () => (activeMention ? searchMentions(props.mentionSources, activeMention.query, 24, props.goldenCases, props.platform) : []),
    [activeMention, props.mentionSources, props.goldenCases, props.platform],
  );
  const safeMentionIdx = mentions.length ? Math.min(activeMentionIdx, mentions.length - 1) : 0;

  useEffect(() => {
    setSkillDismissed(false);
    setActiveSkillIdx(0);
    if (draftText.length > 0 && !draftText.startsWith("/")) setManualSkillOpen(false);
  }, [draftText]);
  useEffect(() => { setMentionDismissed(false); setActiveMentionIdx(0); }, [draftText, caretPos]);
  useEffect(() => {
    if (!slashMenu && !activeMention) return;
    setOpenMenu(null);
    const onOut = (ev: MouseEvent) => { if (cardRef.current && !cardRef.current.contains(ev.target as Node)) closePopovers(); };
    document.addEventListener("mousedown", onOut);
    return () => document.removeEventListener("mousedown", onOut);
  }, [slashMenu, activeMention, closePopovers]);

  const execSlash = useCallback((raw: string): boolean => {
    const parsed = parseSlashCommandSubmission(raw, modelOptions);
    if (!parsed) return false;
    if (parsed.kind === "export") {
      if (props.onExportTranscript) props.onExportTranscript();
      else transport.shell.exportTranscript();
      writeVal("");
      setManualSkillOpen(false);
      setSkillDismissed(true);
      return true;
    }
    if (parsed.kind === "list_models") {
      writeVal("/model ", 7, 7);
      setSkillDismissed(false);
      setActiveSkillIdx(0);
      transport.shell.notify("info", chatPick(`Models: ${parsed.availableModels.map((m) => m.id).join(" · ")}`, `可选模型：${parsed.availableModels.map((m) => m.id).join(" · ")}`));
      return true;
    }
    if (parsed.kind === "error") {
      transport.shell.notify("error", parsed.message);
      return true;
    }
    const action = parsed.action;
    transport.dispatch(action);
    if (parsed.toastMessage) transport.shell.notify("info", parsed.toastMessage);
    writeVal("");
    setManualSkillOpen(false);
    setSkillDismissed(true);
    return true;
  }, [props.onExportTranscript, transport, writeVal, modelOptions]);

  const selectSlash = useCallback((it: SlashMenuItem) => {
    if (it.kind === "builtin") {
      if (it.command.takesArgument) {
        const s = `${it.command.command} `;
        writeVal(s, s.length, s.length);
        setSkillDismissed(false);
        setActiveSkillIdx(0);
      } else execSlash(it.command.command);
      return;
    }
    if (it.kind === "model_option" || it.kind === "think_option") {
      transport.dispatch(it.kind === "model_option" ? { type: "setModel", model: it.modelId } : { type: "setThinkingLevel", level: it.level });
      writeVal("");
      setManualSkillOpen(false);
      setSkillDismissed(true);
      return;
    }
    const tok = `/skill:${it.skill.name} `;
    const cur = inputRef.current?.value ?? draftText;
    writeVal(cur.startsWith("/") ? tok : cur ? `${tok}${cur}` : tok, tok.length, tok.length);
    setManualSkillOpen(false);
    setSkillDismissed(true);
    setActiveSkillIdx(0);
  }, [draftText, execSlash, transport, writeVal]);

  const selectMention = useCallback((c: MentionCandidate) => {
    const cur = inputRef.current?.value ?? draftText;
    const tr = detectMentionTrigger(cur, inputRef.current?.selectionStart ?? caretPos) ?? activeMention;
    if (!tr) return;
    const { nextText, nextCaret } = resolveMentionInsertion(cur, tr, c);
    writeVal(nextText, nextCaret, nextCaret);
    setMentionDismissed(true);
    setActiveMentionIdx(0);
  }, [activeMention, caretPos, draftText, writeVal]);

  const appendImages = useCallback(async (files: File[]) => {
    const imgs = files.filter(isSupportedImg);
    if (!imgs.length) return;
    const { remaining, accepted, dropped } = reserveAttachmentSlots(
      attachmentCountRef.current, pendingAttachmentSlotsRef.current, imgs.length, MAX_IMAGES,
    );
    if (!remaining) return transport.shell.notify("info", chatPick(`Up to ${MAX_IMAGES} images per message`, `每条消息最多附加 ${MAX_IMAGES} 张图片`));
    if (dropped > 0) transport.shell.notify("info", chatPick(`Limit exceeded; kept first ${remaining} image(s) (max ${MAX_IMAGES})`, `已超出上限，仅保留前 ${remaining} 张图片（最多 ${MAX_IMAGES} 张）`));
    const batch = imgs.slice(0, accepted);
    pendingAttachmentSlotsRef.current += batch.length;
    const next: ChatImageAttachment[] = [];
    try {
      for (const f of batch) {
        try { next.push(await resizeImageFile(f)); }
        catch (err) { transport.shell.notify("error", err instanceof Error ? err.message : chatPick("Failed to process image", "图片处理失败")); }
      }
    } finally {
      pendingAttachmentSlotsRef.current = Math.max(0, pendingAttachmentSlotsRef.current - batch.length);
    }
    if (next.length) {
      setAttachments((p) => {
        const merged = [...p, ...next].slice(0, MAX_IMAGES);
        attachmentCountRef.current = merged.length;
        return merged;
      });
    }
  }, [transport]);

  const submitPrompt = useCallback((mode: "send" | "queue" | "steer") => {
    const cur = (inputRef.current?.value ?? draftText).trim();
    if ((mode === "send" && props.isBusy) || (mode === "queue" && (!props.isBusy || !props.usePiHarness)) || (!cur && (mode === "steer" || !attachments.length))) {
      return;
    }
    if (mode === "steer" && attachments.length) return transport.shell.notify("info", chatPick("Steer supports text only; use Queue for messages with images", "立即插话仅支持纯文本，含附图请点击「加入排队」"));
    if (!attachments.length && execSlash(cur)) return;
    historyIdxRef.current = -1;
    const text = cur || chatPick("Please analyze the attached image(s)", "请结合附图分析");
    const imgs = attachments.length ? attachments : undefined;
    if (mode === "send") transport.dispatch(imgs ? { type: "send", text, images: imgs } : { type: "send", text });
    else if (mode === "queue") {
      if (props.onEnqueueFollowUp) props.onEnqueueFollowUp(text, imgs);
      else transport.dispatch(imgs ? { type: "enqueueFollowUp", text, images: imgs } : { type: "enqueueFollowUp", text });
    } else props.onSteer(text);
    if (imgs) {
      attachmentCountRef.current = 0;
      setAttachments([]);
    }
    writeVal("");
    if (mode !== "send") requestAnimationFrame(() => inputRef.current?.focus());
  }, [attachments, draftText, execSlash, props, transport, writeVal]);

  const processFiles = useCallback((files: File[]) => {
    if (!files.length) return;
    const imgs = files.filter(isSupportedImg);
    if (imgs.length) void appendImages(imgs);
    const textFile = files.find((f) => /\.(txt|md)$/i.test(f.name));
    if (!textFile) {
      if (!imgs.length) {
        transport.shell.notify("info", chatPick("Supported files: .png, .jpg, .webp, .txt, .md", "支持的文件类型：.png, .jpg, .webp, .txt, .md"));
      }
      return;
    }
    if (!isTextFileWithinSizeLimit(textFile.size)) {
      return transport.shell.notify("error", chatPick(`File too large (${textFile.name} exceeds ${Math.round(MAX_TEXT_FILE_BYTES / 1024)} KB)`, `用例文件过大（${textFile.name} 超过 ${Math.round(MAX_TEXT_FILE_BYTES / 1024)} KB 上限），请精简后再导入`));
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string" && reader.result.trim()) {
        applyFill(reader.result);
        transport.shell.notify("info", chatPick(`Imported file: ${textFile.name}`, `已导入用例文件：${textFile.name}`));
      }
    };
    reader.readAsText(textFile, "utf-8");
  }, [appendImages, applyFill, transport]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const inIme = isComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229 || Date.now() - lastCompEndRef.current < 80;
    recordLag(inIme);
    if (inIme) return;
    const noMod = !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;
    if (activeMention || slashMenu) {
      const isM = Boolean(activeMention);
      const len = isM ? mentions.length : slashItems.length;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (isM) setMentionDismissed(true);
        else { setManualSkillOpen(false); setSkillDismissed(true); }
        return;
      }
      if (len > 0 && noMod && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        e.stopPropagation();
        const d = e.key === "ArrowDown" ? 1 : -1;
        (isM ? setActiveMentionIdx : setActiveSkillIdx)((p) => (p + d + len) % len);
        return;
      }
      if (len > 0 && noMod && (e.key === "Enter" || e.key === "Tab")) {
        e.preventDefault();
        e.stopPropagation();
        if (isM && mentions[safeMentionIdx]) selectMention(mentions[safeMentionIdx]);
        else if (!isM && slashItems[safeSkillIdx]) selectSlash(slashItems[safeSkillIdx]);
        return;
      }
    }
    if (e.key === "Escape") {
      if (openMenu) { e.preventDefault(); e.stopPropagation(); setOpenMenu(null); } else e.currentTarget.blur();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "." && props.isBusy) { e.preventDefault(); props.onStop(); return; }
    const el = e.currentTarget;
    if (props.userHistory.length > 0 && noMod && el.selectionStart === el.selectionEnd) {
      if (e.key === "ArrowUp" && !el.value.slice(0, el.selectionStart).includes("\n") && (historyIdxRef.current !== -1 || !el.value.length)) {
        e.preventDefault();
        if (historyIdxRef.current === -1) savedDraftRef.current = el.value;
        historyIdxRef.current = Math.min(historyIdxRef.current + 1, props.userHistory.length - 1);
        const r = props.userHistory[props.userHistory.length - 1 - historyIdxRef.current] ?? "";
        return writeVal(r, r.length, r.length);
      }
      if (e.key === "ArrowDown" && historyIdxRef.current >= 0 && !el.value.slice(el.selectionEnd).includes("\n")) {
        e.preventDefault();
        historyIdxRef.current -= 1;
        const r = historyIdxRef.current >= 0 ? (props.userHistory[props.userHistory.length - 1 - historyIdxRef.current] ?? "") : savedDraftRef.current;
        return writeVal(r, r.length, r.length);
      }
    }
    if (e.key !== "Enter") return;
    if (e.shiftKey || e.altKey) {
      if (e.altKey) {
        e.preventDefault();
        writeVal(`${el.value.slice(0, el.selectionStart)}\n${el.value.slice(el.selectionEnd)}`, el.selectionStart + 1, el.selectionStart + 1);
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (openMenu === "model" || openMenu === "thinking") return;
    const cur = el.value.trim();
    const hasContent = cur.length > 0 || attachments.length > 0;
    if (e.metaKey || e.ctrlKey) {
      if (props.isBusy && props.usePiHarness) submitPrompt(cur && !attachments.length ? "steer" : "queue");
      else if (!props.isBusy && hasContent) submitPrompt("send");
    } else if (props.isBusy) {
      if (props.usePiHarness && hasContent) submitPrompt("queue");
    } else if (hasContent) submitPrompt("send");
  };

  useEffect(() => {
    if (!props.fillSignal || props.fillSignal.nonce === lastFillNonceRef.current) return;
    lastFillNonceRef.current = props.fillSignal.nonce;
    historyIdxRef.current = -1;
    applyFill(props.fillSignal.text);
    props.onConsumeFillSignal?.(props.fillSignal.nonce);
  }, [props.fillSignal, props.onConsumeFillSignal, applyFill]);

  useEffect(() => {
    if (!props.insertSignal || props.insertSignal.nonce === lastInsertNonceRef.current) return;
    lastInsertNonceRef.current = props.insertSignal.nonce;
    historyIdxRef.current = -1;
    const { nextText, nextCaret } = composeInsertedComposerText(inputRef.current?.value ?? "", props.insertSignal.text);
    setOpenMenu(null);
    closePopovers();
    writeVal(nextText, nextCaret, nextCaret);
    props.onConsumeInsertSignal?.(props.insertSignal.nonce);
  }, [props.insertSignal, props.onConsumeInsertSignal, closePopovers, writeVal]);

  useEffect(() => {
    if (!props.isBusy) return;
    const onKey = (ev: globalThis.KeyboardEvent) => { if ((ev.metaKey || ev.ctrlKey) && ev.key === ".") { ev.preventDefault(); props.onStop(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.isBusy, props.onStop]);

  const autoFocusOnMountRef = useRef(props.isCentered && !props.isBusy && !props.hasPendingQuestion);
  useEffect(() => {
    if (!autoFocusOnMountRef.current) return;
    const t = setTimeout(() => { if (!document.activeElement || document.activeElement === document.body) inputRef.current?.focus(); }, 60);
    return () => clearTimeout(t);
  }, []);

  const toggleMenu = useCallback((m: "model" | "thinking" | "context") => {
    closePopovers();
    setOpenMenu((p) => (p === m ? null : m));
  }, [closePopovers]);

  const syncCaret = (el: HTMLTextAreaElement) => setCaretPos(el.selectionStart ?? el.value.length);
  const selectedModelId = props.piModel || FALLBACK_DEFAULT_MODEL;
  const selectedModelTriggerLabel = formatCompactModelLabel(selectedModelId);

  return (
    <div className="composer-halo">
    <div
      ref={cardRef}
      className={cx("composer-card", props.isCentered ? "is-centered" : "is-docked", props.isCentered && !trimmed && attachments.length === 0 && !props.isBusy && "is-blank", isDragOver && "is-dragover", props.hasPendingQuestion && "opacity-60 focus-within:opacity-100")}
      onClick={(e) => { if (!["BUTTON", "SELECT", "OPTION", "A"].includes((e.target as HTMLElement).tagName)) inputRef.current?.focus(); }}
      onDragOver={(e: DragEvent<HTMLDivElement>) => { e.preventDefault(); if (!isDragOver) setIsDragOver(true); }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setIsDragOver(false); }}
      onDrop={(e: DragEvent<HTMLDivElement>) => { e.preventDefault(); setIsDragOver(false); processFiles(Array.from(e.dataTransfer.files ?? [])); }}
    >
      {activeMention && <MentionPicker query={activeMention.query} items={mentions} activeIndex={safeMentionIdx} onHover={setActiveMentionIdx} onSelect={selectMention} />}
      {slashMenu && <SlashCommandPopover heading={slashMenu.heading} items={slashItems} activeIndex={safeSkillIdx} onHover={setActiveSkillIdx} onSelect={selectSlash} />}
      <form className="flex flex-col gap-2.5" onSubmit={(e: FormEvent) => { e.preventDefault(); submitPrompt(props.isBusy ? "queue" : "send"); }}>
        <input
          ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,.txt,.md" multiple hidden
          onChange={(e: ChangeEvent<HTMLInputElement>) => {
            const f = Array.from(e.target.files ?? []);
            e.target.value = "";
            processFiles(f);
          }}
        />
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 px-0.5 pt-0.5" aria-label={pick("Attached images", "已附加图片")}>
            {attachments.map((img) => {
              const src = resolveChatImageSrc(img);
              if (!src) return null;
              return (
                <div key={img.assetId || img.id} className="composer-attachment-chip relative w-14 h-14 rounded-[10px] border border-chat-border-strong bg-chat-card shrink-0" title={img.name}>
                  <img className="w-full h-full object-cover rounded-[9px] block" src={src} alt={img.name} draggable={false} />
                  <button
                    type="button" className="composer-attachment-remove" aria-label={pick(`Remove image ${img.name}`, `移除图片 ${img.name}`)} title={pick("Remove image", "移除图片")}
                    onClick={(e) => {
                      e.stopPropagation();
                      setAttachments((p) => { const n = p.filter((x) => x.id !== img.id); attachmentCountRef.current = n.length; return n; });
                    }}
                  >×</button>
                </div>
              );
            })}
          </div>
        )}
        <TextareaAutosize
          ref={inputRef} placeholder={props.hasPendingQuestion ? pick("Answer the question above or add details…", "请先完成上方待确认问题，或直接补充说明…") : props.placeholder} minRows={props.isCentered ? 2 : 1} maxRows={props.isCentered ? 9 : 7}
          className="composer-input w-full border-0 outline-0 resize-none overflow-y-auto bg-transparent text-chat-text text-[14px] leading-[1.55] px-0.5 m-0"
          spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="off"
          onCompositionStart={() => { isComposingRef.current = true; }}
          onCompositionEnd={(e) => {
            isComposingRef.current = false;
            lastCompEndRef.current = Date.now();
            setDraftText(e.currentTarget.value);
            syncCaret(e.currentTarget);
            recordLag(true);
          }}
          onChange={(e) => {
            if (isComposingRef.current || (e.nativeEvent as InputEvent).isComposing) return;
            setDraftText(e.currentTarget.value);
            syncCaret(e.currentTarget);
          }}
          onClick={(e) => syncCaret(e.currentTarget)}
          onKeyUp={(e) => syncCaret(e.currentTarget)}
          onPaste={(e: ClipboardEvent<HTMLTextAreaElement>) => {
            const imgs = Array.from(e.clipboardData?.items ?? [])
              .filter((it) => it.kind === "file" && ALLOWED_MIMES.has(it.type))
              .map((it) => it.getAsFile())
              .filter((f): f is File => Boolean(f));
            if (imgs.length) { e.preventDefault(); void appendImages(imgs); }
          }}
          onKeyDown={onKeyDown}
        />
        <div className="composer-toolbar flex items-center justify-between gap-x-1.5 gap-y-1.5 flex-wrap min-w-0">
          <div className="toolbar-left flex items-center gap-1 flex-nowrap min-w-0">
            <button type="button" className="composer-icon-btn w-7 shrink-0 p-0" title={pick("Attach images or text files (.png/.jpg/.webp/.txt/.md)", "添加图片或用例文件 (.png/.jpg/.webp/.txt/.md)")} aria-label={pick("Attach file", "添加附件")} onMouseDown={(e) => e.preventDefault()} onClick={() => fileInputRef.current?.click()}>
              <Paperclip size={15} strokeWidth={1.6} aria-hidden="true" />
            </button>
            {props.usePiHarness && (
              <>
                <ComposerDropdownMenu
                  ariaLabel={pick("Select model", "选择对话模型")} triggerClassName="model-chip min-w-0 max-w-[150px] truncate" triggerTitle={selectedModelId}
                  value={selectedModelId} triggerLabel={selectedModelTriggerLabel}
                  options={modelOptions}
                  isOpen={openMenu === "model"} onToggle={() => toggleMenu("model")} onClose={() => setOpenMenu(null)}
                  onSelect={(model) => transport.dispatch({ type: "setPiModel", model })}
                />
                <ComposerDropdownMenu
                  ariaLabel={pick("Select reasoning effort", "选择思考强度")} triggerClassName="thinking-select shrink-0" leadingIcon={<ThinkingEffortIcon level={props.piThinkingLevel} />}
                  value={props.piThinkingLevel} options={thinkingOptions} isOpen={openMenu === "thinking"}
                  onToggle={() => toggleMenu("thinking")} onClose={() => setOpenMenu(null)}
                  onSelect={(level) => transport.dispatch({ type: "setPiThinkingLevel", level: level as PiThinkingLevel })}
                />
              </>
            )}
            <button
              type="button" className={cx("skill-trigger-btn shrink-0", slashMenu && "is-open")} title={pick("Commands & skills (/)", "命令与技能 (/)")} aria-label={pick("Commands & skills", "命令与技能")} aria-expanded={Boolean(slashMenu)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setOpenMenu(null);
                setMentionDismissed(true);
                if (slashMenu) { setManualSkillOpen(false); setSkillDismissed(true); }
                else { setSkillDismissed(false); setManualSkillOpen(true); setActiveSkillIdx(0); inputRef.current?.focus(); }
              }}
            >
              <span className="font-chat-mono text-[12px] opacity-75" aria-hidden="true">/</span><span className="skill-trigger-label">{pick("Commands", "命令")}</span>
            </button>
          </div>
          <div className="toolbar-right flex items-center gap-1.5 flex-nowrap max-[480px]:flex-wrap max-[480px]:justify-end max-[480px]:gap-1 max-[480px]:max-w-full shrink-0 ml-auto">
            {(lineCount >= 3 || draftText.length > 120) && (
              <>
                <span className="composer-draft-lines max-[480px]:hidden text-[11.5px] text-chat-tertiary whitespace-nowrap tabular">{pick(`${lineCount} ${lineCount === 1 ? "line" : "lines"}`, `${lineCount} 行`)}</span>
                <button type="button" className="ghost-clear whitespace-nowrap shrink-0" onClick={() => { historyIdxRef.current = -1; writeVal(""); inputRef.current?.focus(); }}>{pick("Clear", "清空")}</button>
              </>
            )}
            {props.usePiHarness && (
              <ContextUsagePopover contextState={props.contextWindowState} isOpen={openMenu === "context"} isBusy={props.isBusy} onToggle={() => toggleMenu("context")} onClose={() => setOpenMenu(null)} />
            )}
            {props.isBusy ? (
              <>
                {trimmed.length > 0 && props.usePiHarness && (
                  <button
                    type="button" className="steer-btn" disabled={!canSteer} onMouseDown={(e) => e.preventDefault()} onClick={() => submitPrompt("steer")}
                    title={attachments.length > 0 ? pick("Steer supports text only; use Queue for images", "立即插话仅支持纯文本，含附图请使用加入排队") : pick("Steer after current tool batch (⌘↵)", "立即插话，将在当前工具批次后生效 (⌘↵)")}
                  >
                    <CornerDownRight size={11} strokeWidth={2} aria-hidden="true" /><span>{pick("Steer", "立即插话")}</span>
                  </button>
                )}
                {canQueue && (
                  <button type="button" className="queue-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => submitPrompt("queue")} title={pick("Queue for after this turn (Enter)", "加入排队，将在当前轮完成后自动发送 (Enter)")}>
                    <ListPlus size={12} strokeWidth={1.9} aria-hidden="true" /><span>{pick("Queue", "加入排队")}</span>
                  </button>
                )}
                <button type="button" className="stop-btn" onClick={props.onStop} title={pick("Stop (⌘.)", "停止执行 (⌘.)")} aria-label={pick("Stop execution", "停止执行")}>
                  <Square size={10} fill="currentColor" aria-hidden="true" />
                </button>
              </>
            ) : (
              <button type="button" className={cx("send-btn", canSend && "is-ready")} disabled={!canSend} onClick={() => submitPrompt("send")} title={pick("Send (Enter) · New line (Shift+Enter)", "发送 (Enter) · 换行 (Shift+Enter)")} aria-label={pick("Send message", "发送消息")}>
                <ArrowUp size={15} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
    </div>
  );
}
