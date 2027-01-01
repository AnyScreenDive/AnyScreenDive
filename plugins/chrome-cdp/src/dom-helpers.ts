export interface LocatedElement {
  readonly text: string;
  readonly tag: string;
  readonly cx: number;
  readonly cy: number;
  readonly w: number;
  readonly h: number;
  readonly disabled: boolean;
  readonly checked?: boolean;
  readonly selected?: boolean;
  readonly value?: string;
}

export interface PageStateSnapshot {
  readonly href: string;
  readonly ready: string;
  readonly len: number;
  readonly links: number;
  readonly title: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly hasFocus?: boolean;
  readonly pendingImages?: number;
}

/** Shared DOM helper library injected into Runtime.evaluate for element location. */
export const DOM_LIB_JS = `
const clean=(s)=>String(s||'').replace(/\\s+/g,' ').trim(), tagUp=(n)=>(n&&n.tagName?n.tagName.toUpperCase():'');
const roleOf=(n)=>clean((n&&n.getAttribute&&n.getAttribute('role'))||'').toLowerCase();
const tagRole=(n)=>{const t=tagUp(n).toLowerCase(),r=roleOf(n);return r?\`\${t}[\${r}]\` : t;};
const labelOf=(n,w=false)=>{
  if(!n||n.nodeType!==1)return '';
  const t=clean(n.innerText||n.textContent||''); if(t)return t;
  const ty=String((n.getAttribute&&n.getAttribute('type'))||'').toLowerCase();
  const isSecret=tagUp(n)==='INPUT'&&(ty==='password'||ty==='hidden');
  const v=!isSecret&&typeof n.value==='string'&&(!w||!['on','off'].includes(n.value.toLowerCase()))?n.value:'';
  const d=clean(n.getAttribute('aria-label')||n.getAttribute('title')||n.getAttribute('placeholder')||v);
  if(d||!w||tagUp(n)!=='INPUT')return d;
  const l=(n.labels&&n.labels[0])||(n.closest&&n.closest('label'));
  return l&&l!==n?clean(l.innerText||l.textContent||''):'';
};
const isDis=(n)=>Boolean(n&&n.nodeType===1&&(n.disabled===true||n.getAttribute('aria-disabled')==='true'));
const isVis=(n,c,w)=>{if(!n||n.nodeType!==1)return false;const s=c||(w||window).getComputedStyle(n);return s.visibility!=='hidden'&&s.display!=='none'&&parseFloat(s.opacity||'1')>0.05;};
const inV=(r)=>r&&r.right>=0&&r.bottom>=0&&r.left<=innerWidth&&r.top<=innerHeight;
const hasTip=(n)=>Boolean(n.hasAttribute('aria-describedby')||n.hasAttribute('aria-haspopup')||clean(n.getAttribute('title')||''));
const svgPrimitives = new Set(['PATH','G','CIRCLE','ELLIPSE','RECT','LINE','POLYLINE','POLYGON','USE','DEFS','SYMBOL','TSPAN']);
const interactiveRoles = new Set(['button','checkbox','radio','switch','combobox','tab','menuitem','link','textbox','option','listitem','img']);
const ctlOf=(n)=>{
  if(!n||n.nodeType!==1)return null;
  const t=tagUp(n).toLowerCase(),r=roleOf(n);
  if(t==='input'||t==='textarea'||t==='select')return n;
  if(['checkbox','radio','switch','combobox','textbox'].includes(r))return n;
  if(t==='label'){
    try{if(n.control)return n.control;}catch{}
    const f=n.getAttribute&&n.getAttribute('for');
    if(f){const doc=n.ownerDocument||document;const ref=doc&&doc.getElementById?doc.getElementById(f):null;if(ref)return ref;}
    return n.querySelector?n.querySelector('input,textarea,select,[role="checkbox"],[role="radio"],[role="switch"]'):null;
  }
  return null;
};
const stateOf=(n)=>{
  const out={};
  const selfTag=tagUp(n).toLowerCase();
  if(selfTag==='input'&&['checkbox','radio'].includes(String(n.getAttribute('type')||'').toLowerCase())){out.checked=n.checked===true;}
  else{const a=n.getAttribute&&n.getAttribute('aria-checked');if(a==='true')out.checked=true;else if(a==='false')out.checked=false;}
  if(selfTag==='option'){out.selected=n.selected===true;}
  else if(n.hasAttribute&&n.hasAttribute('aria-selected')){out.selected=n.getAttribute('aria-selected')==='true';}
  const ctl=ctlOf(n);
  if(ctl){
    const ct=tagUp(ctl).toLowerCase(),cr=roleOf(ctl),cType=String(ctl.getAttribute&&ctl.getAttribute('type')||'').toLowerCase();
    if(out.checked===undefined){
      if(ct==='input'&&(cType==='checkbox'||cType==='radio'))out.checked=ctl.checked===true;
      else if(['checkbox','radio','switch'].includes(cr)){const a=ctl.getAttribute&&ctl.getAttribute('aria-checked');if(a==='true')out.checked=true;else if(a==='false')out.checked=false;}
    }
    if(out.selected===undefined){
      if(ct==='option')out.selected=ctl.selected===true;
      else if(ctl.hasAttribute&&ctl.hasAttribute('aria-selected'))out.selected=ctl.getAttribute('aria-selected')==='true';
    }
    if(ct==='input'&&(cType==='password'||cType==='hidden')){/* omit sensitive/hidden values */}
    else if(ct==='input'||ct==='textarea'||ct==='select'||ct==='option'){
      if(!(ct==='input'&&(cType==='checkbox'||cType==='radio')&&!(ctl.hasAttribute&&ctl.hasAttribute('value')))){
        const v=typeof ctl.value==='string'?ctl.value:String(ctl.value==null?'':ctl.value);
        out.value=v.length>200?v.slice(0,200):v;
      }
    }else if(ctl.getAttribute&&ctl.getAttribute('aria-valuetext')){const v=clean(ctl.getAttribute('aria-valuetext'));if(v)out.value=v.length>200?v.slice(0,200):v;}
  }
  return out;
};
const isCompactIcon=(n,r,c,w)=>{
  if(!n||n.nodeType!==1||!r||r.width<6||r.height<6||r.width>48||r.height>48)return false;
  if(['SVG','I','IMG'].includes(tagUp(n))||roleOf(n)==='img'||hasTip(n))return true;
  const s=c||(w||window).getComputedStyle(n);
  return s.cursor==='help'||(s.cursor==='pointer'&&Boolean(clean(n.getAttribute('aria-label')||'')||n.querySelector('svg')));
};
const isInteractive=(n,w)=>{
  if(!n||n.nodeType!==1)return false;
  const t=tagUp(n),r=roleOf(n),rect=n.getBoundingClientRect();
  if(['INPUT','BUTTON','A','SELECT','TEXTAREA','LABEL'].includes(t)||interactiveRoles.has(r)||isCompactIcon(n,rect,null,w))return true;
  const cur=(w||window).getComputedStyle(n).cursor; return rect.width<=80&&rect.height<=80&&(cur==='pointer'||cur==='help');
};
const dedup=(m,cx,cy,cell,it,bet)=>{const k=\`\${Math.round(cx/cell)},\${Math.round(cy/cell)}\`,p=m.get(k);if(!p||bet(it,p))m.set(k,it);};
`;

export function buildLocateElementsJs(opts: {
  query: string;
  hasXY: boolean;
  cssX: number;
  cssY: number;
  cssRadius: number;
  scaleX: number;
  scaleY: number;
  limit: number;
}): string {
  const cap = Math.max(1, Math.min(32, Math.trunc(opts.limit)));
  return `(()=>{
const query = ${JSON.stringify(opts.query.trim())}.toLowerCase(), hasXY = ${opts.hasXY ? "true" : "false"};
const qx = ${opts.cssX.toFixed(2)}, qy = ${opts.cssY.toFixed(2)}, rad = ${Math.max(16, opts.cssRadius).toFixed(2)};
const scaleX = ${opts.scaleX.toFixed(6)}, scaleY = ${opts.scaleY.toFixed(6)}, cap = ${cap};
${DOM_LIB_JS}
const seen=new Map();
const LOCATE_SEL='button,a,input,select,textarea,td,th,li,label,option,span,div,strong,b,em,small,code,p,h1,h2,h3,h4,h5,h6,footer,mark,summary,[role],svg,i,img,[aria-describedby],[aria-haspopup],[title]';
const visit=(n,ox,oy,win)=>{
  if(!n||n.nodeType!==1)return;
  if(n.hasAttribute('inert')||n.getAttribute('aria-hidden')==='true')return;
  const cs=win.getComputedStyle(n);
  if(cs.visibility==='hidden'||cs.display==='none')return;
  if(n.matches&&n.matches(LOCATE_SEL)){
    const nt=tagUp(n),it=String(n.getAttribute('type')||'').toLowerCase(),isToggleInput=nt==='INPUT'&&(it==='checkbox'||it==='radio');
    let gn=n;
    let skip=false;
    if(parseFloat(cs.opacity||'1')<=0.05){
      const w=isToggleInput&&hasXY&&!query?((n.closest&&n.closest('label'))||n.parentElement):null;
      if(!w||!isVis(w,null,win))skip=true;
      else gn=w;
    }
    if(!skip){
      const rawR=gn.getBoundingClientRect();
      const r={left:rawR.left+ox,top:rawR.top+oy,right:rawR.right+ox,bottom:rawR.bottom+oy,width:rawR.width,height:rawR.height};
      if(r.width>=6&&r.height>=6&&inV(r)&&!(r.width>640&&r.height>260)){
        let lbl=labelOf(n,true); const st=stateOf(n),inter=isInteractive(n,win);
        if(!lbl&&hasXY&&!query&&inter){const bt=nt.toLowerCase();lbl=isToggleInput?\`\${bt}[\${it}]:\${st.checked?'checked':'unchecked'}\`:typeof st.checked==='boolean'?\`\${bt}:\${st.checked?'checked':'unchecked'}\`:(['svg','i','img'].includes(bt)||roleOf(n)==='img')?\`<\${bt}>(icon)\`:\`<\${bt}>(interactive)\`;}
        if(lbl){
          const low=lbl.toLowerCase(); let ex=false;
          const okLen=query?(low===query?(ex=true,true):low.includes(query))&&lbl.length<=Math.max(80,query.length*4):lbl.length<=40;
          const childMatch=okLen&&n.children&&Array.from(n.children).some((ch)=>{if(ch.hasAttribute('inert')||ch.getAttribute('aria-hidden')==='true'||!ch.matches||!ch.matches(LOCATE_SEL))return false;const t=labelOf(ch,true);if(!t)return false;if(!query)return t!==lbl;const cr=ch.getBoundingClientRect();return t.toLowerCase().includes(query)&&t.length<=lbl.length&&cr.width>=6&&cr.height>=6;});
          if(okLen&&!childMatch){
            const cx=r.left+r.width/2,cy=r.top+r.height/2,d=hasXY?Math.hypot(cx-qx,cy-qy):0;
            if(!hasXY||d<=rad){
              const e={text:lbl.slice(0,48),tag:tagRole(n),cx:Math.round(cx*scaleX),cy:Math.round(cy*scaleY),w:Math.round(r.width*scaleX),h:Math.round(r.height*scaleY),disabled:isDis(n),rank:ex?0:1,dist:d,area:r.width*r.height};
              if(typeof st.checked==='boolean')e.checked=st.checked;
              if(typeof st.selected==='boolean')e.selected=st.selected;
              if(typeof st.value==='string')e.value=st.value;
              dedup(seen,cx,cy,10,e,(a,b)=>a.rank<b.rank||(a.rank===b.rank&&a.area<b.area));
            }
          }
        }
      }
    }
  }
  if(n.shadowRoot&&n.shadowRoot.children){for(const ch of n.shadowRoot.children)visit(ch,ox,oy,win);}
  if(tagUp(n)==='IFRAME'){
    try{const fd=n.contentDocument,fw=n.contentWindow;if(fd&&fw&&fd.body){const fr=n.getBoundingClientRect();visit(fd.body,ox+fr.left+(n.clientLeft||0),oy+fr.top+(n.clientTop||0),fw);}}catch{}
  }
  if(n.children){for(const ch of n.children)visit(ch,ox,oy,win);}
};
if(document.body||document.documentElement)visit(document.body||document.documentElement,0,0,window);
return Array.from(seen.values()).sort((a,b)=>(a.rank-b.rank)||(hasXY?a.dist-b.dist:((Math.round(a.cy/16)-Math.round(b.cy/16))||(a.cx-b.cx)))).slice(0,cap).map(({rank,dist,area,...rest})=>rest);
})()`;
}

export function buildPageStateJs(): string {
  return `(()=>{const b=document.body;const txt=(b&&b.innerText)||'';const pendingImages=Array.from(document.images||[]).filter((i)=>{if(!(i.currentSrc||i.src))return false;const r=i.getBoundingClientRect();return r.width>=32&&r.height>=32&&r.bottom>0&&r.top<innerHeight&&r.right>0&&r.left<innerWidth&&!i.complete;}).length;return {href:location.href,ready:document.readyState,title:document.title||'',len:txt.trim().length,links:document.querySelectorAll('a,button,input,select,textarea,[role="button"],[role="link"]').length,viewport:{width:window.innerWidth,height:window.innerHeight},hasFocus:document.hasFocus(),pendingImages};})()`;
}

export const DEFAULT_PAGE_TEXT_MAX_CHARS = 4_000;
export const MAX_PAGE_TEXT_CHARS = 16_000;

export interface PageTextSlice {
  readonly text: string;
  readonly totalChars: number;
  readonly offset: number;
  readonly truncated: boolean;
  readonly nextOffset: number;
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
}

export interface PageTextSnapshot extends PageTextSlice {
  readonly url: string;
  readonly title: string;
  readonly controls?: readonly PageFormControlSnapshot[];
  readonly controlsTruncated?: boolean;
}

export const MAX_PAGE_FORM_CONTROLS = 100;
export const MAX_PAGE_CONTROL_VALUE_CHARS = 200;
export const MAX_PAGE_CONTROL_LABEL_CHARS = 120;

/**
 * Self-contained DOM extractor injected into Runtime.evaluate via Function.toString().
 * Collects objective standard HTML/ARIA form-control state without site-specific logic.
 */
export function extractPageFormControls(root: any): { controls: PageFormControlSnapshot[]; truncated: boolean } {
  const MAX_CONTROLS = 100;
  const MAX_VALUE = 200;
  const MAX_LABEL = 120;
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
  const valueOf = (el: any, control: any) => {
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
      const opt = target.selectedOptions && target.selectedOptions[0];
      if (!opt) return undefined;
      const text = clean(opt.text || opt.label || opt.textContent || "");
      return text ? cap(text, MAX_LABEL) : undefined;
    } catch {
      return undefined;
    }
  };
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
  const controls: PageFormControlSnapshot[] = [];
  let truncated = false;
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    const t = tagOf(el);
    if (t === "input" && inputTypeOf(el) === "hidden") continue;
    if (controls.length >= MAX_CONTROLS) {
      truncated = true;
      break;
    }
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
    const value = valueOf(el, control);
    if (value !== undefined) item.value = value;
    const checked = checkedOf(el, control);
    if (typeof checked === "boolean") item.checked = checked;
    const selected = selectedOf(el, control);
    if (typeof selected === "boolean") item.selected = selected;
    const selectedText = selectedTextOf(el, control);
    if (selectedText !== undefined) item.selectedText = selectedText;
    if (el.disabled === true || (el.getAttribute && el.getAttribute("aria-disabled") === "true")) item.disabled = true;
    controls.push(item as PageFormControlSnapshot);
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
    out.push(item as unknown as PageFormControlSnapshot);
  }
  return out;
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

export function buildPageTextJs(opts: { selector?: string; offset: number; maxChars: number }): string {
  const selector = JSON.stringify(opts.selector ?? "");
  const offset = Number.isFinite(opts.offset) ? Math.max(0, Math.trunc(opts.offset)) : 0;
  const maxChars = Number.isFinite(opts.maxChars) ? Math.max(1, Math.trunc(opts.maxChars)) : DEFAULT_PAGE_TEXT_MAX_CHARS;
  return `(()=>{
const slicePageText=${slicePageText.toString()};
const extractPageFormControls=${extractPageFormControls.toString()};
const sel=${selector};
let root=document.body||document.documentElement;
if(sel){try{root=document.querySelector(sel);}catch{return {error:"INVALID_SELECTOR",selector:sel};}}
if(!root)return {error:"SELECTOR_NOT_FOUND",selector:sel};
const raw=root.innerText!==undefined?root.innerText:(root.textContent||"");
const sliced=slicePageText(raw,${offset},${maxChars});
let formFacts={controls:[],truncated:false};
try{formFacts=extractPageFormControls(root);}catch{}
const extra={};
if(formFacts.controls.length){extra.controls=formFacts.controls;if(formFacts.truncated)extra.controlsTruncated=true;}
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
  return `(()=>{const out=[];const seen=new Set();let el=document.elementFromPoint(${x.toFixed(1)},${y.toFixed(1)});const push=(n)=>{if(!n||seen.has(n))return;seen.add(n);out.push({scrollLeft:Number(n.scrollLeft||0),scrollTop:Number(n.scrollTop||0),maxX:Math.max(0,(n.scrollWidth||0)-(n.clientWidth||0)),maxY:Math.max(0,(n.scrollHeight||0)-(n.clientHeight||0))});};while(el&&el!==document.documentElement){push(el);el=el.parentElement;}push(document.scrollingElement||document.documentElement||document.body);return out;})()`;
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
