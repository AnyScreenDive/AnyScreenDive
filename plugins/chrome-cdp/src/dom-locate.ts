import {
  MAX_PAGE_SELECT_OPTIONS,
  MAX_PAGE_SELECT_OPTION_TEXT_CHARS,
  readSelectOptions,
  type PageSelectOptionSnapshot,
} from "./dom-forms.ts";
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
