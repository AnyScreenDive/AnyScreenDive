import {
  DEFAULT_PAGE_TEXT_CONTROL_LIMIT,
  compactPageFormControlsForText,
  computePageTextControlsBudget,
  extractPageFormControls,
  readSelectOptions,
  type PageFormControlSnapshot,
} from "./dom-forms.ts";
import { IFRAME_DOM_HELPERS_JS } from "./iframe-dom-helpers.ts";

export const DEFAULT_PAGE_TEXT_MAX_CHARS = 4_000;
export const MAX_PAGE_TEXT_CHARS = 16_000;
export const MAX_PAGE_TEXT_PAYLOAD_JSON_CHARS = MAX_PAGE_TEXT_CHARS;

export interface PageTextSlice {
  readonly text: string;
  readonly totalChars: number;
  readonly offset: number;
  readonly truncated: boolean;
  readonly nextOffset: number;
}

export interface PageTextSnapshot extends PageTextSlice {
  readonly url: string;
  readonly title: string;
  readonly controls?: readonly PageFormControlSnapshot[];
  readonly controlsTruncated?: boolean;
}

export interface PageTextError {
  readonly error: "INVALID_SELECTOR" | "SELECTOR_NOT_FOUND";
  readonly selector: string;
}

export type PageTextResult = PageTextSnapshot | PageTextError;

/** Slices a raw page text snapshot into a bounded chunk without semantic parsing. */
export function slicePageText(rawText: string, offset: number, maxChars: number): PageTextSlice {
  const text = String(rawText ?? "").replace(/\r\n?/g, "\n");
  const totalChars = text.length;
  const start = Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0;
  const limit = Number.isFinite(maxChars) ? Math.max(1, Math.trunc(maxChars)) : DEFAULT_PAGE_TEXT_MAX_CHARS;
  const slice = text.slice(start, start + limit);
  const next = start + slice.length;
  const truncated = next < totalChars;
  return { text: slice, totalChars, offset: start, truncated, nextOffset: next };
}

export function buildPageTextJs(opts: {
  selector?: string;
  offset: number;
  maxChars: number;
  includeControls?: boolean;
}): string {
  const selector = JSON.stringify(opts.selector ?? "");
  const offset = Number.isFinite(opts.offset) ? Math.max(0, Math.trunc(opts.offset)) : 0;
  const maxChars = Number.isFinite(opts.maxChars) ? Math.max(1, Math.trunc(opts.maxChars)) : DEFAULT_PAGE_TEXT_MAX_CHARS;
  const controlsBudget = computePageTextControlsBudget(maxChars);
  const includeControls = opts.includeControls !== false;
  return `(()=>{
const slicePageText=${slicePageText.toString()};
const readSelectOptions=${readSelectOptions.toString()};
const extractPageFormControls=${extractPageFormControls.toString()};
const compactPageFormControlsForText=${compactPageFormControlsForText.toString()};
${IFRAME_DOM_HELPERS_JS}
const sel=${selector};
const maxChars=${maxChars}, offset=${offset}, wantControls=${includeControls ? "true" : "false"};
let root=document.body||document.documentElement;
let startDepth=0;
const visitedDocs=new Set();
if(sel){
  const q=querySelectorAcrossFrames(sel,document);
  if(q.error)return q;
  root=q.root;
  startDepth=q.depth||0;
  if(q.visitedDocs)for(const d of q.visitedDocs)visitedDocs.add(d);
}
if(!root)return {error:"SELECTOR_NOT_FOUND",selector:sel};
const textParts=[];
const rawControls=[];
let rawControlsTruncated=false;
if(root.ownerDocument)visitedDocs.add(root.ownerDocument);
const textOf=(n)=>{const t=n&&n.innerText!==undefined?n.innerText:(n&&n.textContent)||"";return String(t);};
const pushNode=(node,depth,isRoot)=>{
  if(!node||depth>MAX_IFRAME_DEPTH)return;
  const tag=frameTagUp(node);
  if(tag!=="IFRAME"||!isRoot){
    const txt=textOf(node);
    if(txt&&txt.trim())textParts.push(txt);
    if(wantControls){
      try{
        const facts=extractPageFormControls(node);
        if(facts.controls&&facts.controls.length){
          for(let i=0;i<facts.controls.length;i+=1)rawControls.push(facts.controls[i]);
        }
        if(facts.truncated)rawControlsTruncated=true;
      }catch{}
    }
  }
  if(depth>=MAX_IFRAME_DEPTH)return;
  const frames=tag==="IFRAME"?[node]:(node.querySelectorAll?node.querySelectorAll("iframe"):[]);
  for(let i=0;i<frames.length;i+=1){
    const fr=frames[i];
    if(!fr||!isVisibleFrame(fr))continue;
    try{
      const fd=fr.contentDocument;
      if(!fd||!fd.body||visitedDocs.has(fd))continue;
      visitedDocs.add(fd);
      pushNode(fd.body,depth+1,false);
    }catch{}
  }
};
pushNode(root,startDepth,true);
const raw=textParts.join("\\n");
const formFacts={controls:rawControls,truncated:rawControlsTruncated};
let bounded={controls:[],truncated:false};
let controlsJsonLen=0;
if(wantControls&&formFacts.controls.length){
  bounded=compactPageFormControlsForText(formFacts.controls,formFacts.truncated,${DEFAULT_PAGE_TEXT_CONTROL_LIMIT},${controlsBudget});
  controlsJsonLen=bounded.controls.length?JSON.stringify(bounded.controls).length:0;
}
const sliced=slicePageText(raw,offset,Math.max(1,maxChars-controlsJsonLen));
const extra={};
if(bounded.controls.length){
  extra.controls=bounded.controls;
  if(bounded.truncated)extra.controlsTruncated=true;
}
return {...sliced,url:location.href,title:document.title||"",...extra};
})()`;
}

export interface ScrollContainerSnapshot {
  readonly scrollLeft: number;
  readonly scrollTop: number;
  readonly maxX: number;
  readonly maxY: number;
}

export function buildScrollSnapshotJs(x: number, y: number): string {
  return `(()=>{${IFRAME_DOM_HELPERS_JS}const out=[];const seen=new Set();const push=(n)=>{if(!n||seen.has(n))return;seen.add(n);out.push({scrollLeft:Number(n.scrollLeft||0),scrollTop:Number(n.scrollTop||0),maxX:Math.max(0,(n.scrollWidth||0)-(n.clientWidth||0)),maxY:Math.max(0,(n.scrollHeight||0)-(n.clientHeight||0))});};const stack=drillPointIntoFrames(${x.toFixed(1)},${y.toFixed(1)});for(let i=stack.length-1;i>=0;i-=1){const f=stack[i];let el=f.el;while(el&&el!==f.doc.documentElement){push(el);el=el.parentElement;}push(f.doc.scrollingElement||f.doc.documentElement||f.doc.body);}return out;})()`;
}

export function formatScrollFeedback(
  before: readonly ScrollContainerSnapshot[],
  after: readonly ScrollContainerSnapshot[],
  x: number,
  y: number,
  dx: number,
  dy: number,
  scaleX = 1,
  scaleY = 1,
): { readonly moved: boolean; readonly feedback: string } {
  let deltaX = 0;
  let deltaY = 0;
  let moved: ScrollContainerSnapshot | null = null;
  const pairs: Array<[ScrollContainerSnapshot, ScrollContainerSnapshot]> =
    before.length === after.length
      ? before.map((b, i) => [b, after[i]!])
      : before.length && after.length
        ? [[before[before.length - 1]!, after[after.length - 1]!]]
        : [];
  for (const [b, a] of pairs) {
    const ix = Number(a.scrollLeft || 0) - Number(b.scrollLeft || 0);
    const iy = Number(a.scrollTop || 0) - Number(b.scrollTop || 0);
    if (Math.abs(ix) >= 1 || Math.abs(iy) >= 1) {
      deltaX += ix;
      deltaY += iy;
      moved = a;
    }
  }
  if (Math.abs(deltaX) < 1 && Math.abs(deltaY) < 1) {
    const useY = Math.abs(dy) >= Math.abs(dx);
    const maxKey = useY ? "maxY" : "maxX";
    const posKey = useY ? "scrollTop" : "scrollLeft";
    const d = useY ? dy : dx;
    const labels = useY ? ["not_vertically_scrollable", "at_bottom", "at_top"] : ["not_horizontally_scrollable", "at_right", "at_left"];
    const scrollables = before.filter((item) => Number(item[maxKey] || 0) > 1);
    const hasRoom = scrollables.some((item) => (d > 0 ? Number(item[posKey] || 0) < Number(item[maxKey] || 0) - 1.5 : Number(item[posKey] || 0) > 1.5));
    const reason = !scrollables.length ? labels[0] : hasRoom ? "wheel_no_effect" : (d > 0 ? labels[1] : labels[2]);
    return { moved: false, feedback: `scroll delta=(0,0) [${reason} at (${Math.round(x * scaleX)},${Math.round(y * scaleY)})]` };
  }
  const tags: string[] = [];
  if (moved) {
    if (deltaY > 0 && moved.maxY > 1 && moved.scrollTop >= moved.maxY - 1.5) tags.push("at_bottom");
    else if (deltaY < 0 && moved.scrollTop <= 1.5) tags.push("at_top");
    if (deltaX > 0 && moved.maxX > 1 && moved.scrollLeft >= moved.maxX - 1.5) tags.push("at_right");
    else if (deltaX < 0 && moved.scrollLeft <= 1.5) tags.push("at_left");
  }
  const fmt = (n: number) => `${Math.round(n) >= 0 ? "+" : ""}${Math.round(n)}`;
  return {
    moved: true,
    feedback: `scroll delta=(${fmt(deltaX)},${fmt(deltaY)})${tags.length ? ` [${tags.join(", ")}]` : ""}`,
  };
}
