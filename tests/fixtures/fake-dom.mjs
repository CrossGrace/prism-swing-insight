// The small part of the DOM the dashboard uses. Tests read text, attributes and structure, never layout.
export class Element {
  constructor(tag) {
    Object.assign(this,{tag,children:[],style:{},dataset:{},attrs:{},classList:{add(){}},isConnected:true,open:false,hidden:false,className:''});
  }
  append(...items) { this.children.push(...items.map(x=>typeof x==='string'?Object.assign(new Element('#text'),{text:x}):x)); }
  prepend(item) { this.children=[item,...this.children.filter(x=>x!==item)]; }
  replaceChildren(...items) { this.children=[]; this.text=''; this.append(...items); }
  remove() { this.removed=true; }
  set textContent(v) { this.replaceChildren(); this.text=String(v); }
  get textContent() { return this.removed?'':(this.text??'')+this.children.map(c=>c.textContent).join(' '); }
  setAttribute(k,v) { this.attrs[k]=String(v); }
  getAttribute(k) { return this.attrs[k]; }
  querySelector(tag) { return this.all().find(el=>el.tag===tag); }
  all() { return [this,...this.children.flatMap(c=>c.all())]; }
  // What a reader sees without opening anything.
  get shown() {
    if(this.removed || this.hidden) return '';
    const closed=this.tag==='details' && !this.open;
    return (this.text??'')+this.children.filter(c=>!closed || c.tag==='summary').map(c=>c.shown).join(' ');
  }
}

export function add(parent,tag,text,className) {
  const el=new Element(tag);
  if(text!=null) el.textContent=text;
  if(className) el.className=className;
  parent.append(el);
  return el;
}

// A page root with the helpers that app.mjs hands to every view.
export function page() {
  const content=new Element('main');
  return {content,add,refresh(){},panel(title) { const box=add(content,'section'); add(box,'h2',title); return box; },
    button(parent,label,click) { return Object.assign(add(parent,'button',label),{onclick:click}); }};
}

export function globals(t,values) {
  for(const [key,value] of Object.entries(values)) {
    const saved=Object.getOwnPropertyDescriptor(globalThis,key);
    t.after(()=>{ if(saved) Object.defineProperty(globalThis,key,saved); else delete globalThis[key]; });
    Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
}

export const documentStub=(more={})=>({hidden:false,addEventListener(){},removeEventListener(){},
  createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),...more});
export const settle=()=>new Promise(resolve=>setTimeout(resolve,20));
