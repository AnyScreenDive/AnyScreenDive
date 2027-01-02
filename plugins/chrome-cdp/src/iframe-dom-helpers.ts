export const MAX_IFRAME_DEPTH = 4;

/**
 * Shared self-contained DOM snippet injected into Runtime.evaluate calls.
 * Provides depth-bounded, cycle-guarded, cross-origin-safe same-origin iframe traversal
 * with cumulative border/padding offsets and viewport clipping intersection.
 */
export const IFRAME_DOM_HELPERS_JS = `
const MAX_IFRAME_DEPTH = ${MAX_IFRAME_DEPTH};
const frameTagUp = (n) => (n && n.tagName ? String(n.tagName).toUpperCase() : '');
const isVisibleFrame = (el) => {
  if (!el || el.nodeType !== 1) return false;
  if (el.hasAttribute && (el.hasAttribute('inert') || el.getAttribute('aria-hidden') === 'true')) return false;
  try {
    const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    const cs = win.getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden';
  } catch { return true; }
};
const frameContentOffset = (el, win) => {
  const fr = el.getBoundingClientRect();
  let padL = 0, padT = 0, padR = 0, padB = 0;
  try {
    const cs = (win || window).getComputedStyle(el);
    padL = parseFloat(cs.paddingLeft) || 0;
    padT = parseFloat(cs.paddingTop) || 0;
    padR = parseFloat(cs.paddingRight) || 0;
    padB = parseFloat(cs.paddingBottom) || 0;
  } catch {}
  const cl = el.clientLeft || 0;
  const ct = el.clientTop || 0;
  const innerW = (el.clientWidth > 0 ? el.clientWidth : Math.max(0, fr.width - cl * 2)) - padL - padR;
  const innerH = (el.clientHeight > 0 ? el.clientHeight : Math.max(0, fr.height - ct * 2)) - padT - padB;
  return {
    left: fr.left + cl + padL,
    top: fr.top + ct + padT,
    right: fr.left + cl + padL + Math.max(0, innerW),
    bottom: fr.top + ct + padT + Math.max(0, innerH),
  };
};
const frameContentMetrics = (el, ox, oy, win, parentClip) => {
  const box = frameContentOffset(el, win);
  const clip = {
    left: Math.max(parentClip.left, ox + box.left),
    top: Math.max(parentClip.top, oy + box.top),
    right: Math.min(parentClip.right, ox + box.right),
    bottom: Math.min(parentClip.bottom, oy + box.bottom),
  };
  if (clip.right <= clip.left || clip.bottom <= clip.top) return null;
  return { ox: ox + box.left, oy: oy + box.top, clip };
};
const inClip = (r, clip) => Boolean(r && r.right > clip.left && r.bottom > clip.top && r.left < clip.right && r.top < clip.bottom);
const drillPointIntoFrames = (x, y) => {
  const stack = [];
  const visitedDocs = new Set([document]);
  let doc = document, win = window, lx = x, ly = y, depth = 0;
  while (doc && depth <= MAX_IFRAME_DEPTH) {
    const el = doc.elementFromPoint ? doc.elementFromPoint(lx, ly) : null;
    stack.push({ doc, win, el });
    if (!el || frameTagUp(el) !== 'IFRAME' || depth >= MAX_IFRAME_DEPTH) break;
    try {
      const fd = el.contentDocument, fw = el.contentWindow || (fd && fd.defaultView);
      if (!fd || !fw || visitedDocs.has(fd)) break;
      const box = frameContentOffset(el, win);
      const nx = lx - box.left, ny = ly - box.top;
      if (nx < 0 || ny < 0 || nx > box.right - box.left || ny > box.bottom - box.top) break;
      visitedDocs.add(fd);
      doc = fd; win = fw; lx = nx; ly = ny; depth += 1;
    } catch { break; }
  }
  return stack;
};
const deepActiveElement = (rootDoc) => {
  const startDoc = rootDoc || document;
  const visitedDocs = new Set([startDoc]);
  let doc = startDoc, el = startDoc.activeElement || null, depth = 0;
  while (el && depth < MAX_IFRAME_DEPTH) {
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    if (!el || frameTagUp(el) !== 'IFRAME') break;
    try {
      const fd = el.contentDocument;
      if (!fd || visitedDocs.has(fd)) break;
      visitedDocs.add(fd);
      doc = fd;
      el = fd.activeElement || fd.body || null;
      depth += 1;
    } catch { break; }
  }
  return { el, doc, depth };
};
const querySelectorAcrossFrames = (sel, rootDoc) => {
  const startDoc = rootDoc || document;
  let found = null;
  try { found = startDoc.querySelector(sel); } catch { return { error: 'INVALID_SELECTOR', selector: sel }; }
  if (found) return { root: found, depth: 0, visitedDocs: new Set([startDoc]) };
  const visitedDocs = new Set([startDoc]);
  const search = (doc, depth) => {
    if (!doc || depth >= MAX_IFRAME_DEPTH) return null;
    const frames = doc.querySelectorAll ? doc.querySelectorAll('iframe') : [];
    for (let i = 0; i < frames.length; i += 1) {
      const fr = frames[i];
      if (!isVisibleFrame(fr)) continue;
      try {
        const fd = fr.contentDocument;
        if (!fd || visitedDocs.has(fd)) continue;
        visitedDocs.add(fd);
        const match = fd.querySelector(sel);
        if (match) return { root: match, depth: depth + 1, visitedDocs };
        const nested = search(fd, depth + 1);
        if (nested) return nested;
      } catch {}
    }
    return null;
  };
  return search(startDoc, 0) || { error: 'SELECTOR_NOT_FOUND', selector: sel };
};
`;

/** Generates an iframe-aware DOM scroll fallback accepting overflow auto/scroll/overlay. */
export function buildScrollFallbackJs(x: number, y: number, dx: number, dy: number): string {
  return `(()=>{
${IFRAME_DOM_HELPERS_JS}
const dx=${dx},dy=${dy},useY=Math.abs(dy)>=Math.abs(dx);
const isScrollable=(val)=>val==='auto'||val==='scroll'||val==='overlay';
const canMove=(n)=>{const max=useY?(n.scrollHeight-n.clientHeight):(n.scrollWidth-n.clientWidth);const pos=useY?n.scrollTop:n.scrollLeft;const d=useY?dy:dx;return max>1&&(d>0?pos<max-1.5:pos>1.5);};
const stack=drillPointIntoFrames(${x.toFixed(1)},${y.toFixed(1)});
for(let i=stack.length-1;i>=0;i-=1){
  const frame=stack[i];
  const doc=frame.doc,win=frame.win||window;
  let el=frame.el;
  while(el&&el!==doc.body&&el!==doc.documentElement){
    const cs=win.getComputedStyle(el);
    const ok=useY?(isScrollable(cs.overflowY)&&canMove(el)):(isScrollable(cs.overflowX)&&canMove(el));
    if(ok){el.scrollBy(dx,dy);return true;}
    el=el.parentElement;
  }
  const root=doc.scrollingElement||doc.documentElement||doc.body;
  if(root&&canMove(root)){win.scrollBy(dx,dy);return true;}
}
return false;
})()`;
}

/** Dispatches paste event and inserts text into the deepest focused same-origin element. */
export function buildInsertTextIntoActiveJs(text: string): string {
  return `((text)=>{
${IFRAME_DOM_HELPERS_JS}
try{
  const active=deepActiveElement(document);
  const el=active.el,doc=active.doc||document,win=(doc&&doc.defaultView)||window;
  if(!el)return false;
  const CE=win.ClipboardEvent||typeof ClipboardEvent==='function'&&ClipboardEvent;
  const DT=win.DataTransfer||typeof DataTransfer==='function'&&DataTransfer;
  if(CE&&DT){
    const dt=new DT();
    dt.setData('text/plain',text);
    const ev=new CE('paste',{clipboardData:dt,bubbles:true,cancelable:true});
    if(!el.dispatchEvent(ev))return true;
  }
  const tag=frameTagUp(el);
  if((tag==='INPUT'||tag==='TEXTAREA')&&!el.disabled&&!el.readOnly){
    if(typeof el.focus==='function')el.focus();
    try{
      if(typeof doc.execCommand==='function'&&doc.execCommand('insertText',false,text))return true;
    }catch{}
    const proto=tag==='TEXTAREA'?(win.HTMLTextAreaElement&&win.HTMLTextAreaElement.prototype):(win.HTMLInputElement&&win.HTMLInputElement.prototype);
    const setter=proto&&Object.getOwnPropertyDescriptor(proto,'value')?.set;
    const prev=typeof el.value==='string'?el.value:'';
    const hasSel=typeof el.selectionStart==='number'&&typeof el.selectionEnd==='number';
    const start=hasSel?el.selectionStart:prev.length;
    const end=hasSel?el.selectionEnd:prev.length;
    const next=prev.slice(0,start)+text+prev.slice(end);
    if(setter)setter.call(el,next);else el.value=next;
    try{if(hasSel)el.setSelectionRange(start+text.length,start+text.length);}catch{}
    const IE=win.InputEvent||typeof InputEvent==='function'&&InputEvent;
    el.dispatchEvent(IE?new IE('input',{bubbles:true,inputType:'insertFromPaste',data:text}):new (win.Event||Event)('input',{bubbles:true}));
    el.dispatchEvent(new (win.Event||Event)('change',{bubbles:true}));
    return true;
  }
  if(el.isContentEditable){
    if(typeof el.focus==='function')el.focus();
    try{if(typeof doc.execCommand==='function'&&doc.execCommand('insertText',false,text))return true;}catch{}
  }
  return false;
}catch{return false;}
})(${JSON.stringify(text)})`;
}

export function buildClipboardWriteJs(text: string): string {
  return `((text)=>{try{if(typeof navigator!=='undefined'&&navigator.clipboard&&typeof navigator.clipboard.writeText==='function'){return navigator.clipboard.writeText(text).then(()=>true,()=>false);}return false;}catch{return false;}})(${JSON.stringify(text)})`;
}
