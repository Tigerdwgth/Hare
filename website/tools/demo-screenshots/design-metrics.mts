// Runs inside the page. Excludes the terminal canvas, embedded documents and inactive layers.
export function measure(minTarget: number) {
  const failures: string[] = [];
  const sizes: string[] = [];
  const contrast: string[] = [];
  const actionable = 'button,a[href],select,input:not([type=hidden]),textarea,summary,[role=button],[role=tab],[role=switch],[role=menuitem]';
  const excluded = '.xterm,iframe,[aria-hidden=true],:disabled,[inert]';
  const describe = (el: Element) => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent?.trim() || el.tagName).slice(0,48);
  function exposed(el: Element, r: DOMRect) {
    if (r.width === 0 || r.height === 0 || r.right <= 0 || r.bottom <= 0 || r.x >= innerWidth || r.y >= innerHeight) return false;
    const x = (Math.max(r.left,0)+Math.min(r.right,innerWidth))/2;
    const y = (Math.max(r.top,0)+Math.min(r.bottom,innerHeight))/2;
    return el.contains(document.elementFromPoint(x,y));
  }
  if (document.documentElement.scrollWidth > innerWidth) failures.push('Page overflows horizontally');
  // Sample the modal's edges as well as its centre. A floating card can cover a corner
  // while every control centre is still exposed. The inner panel is the actual surface.
  const modal = [...document.querySelectorAll<HTMLElement>('[aria-modal=true], .hare-fade > .hare-pop')]
    .filter(el => el.getClientRects().length).at(-1);
  if (modal) {
    for (const close of modal.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')) {
      if (!/^(关闭|Close\b)/i.test(describe(close))) continue;
      const r = close.getBoundingClientRect();
      if (r.width && r.height && !exposed(close, r)) failures.push('Modal close control is obstructed: ' + describe(close));
    }
    const r = modal.getBoundingClientRect();
    const dx = Math.min(8, r.width / 4), dy = Math.min(8, r.height / 4);
    for (const x of [r.left + dx, r.left + r.width / 2, r.right - dx]) {
      for (const y of [r.top + dy, r.top + r.height / 2, r.bottom - dy]) {
        const stack = document.elementsFromPoint(x, y);
        if (stack.includes(modal) && !modal.contains(stack[0])) {
          failures.push('Modal covered by: ' + describe(stack[0]));
          break;
        }
      }
    }
  }
  const controls = [...document.querySelectorAll<HTMLElement>(actionable)].filter(el=>!el.closest(excluded) && exposed(el,el.getBoundingClientRect()));
  for (const el of controls) {
    const label = el instanceof HTMLInputElement ? el.labels?.[0] : null;
    const r = (label?.contains(el) ? label : el).getBoundingClientRect();
    if (r.width + .1 < minTarget || r.height + .1 < minTarget) sizes.push(describe(el)+' '+Math.round(r.width)+'×'+Math.round(r.height));
  }
  // Co-planar sibling commands must not cover each other. Nested buttons in list rows
  // and overlays in front of the workspace have intentionally different hit targets.
  for (let i=0; i<controls.length; i++) for (const b of controls.slice(i+1)) {
    const a = controls[i];
    if (a.parentElement !== b.parentElement) continue;
    const x = a.getBoundingClientRect(), y = b.getBoundingClientRect();
    if (Math.min(x.right,y.right)-Math.max(x.left,y.left)>1 && Math.min(x.bottom,y.bottom)-Math.max(x.top,y.top)>1)
      failures.push('Overlapping commands: '+describe(a)+' / '+describe(b));
  }
  const rgba = (value: string) => value.match(/[\d.]+/g)!.map(Number);
  const blend = (front: number[], back: number[]) => back.map((v,i) => (1-(front[3] ?? 1))*v+(front[3] ?? 1)*front[i]);
  const luminance = (rgb: number[]) => rgb.map(v=>v/255).map(v=>v<=0.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
  let checkedText = 0;
  function checkContrast(el: Element, content: string, color: string, opacity = 1) {
    const layers = [];
    let disabled = false;
    for (let p: Element | null=el; p; p=p.parentElement) {
      const s = getComputedStyle(p);
      if (s.opacity === '0' || s.visibility === 'hidden') { disabled=true; break; }
      layers.push(rgba(s.backgroundColor));
      if (layers.at(-1)!.length === 3) break;
    }
    if (disabled) return;
    const bg = layers.reverse().reduce((b,layer)=>blend(layer,b),[255,255,255]);
    const ink = rgba(color);
    ink[3] = (ink[3] ?? 1) * opacity;
    const fg = luminance(blend(ink,bg)), back = luminance(bg);
    const ratio=(Math.max(fg,back)+.05)/(Math.min(fg,back)+.05);
    checkedText++;
    if (ratio<4.5) contrast.push(content.slice(0,40)+' '+ratio.toFixed(2));
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement!, content = node.textContent!.trim();
    if (!content || el.closest(excluded+',style,script,svg,option')) continue;
    const style = getComputedStyle(el);
    const range = document.createRange(); range.selectNodeContents(node);
    if (!exposed(el,range.getBoundingClientRect())) continue;
    const rects = [...range.getClientRects()];
    if (rects.length >= 3 && rects.every(r=>r.width <= parseFloat(style.fontSize)*1.3)) failures.push('Single-character column: '+content.slice(0,32));
    checkContrast(el, content, style.color);
  }
  for (const el of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input:placeholder-shown,textarea:placeholder-shown')) {
    if (!el.placeholder || el.closest(excluded) || !exposed(el, el.getBoundingClientRect())) continue;
    const style = getComputedStyle(el, '::placeholder');
    checkContrast(el, el.placeholder, style.color, Number(style.opacity));
  }
  failures.push(...sizes.map(s=>'Small target: '+s),...contrast.map(s=>'Text contrast: '+s));
  return {checkedControls:controls.length,checkedText,failures};
}
