// No compositor, host or network. Exercise the actual DockEntry and its subscription effect.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import vm from 'node:vm';
const root=fileURLToPath(new URL('../../',import.meta.url)),src=k=>path.join(root,'packages',k,'client.js');
const sha=b=>createHash('sha256').update(b).digest('hex'),sources=Object.fromEntries(['desktop','united'].map(k=>[k,fs.readFileSync(src(k))]));
const idle=()=>new Promise(r=>setImmediate(r)),eq=(a,b)=>a&&b&&a.length===b.length&&a.every((v,i)=>Object.is(v,b[i]));
function hooks(){
 let cur=null;
 const cell=init=>{assert(cur);const i=cur.i++;if(!Object.hasOwn(cur.cells,i))cur.cells[i]=init();return cur.cells[i];};
 const effect=(kind,fn,deps)=>{const c=cur,h=cell(()=>({}));if(!eq(h.deps,deps)){h.deps=deps;c[kind].push(()=>{h.off?.();h.off=fn();});}};
 const memo=(fn,deps)=>{const h=cell(()=>({}));if(!eq(h.deps,deps)){h.deps=deps;h.value=fn();}return h.value;};
 const useState=x=>{const c=cur,h=cell(()=>({v:typeof x==='function'?x():x}));return [h.v,f=>{const v=typeof f==='function'?f(h.v):f;
 if(!Object.is(v,h.v)){h.v=v;c.schedule();}}];};
 const react={createElement:(type,props,...children)=>({type,props:props??{},children}),Fragment:Symbol('fragment'),useState,
 useEffect:(fn,d)=>effect('effects',fn,d),useLayoutEffect:(fn,d)=>effect('layout',fn,d),useRef:x=>cell(()=>({current:x})),
 useMemo:memo,useCallback:(f,d)=>memo(()=>f,d),useSyncExternalStore(sub,get){const [v,set]=useState(get);effect('effects',()=>sub(()=>set(get())),[sub,get]);return v;}};
 function mount(Component){
 const c={i:0,cells:[],effects:[],layout:[],tree:null,commits:0,pending:false,closed:false};
 c.schedule=()=>{if(c.pending||c.closed)return;c.pending=true;queueMicrotask(()=>{c.pending=false;if(!c.closed)draw();});};
 function draw(){assert(!cur&&c.commits<45);cur=c;c.i=0;try{c.tree=Component({sessionId:'fixture-session',locked:false});}finally{cur=null;}
 c.commits++;for(const fn of [...c.layout.splice(0),...c.effects.splice(0)])fn();}
 draw(); // Single external mount. No expose/refresh method: every later paint must come from a setter.
 return {get commits(){return c.commits;},get tree(){return c.tree;},unmount(){c.closed=true;for(const h of [...c.cells].reverse())h.off?.();}};}
 return {react,mount};
}
function nodes(tree){const out=[];function descend(n){if(Array.isArray(n)){for(const x of n)descend(x);return;}
 if(n&&typeof n==='object'&&'children'in n){out.push(n);descend(n.children);}}descend(tree);return out;}
const task='panel/united-board',memory='panel/yunshuMemory/memory';
function keys(c){const nav=nodes(c.tree).find(n=>n.type==='nav'&&n.props['aria-label']==='云舒模块');assert(nav);
 return nodes(nav).filter(n=>n.type==='button'&&typeof n.props['data-dock-key']==='string').map(n=>n.props['data-dock-key']).sort();}
async function rig(){
 const factories=new Map(),win=Object.assign(new EventTarget(),{clearTimeout(){},__ModuleLoader__:{load({id,factory}){assert(!factories.has(id));factories.set(id,factory);}}});
 const doc=Object.assign(new EventTarget(),{body:{},hidden:false,head:{append(){}},createElement:()=>({remove(){}})}),errors=[];
 // Freeze clocks, health and unrelated environmental events. Merely waiting cannot repaint the drawer.
 const context=vm.createContext({window:win,document:doc,Event,CustomEvent,AbortController,queueMicrotask,
 setTimeout:()=>1,clearTimeout(){},setInterval:()=>1,clearInterval(){},console:{error:()=>errors.push('factory'),warn(){},log(){}}});
 for(const s of Object.values(sources))vm.runInContext(s.toString(),context,{timeout:3500});
 win.__yunshuHealth?.dispose();win.__yunshuHealth={bindSession(){},snapshot:()=>[],get:()=>null,describe:()=>'',subscribe:()=>()=>{}};
 const {react,mount}=hooks(),req=k=>{if(k==='react')return react;if(k==='react-dom')return {createPortal:n=>n};
 assert.equal(k,'zod');return {z:{custom:()=>({}),string:()=>({}),any:()=>({})}};};
 async function dock(){const fx=[];let entry;await factories.get('@yunshu/dsh-dock')(req).apply({effect:f=>fx.push(f()),
 slots:{inject:(name,f)=>{assert.equal(name,'conversation.input.left');return f();},register:(d,c)=>{assert.equal(d.id,'yunshu-dock');entry=c;return ()=>{};}}});
 assert.equal(typeof entry,'function');return {entry,finish:()=>fx.forEach(f=>f())};}
 async function owner(kind){
 const outer=[],inner=[],ctx={effect:f=>{const off=f();if(off)outer.push(off);},remote:{$mount:async()=>()=>{}},
 inject:(_deps,f)=>{let disposed=false;f({effect:g=>{const off=g();if(off)inner.push(off);},remote:{},slots:{inject:(_n,g)=>g(),register(){}}});
 return {dispose(){if(!disposed){disposed=true;for(const off of [...inner].reverse())off();}}};}};
 const id=kind==='memory'?'@yunshu/dsh-desktop/internal-memory':'@yunshu/dsh-united';
 const release=await factories.get(id)(req).apply(ctx);await idle();return async()=>{if(release)await release();for(const f of [...outer].reverse())f();await idle();};}
 const previous=await dock(),quitTask=await owner('tasks'),quitMemory=await owner('memory'),current=await dock();
 const activeAPI=win.__yunshuDock;previous.finish();assert.equal(win.__yunshuDock,activeAPI);
 const pane=mount(current.entry);await idle();
 const open=nodes(pane.tree).find(n=>n.type==='button'&&n.props['aria-label']==='云舒');assert(open);open.props.onClick();await idle();
 assert.deepEqual(keys(pane),[memory,task].sort());const settled=pane.commits;await idle();assert.equal(pane.commits,settled);
 return {pane,win,owner,quitTask,quitMemory,finish(){pane.unmount();current.finish();assert.deepEqual(errors,[]);}};}
async function check(){
 const values={};for(const [k,other,id] of [['quitTask',memory,task],['quitMemory',task,memory]]){
 const r=await rig(),before=r.pane.commits;await r[k]();const view=keys(r.pane);
 const captured={pass:!view.includes(id)&&view.length===1&&view[0]===other&&r.pane.commits>before,
 commitsAfterOwnerRelease:r.pane.commits-before,removedEntryStillRendered:view.includes(id),otherEntryStillRendered:view.includes(other),
 underlyingRegistryNoLongerHasEntry:!r.win.__yunshuDockRegistry.has(id)};
 values[k]=captured;await r[k==='quitTask'?'quitMemory':'quitTask']();r.finish();}
 const r=await rig(),before=r.pane.commits;const newer=await r.owner('tasks');
 assert(r.pane.commits>before);const beforeOld=r.pane.commits;await r.quitTask();
 const survived=keys(r.pane).includes(task);const beforeNew=r.pane.commits;await newer();const after=keys(r.pane);
 values.sameKeyReplacement={pass:survived&&!after.includes(task)&&after.includes(memory)&&r.pane.commits>beforeNew,
 visibleAfterOldReleased:survived,visibleAfterNewReleased:after.includes(task),oldReleaseCommitted:beforeOld!==beforeNew,
 newReleaseCommits:r.pane.commits-beforeNew};await r.quitMemory();r.finish();
 return values;
}
const mode=process.argv[2];assert(!mode||['before','after'].includes(mode));assert(process.argv.length<4);
try{const cases=await check(),passed=Object.values(cases).every(c=>c.pass),record={suite:'dock-reload-live-projection',schema:1,passed,cases,
 sourceSHA256:{desktop:sha(sources.desktop),united:sha(sources.united)},testSHA256:sha(fs.readFileSync(fileURLToPath(import.meta.url))),
 witness:'actual-DockEntry-rendered-nav-with-state-triggered-commits',forcedDrawsAfterMount:0,environmentNotificationsAfterMount:0,liveHost:false};
 if(mode){assert.equal(passed,mode==='after');for(const k of Object.keys(sources))assert.equal(sha(fs.readFileSync(src(k))),sha(sources[k]));
 const folder=path.join(root,'evidence/v3-m1-dock-reload-20261127');fs.mkdirSync(folder,{recursive:true});assert.equal(fs.realpathSync.native(folder),folder);
 const f=path.join(folder,mode+'.json'),raw=JSON.stringify(record,null,2)+'\n';if(fs.existsSync(f))assert.equal(fs.readFileSync(f,'utf8'),raw);else fs.writeFileSync(f,raw,{flag:'wx'});}
 console.log(JSON.stringify(record));if(!passed)process.exitCode=1;
}catch(e){console.error(JSON.stringify({error:'harness-or-contract-failed',lines:[...String(e.stack).matchAll(/check_dock_reload_projection[.]mjs:(\d+)/gu)].map(m=>Number(m[1])).slice(0,4)}));process.exitCode=2;}
