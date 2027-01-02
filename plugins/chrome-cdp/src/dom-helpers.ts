import { IFRAME_DOM_HELPERS_JS } from "./iframe-dom-helpers.ts";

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
  readonly selectedText?: string;
  readonly options?: readonly PageSelectOptionSnapshot[];
  readonly optionsTruncated?: boolean;
}

export interface PageStateSnapshot {
  readonly href: string;
  readonly ready: string;
  readonly len: number;
  readonly links: number;
  readonly title: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly hasFocus?: boolean;
  readonly activeTag?: string;
  readonly activeInIframe?: boolean;
  readonly pendingImages?: number;
}

/** Shared DOM helper library injected into Runtime.evaluate for element location. */
export const DOM_LIB_JS = `
const clean=(s)=>String(s||'').replace(/\\s+/g,' ').trim(), tagUp=(n)=>(n&&n.tagName?n.tagName.toUpperCase():'');
const roleOf=(n)=>clean((n&&n.getAttribute&&n.getAttribute('role'))||'').toLowerCase();
const tagRole=(n)=>{const t=tagUp(n).toLowerCase(),r=roleOf(n);return r?\`\${t}[\${r}]\` : t;};
const selectTextOf=(n)=>{
  try{const opts=n&&n.selectedOptions?Array.from(n.selectedOptions):[];const out=[];for(const o of opts){const t=clean(o.text||o.label||o.textContent||'');if(t)out.push(t);}return out.join(', ').slice(0,120);}catch{return '';}
};
const assocLabelText=(n)=>{
  const aria=clean(n.getAttribute&&n.getAttribute('aria-label')||'');
  if(aria)return aria;
  const ids=String((n.getAttribute&&n.getAttribute('aria-labelledby'))||'').split(/\\s+/).filter(Boolean);
  if(ids.length&&n.ownerDocument&&n.ownerDocument.getElementById){
    const parts=[];
    for(const id of ids){const ref=n.ownerDocument.getElementById(id);if(ref)parts.push(clean(ref.innerText||ref.textContent||''));}
    const joined=clean(parts.join(' '));
    if(joined)return joined;
  }
  try{
    const l=(n.labels&&Array.from(n.labels).find((x)=>x&&x!==n))||(n.closest&&n.closest('label'));
    if(l&&l!==n){const lt=clean(l.innerText||l.textContent||'');if(lt)return lt;}
  }catch{}
  return '';
};
const labelOf=(n,w=false)=>{
  if(!n||n.nodeType!==1)return '';
  const tUp=tagUp(n);
  if(tUp==='SELECT'){
    const al=assocLabelText(n)||clean(n.getAttribute('title')||'');
    if(al)return al;
    const nm=clean(n.getAttribute('name')||n.getAttribute('id')||'');
    if(nm)return nm;
    return selectTextOf(n);
  }
  if(tUp==='INPUT'||tUp==='TEXTAREA'){
    const ty=String((n.getAttribute&&n.getAttribute('type'))||'').toLowerCase();
    const isSecret=tUp==='INPUT'&&(ty==='password'||ty==='hidden');
    const isBtnInput=tUp==='INPUT'&&(ty==='submit'||ty==='button'||ty==='reset');
    const v=!isSecret&&typeof n.value==='string'&&(!w||!['on','off'].includes(n.value.toLowerCase()))?clean(n.value):'';
    if(isBtnInput)return v||assocLabelText(n)||clean(n.getAttribute('title')||n.getAttribute('name')||'');
    const al=assocLabelText(n)||clean(n.getAttribute('title')||n.getAttribute('placeholder')||'');
    if(al)return al;
    const nm=clean(n.getAttribute('name')||n.getAttribute('id')||'');
    if(nm)return nm;
    return v;
  }
  const t=clean(n.innerText||n.textContent||''); if(t)return t;
  return clean(n.getAttribute('aria-label')||n.getAttribute('title')||n.getAttribute('placeholder')||'');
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
    if(ct==='select'){const st=selectTextOf(ctl);if(st)out.selectedText=st;}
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
  tag?: string;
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
const query = ${JSON.stringify(opts.query.trim())}.toLowerCase(), tagFilter = ${JSON.stringify((opts.tag ?? "").trim().toLowerCase())}, hasXY = ${opts.hasXY ? "true" : "false"};
const qx = ${opts.cssX.toFixed(2)}, qy = ${opts.cssY.toFixed(2)}, rad = ${Math.max(16, opts.cssRadius).toFixed(2)};
const scaleX = ${opts.scaleX.toFixed(6)}, scaleY = ${opts.scaleY.toFixed(6)}, cap = ${cap};
${DOM_LIB_JS}
${IFRAME_DOM_HELPERS_JS}
const readSelectOptions=${readSelectOptions.toString()};
const seen=new Map();
const visitedDocs=new Set([document]);
const LOCATE_SEL='button,a,input,select,textarea,td,th,li,label,option,span,div,strong,b,em,small,code,p,h1,h2,h3,h4,h5,h6,footer,mark,summary,[role],svg,i,img,[aria-describedby],[aria-haspopup],[title]';
const visit=(n,ox,oy,win,clip,depth)=>{
  if(!n||n.nodeType!==1||depth>MAX_IFRAME_DEPTH)return;
  if(n.hasAttribute('inert')||n.getAttribute('aria-hidden')==='true')return;
  const cs=win.getComputedStyle(n);
  if(cs.visibility==='hidden'||cs.display==='none')return;
  if(n.matches&&n.matches(LOCATE_SEL)){
    const nt=tagUp(n),it=String(n.getAttribute('type')||'').toLowerCase(),isToggleInput=nt==='INPUT'&&(it==='checkbox'||it==='radio');
    const isFormCtl=nt==='INPUT'||nt==='TEXTAREA'||nt==='SELECT';
    const tagOk=!tagFilter||nt.toLowerCase()===tagFilter;
    let gn=n;
    let skip=false;
    if(parseFloat(cs.opacity||'1')<=0.05){
      const w=isToggleInput&&hasXY&&!query?((n.closest&&n.closest('label'))||n.parentElement):null;
      if(!w||!isVis(w,null,win))skip=true;
      else gn=w;
    }
    if(!skip&&tagOk){
      const rawR=gn.getBoundingClientRect();
      const r={left:rawR.left+ox,top:rawR.top+oy,right:rawR.right+ox,bottom:rawR.bottom+oy,width:rawR.width,height:rawR.height};
      if(r.width>=6&&r.height>=6&&inClip(r,clip)&&!(r.width>640&&r.height>260)){
        let lbl=labelOf(n,true); const st=stateOf(n),inter=isInteractive(n,win);
        if(!lbl&&hasXY&&!query&&inter){const bt=nt.toLowerCase();lbl=isToggleInput?\`\${bt}[\${it}]:\${st.checked?'checked':'unchecked'}\`:typeof st.checked==='boolean'?\`\${bt}:\${st.checked?'checked':'unchecked'}\`:(['svg','i','img'].includes(bt)||roleOf(n)==='img')?\`<\${bt}>(icon)\`:\`<\${bt}>(interactive)\`;}
        if(!lbl&&tagFilter&&!query){const bt=nt.toLowerCase();lbl=typeof st.selectedText==='string'&&st.selectedText?\`select:\${st.selectedText}\`:\`<\${bt}>\`;}
        if(lbl){
          const low=lbl.toLowerCase(); let ex=false, okLen=false;
          if(!query){
            okLen=isFormCtl||lbl.length<=(tagFilter?120:40);
          }else if((low===query?(ex=true,true):low.includes(query))&&(isFormCtl||lbl.length<=Math.max(80,query.length*4))){
            okLen=true;
          }else if(isFormCtl){
            const cands=[st.value,st.selectedText,n.getAttribute('placeholder'),n.getAttribute('aria-label'),n.getAttribute('title'),n.getAttribute('name'),n.getAttribute('id')];
            for(const cv of cands){
              if(typeof cv!=='string')continue;
              const cc=clean(cv);
              if(cc&&cc.toLowerCase().includes(query)){okLen=true;break;}
            }
          }
          const childMatch=okLen&&n.children&&Array.from(n.children).some((ch)=>{
            if(tagUp(ch)==='OPTION'||tagUp(ch)==='OPTGROUP'||ch.hasAttribute('inert')||ch.getAttribute('aria-hidden')==='true'||!ch.matches||!ch.matches(LOCATE_SEL))return false;
            if(tagFilter&&tagUp(ch).toLowerCase()!==tagFilter)return false;
            if(!isVis(ch,null,win))return false;
            const t=labelOf(ch,true);if(!t)return false;
            if(!query)return t!==lbl;
            const cr=ch.getBoundingClientRect();
            return t.toLowerCase().includes(query)&&t.length<=lbl.length&&cr.width>=6&&cr.height>=6;
          });
          if(okLen&&!childMatch){
            const cx=r.left+r.width/2,cy=r.top+r.height/2,d=hasXY?Math.hypot(cx-qx,cy-qy):0;
            if(!hasXY||d<=rad){
              const e={text:lbl.slice(0,120),tag:tagRole(n),cx:Math.round(cx*scaleX),cy:Math.round(cy*scaleY),w:Math.round(r.width*scaleX),h:Math.round(r.height*scaleY),disabled:isDis(n),rank:ex?0:1,dist:d,area:r.width*r.height};
              if(typeof st.checked==='boolean')e.checked=st.checked;
              if(typeof st.selected==='boolean')e.selected=st.selected;
              if(typeof st.value==='string')e.value=st.value;
              if(typeof st.selectedText==='string')e.selectedText=st.selectedText;
              if(nt==='SELECT'){
                const sf=readSelectOptions(n,${MAX_PAGE_SELECT_OPTIONS},${MAX_PAGE_SELECT_OPTION_TEXT_CHARS});
                if(sf.options)e.options=sf.options;
                if(sf.truncated)e.optionsTruncated=true;
              }
              dedup(seen,cx,cy,10,e,(a,b)=>a.rank<b.rank||(a.rank===b.rank&&a.area<b.area));
            }
          }
        }
      }
    }
  }
  if(n.shadowRoot&&n.shadowRoot.children){for(const ch of n.shadowRoot.children)visit(ch,ox,oy,win,clip,depth);}
  if(tagUp(n)==='IFRAME'&&depth<MAX_IFRAME_DEPTH){
    try{const fd=n.contentDocument,fw=n.contentWindow;if(fd&&fw&&fd.body&&!visitedDocs.has(fd)){const m=frameContentMetrics(n,ox,oy,win,clip);if(m){visitedDocs.add(fd);visit(fd.body,m.ox,m.oy,fw,m.clip,depth+1);}}}catch{}
  }
  if(n.children){for(const ch of n.children)visit(ch,ox,oy,win,clip,depth);}
};
const rootClip={left:0,top:0,right:innerWidth,bottom:innerHeight};
if(document.body||document.documentElement)visit(document.body||document.documentElement,0,0,window,rootClip,0);
return Array.from(seen.values()).sort((a,b)=>(a.rank-b.rank)||(hasXY?a.dist-b.dist:((Math.round(a.cy/16)-Math.round(b.cy/16))||(a.cx-b.cx)))).slice(0,cap).map(({rank,dist,area,...rest})=>rest);
})()`;
}

export function buildPageStateJs(): string {
  return `(()=>{${IFRAME_DOM_HELPERS_JS}const b=document.body;const txt=(b&&b.innerText)||'';const pendingImages=Array.from(document.images||[]).filter((i)=>{if(!(i.currentSrc||i.src))return false;const r=i.getBoundingClientRect();return r.width>=32&&r.height>=32&&r.bottom>0&&r.top<innerHeight&&r.right>0&&r.left<innerWidth&&!i.complete;}).length;const act=deepActiveElement(document);const actDoc=act.doc||document;const hasFocus=Boolean(document.hasFocus()||(actDoc!==document&&typeof actDoc.hasFocus==='function'&&actDoc.hasFocus()));const activeTag=act.el&&act.el.tagName?String(act.el.tagName).toLowerCase():undefined;return {href:location.href,ready:document.readyState,title:document.title||'',len:txt.trim().length,links:document.querySelectorAll('a,button,input,select,textarea,[role="button"],[role="link"]').length,viewport:{width:window.innerWidth,height:window.innerHeight},hasFocus,...(activeTag?{activeTag}:{}),...(act.depth>0?{activeInIframe:true}:{}),pendingImages};})()`;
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

export interface PageTextSnapshot extends PageTextSlice {
  readonly url: string;
  readonly title: string;
  readonly controls?: readonly PageFormControlSnapshot[];
  readonly controlsTruncated?: boolean;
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
export const MAX_PAGE_TEXT_PAYLOAD_JSON_CHARS = MAX_PAGE_TEXT_CHARS;

export function computePageTextControlsBudget(maxChars: number): number {
  const safeMax = Number.isFinite(maxChars) ? Math.max(0, Math.trunc(maxChars)) : DEFAULT_PAGE_TEXT_MAX_CHARS;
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
