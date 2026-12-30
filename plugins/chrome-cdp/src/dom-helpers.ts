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
const isVis=(n,c)=>{if(!n||n.nodeType!==1)return false;const s=c||getComputedStyle(n);return s.visibility!=='hidden'&&s.display!=='none'&&parseFloat(s.opacity||'1')>0.05;};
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
const isCompactIcon=(n,r,c)=>{
  if(!n||n.nodeType!==1||!r||r.width<6||r.height<6||r.width>48||r.height>48)return false;
  if(['SVG','I','IMG'].includes(tagUp(n))||roleOf(n)==='img'||hasTip(n))return true;
  const s=c||getComputedStyle(n);
  return s.cursor==='help'||(s.cursor==='pointer'&&Boolean(clean(n.getAttribute('aria-label')||'')||n.querySelector('svg')));
};
const isInteractive=(n)=>{
  if(!n||n.nodeType!==1)return false;
  const t=tagUp(n),r=roleOf(n),rect=n.getBoundingClientRect();
  if(['INPUT','BUTTON','A','SELECT','TEXTAREA','LABEL'].includes(t)||interactiveRoles.has(r)||isCompactIcon(n,rect,null))return true;
  const cur=getComputedStyle(n).cursor; return rect.width<=80&&rect.height<=80&&(cur==='pointer'||cur==='help');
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
for(const n of document.querySelectorAll(LOCATE_SEL)){
  if(!n||n.nodeType!==1)continue;
  const nt=tagUp(n),it=String(n.getAttribute('type')||'').toLowerCase(),isToggleInput=nt==='INPUT'&&(it==='checkbox'||it==='radio');
  let gn=n,cs=getComputedStyle(n); if(cs.visibility==='hidden'||cs.display==='none')continue;
  if(parseFloat(cs.opacity||'1')<=0.05){const w=isToggleInput&&hasXY&&!query?((n.closest&&n.closest('label'))||n.parentElement):null;if(!w||!isVis(w))continue;gn=w;}
  const r=gn.getBoundingClientRect(); if(r.width<6||r.height<6||!inV(r)||(r.width>640&&r.height>260))continue;
  let lbl=labelOf(n,true); const cs0=chkOf(n),inter=isInteractive(n);
  if(!lbl){if(!(hasXY&&!query&&inter))continue;const bt=nt.toLowerCase();lbl=isToggleInput?\`\${bt}[\${it}]:\${cs0?'checked':'unchecked'}\`:cs0!==null?\`\${bt}:\${cs0?'checked':'unchecked'}\`:(['svg','i','img'].includes(bt)||roleOf(n)==='img')?\`<\${bt}>(icon)\`:\`<\${bt}>(interactive)\`;}
  const low=lbl.toLowerCase(); let ex=false;
  if(query){if(low===query)ex=true;else if(!low.includes(query))continue;if(lbl.length>Math.max(80,query.length*4))continue;}else if(lbl.length>40)continue;
  if(n.children&&Array.from(n.children).some((ch)=>{if(!ch.matches||!ch.matches(LOCATE_SEL))return false;const t=labelOf(ch,true);if(!t)return false;if(!query)return t!==lbl;const cr=ch.getBoundingClientRect();return t.toLowerCase().includes(query)&&t.length<=lbl.length&&cr.width>=6&&cr.height>=6;}))continue;
  let ic=cs0; if(ic===null&&query&&n.closest){const l=nt==='LABEL'?n:n.closest('label');if(l)ic=chkOf(l.querySelector(TOGGLE_SEL));}
  const cx=r.left+r.width/2,cy=r.top+r.height/2,d=hasXY?Math.hypot(cx-qx,cy-qy):0; if(hasXY&&d>rad)continue;
  const e={text:lbl.slice(0,48),tag:tagRole(n),cx:Math.round(cx*scaleX),cy:Math.round(cy*scaleY),w:Math.round(r.width*scaleX),h:Math.round(r.height*scaleY),disabled:isDis(n),rank:ex?0:1,dist:d,area:r.width*r.height};
  if(ic!==null)e.checked=ic; dedup(seen,cx,cy,10,e,(a,b)=>a.rank<b.rank||(a.rank===b.rank&&a.area<b.area));
}
return Array.from(seen.values()).sort((a,b)=>(a.rank-b.rank)||(hasXY?a.dist-b.dist:((Math.round(a.cy/16)-Math.round(b.cy/16))||(a.cx-b.cx)))).slice(0,cap).map(({rank,dist,area,...rest})=>rest);
})()`;
}

export function buildPageStateJs(): string {
  return `(()=>{const b=document.body;const txt=(b&&b.innerText)||'';return {href:location.href,ready:document.readyState,title:document.title||'',len:txt.trim().length,links:document.querySelectorAll('a,button,input,select,textarea,[role="button"],[role="link"]').length};})()`;
}
