export interface LocatedElement {
  readonly text: string;
  readonly tag: string;
  readonly cx: number;
  readonly cy: number;
  readonly w: number;
  readonly h: number;
  readonly disabled: boolean;
  readonly checked?: boolean;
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
  const v=typeof n.value==='string'&&(!w||!['on','off'].includes(n.value.toLowerCase()))?n.value:'';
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
const TOGGLE_SEL='input[type="checkbox"],input[type="radio"],[role="checkbox"],[role="radio"],[role="switch"]';
const chkOf=(n)=>{
  if(!n||n.nodeType!==1)return null;
  const it=String(n.getAttribute('type')||'').toLowerCase();
  if(tagUp(n)==='INPUT'&&(it==='checkbox'||it==='radio'))return n.checked===true;
  if(['checkbox','radio','switch'].includes(roleOf(n))){const a=n.getAttribute('aria-checked');return a==='true'?true:(a==='false'?false:null);}
  return null;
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
        let lbl=labelOf(n,true); const cs0=chkOf(n),inter=isInteractive(n,win);
        if(!lbl&&hasXY&&!query&&inter){const bt=nt.toLowerCase();lbl=isToggleInput?\`\${bt}[\${it}]:\${cs0?'checked':'unchecked'}\`:cs0!==null?\`\${bt}:\${cs0?'checked':'unchecked'}\`:(['svg','i','img'].includes(bt)||roleOf(n)==='img')?\`<\${bt}>(icon)\`:\`<\${bt}>(interactive)\`;}
        if(lbl){
          const low=lbl.toLowerCase(); let ex=false;
          const okLen=query?(low===query?(ex=true,true):low.includes(query))&&lbl.length<=Math.max(80,query.length*4):lbl.length<=40;
          const childMatch=okLen&&n.children&&Array.from(n.children).some((ch)=>{if(ch.hasAttribute('inert')||ch.getAttribute('aria-hidden')==='true'||!ch.matches||!ch.matches(LOCATE_SEL))return false;const t=labelOf(ch,true);if(!t)return false;if(!query)return t!==lbl;const cr=ch.getBoundingClientRect();return t.toLowerCase().includes(query)&&t.length<=lbl.length&&cr.width>=6&&cr.height>=6;});
          if(okLen&&!childMatch){
            let ic=cs0; if(ic===null&&query&&n.closest){const l=nt==='LABEL'?n:n.closest('label');if(l)ic=chkOf(l.querySelector(TOGGLE_SEL));}
            const cx=r.left+r.width/2,cy=r.top+r.height/2,d=hasXY?Math.hypot(cx-qx,cy-qy):0;
            if(!hasXY||d<=rad){
              const e={text:lbl.slice(0,48),tag:tagRole(n),cx:Math.round(cx*scaleX),cy:Math.round(cy*scaleY),w:Math.round(r.width*scaleX),h:Math.round(r.height*scaleY),disabled:isDis(n),rank:ex?0:1,dist:d,area:r.width*r.height};
              if(ic!==null)e.checked=ic; dedup(seen,cx,cy,10,e,(a,b)=>a.rank<b.rank||(a.rank===b.rank&&a.area<b.area));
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

export interface PageTextSnapshot extends PageTextSlice {
  readonly url: string;
  readonly title: string;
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
const sel=${selector};
let root=document.body||document.documentElement;
if(sel){try{root=document.querySelector(sel);}catch{return {error:"INVALID_SELECTOR",selector:sel};}}
if(!root)return {error:"SELECTOR_NOT_FOUND",selector:sel};
const raw=root.innerText!==undefined?root.innerText:(root.textContent||"");
const sliced=slicePageText(raw,${offset},${maxChars});
return {...sliced,url:location.href,title:document.title||""};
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
