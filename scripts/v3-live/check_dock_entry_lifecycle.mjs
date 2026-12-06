// Regression against both shipped factory sources in this checkout, not historical packages.
// No filesystem writes, real host, browser, network or RPC. Invocation: node <this-file>
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import vm from 'node:vm';
const source=k=>readFileSync(new URL('../../packages/'+k+'/client.js',import.meta.url),'utf8');
const desktop=source('desktop'),united=source('united'),sha=s=>createHash('sha256').update(s).digest('hex');
const tick=()=>new Promise(done=>setImmediate(done)),key='panel/united-board',neighbor='more/fixture-neighbor';
const neighborEntry={id:'fixture-neighbor',group:'more',label:'fixture',render:()=>null};
const fnames=x=>Array.from(x,c=>c.type.name);
function make(){
 const regs=new Map(),err=[],styles=new Set(),view=new EventTarget();
 view.__ModuleLoader__={load({id,factory}){assert(!regs.has(id));regs.set(id,factory);}};
 const react={Fragment:Symbol('fragment'),createElement:(type,props,...children)=>({type,props:props??{},children}),
 useState:v=>[typeof v==='function'?v():v,()=>{}],useEffect(){},useLayoutEffect(){}};
 const host=vm.createContext({window:view,Event,CustomEvent,AbortController,document:Object.assign(new EventTarget(),{
 hidden:false,head:{append(s){styles.add(s);}},createElement(){const s={remove(){styles.delete(s);}};return s;}}),
 setTimeout,clearTimeout,setInterval,clearInterval,queueMicrotask,console:{error:()=>err.push('factory'),warn(){},log(){}}});
 vm.runInContext(desktop,host,{timeout:4000});vm.runInContext(united,host,{timeout:4000});
 function req(k){assert(['react','react-dom','zod'].includes(k));return k==='react'?react:k==='react-dom'?{}:{z:{any:()=>({})}};}
 const dock=()=>{regs.get('@yunshu/dsh-dock')(req);assert.equal(typeof view.__yunshuDock?.register,'function');};
 const registry=()=>view.__yunshuDockRegistry;
 function addNeighbor(){if(view.__yunshuDock?.register)view.__yunshuDock.register(neighborEntry);
 else (view.__yunshuDockQueue??=[]).push(neighborEntry);}
 function keepNeighbor(){assert.equal(registry().get(neighbor)?.render,neighborEntry.render);}
 async function owner(){
 // Typed slots are tracked per plugin scope: host registration here is a boundary double,
 // while both factories, queue drain, normalized registry, entry and disposal bodies are real.
 const initial=[],inner=[],slots=[],mounts=[],rpc=[];
 const effect=(list,f)=>{const off=f();if(off)list.push(off);};
 const child={effect:f=>effect(inner,f),slots:{inject:(k,f)=>{assert.equal(k,'conversation.chat.turnTail');return f();},
 register:(spec,render)=>{slots.push({name:spec.name,id:spec.id,render});}},
 remote:{yunshuUnited:{request:()=>{rpc.push(1);throw Error('unexpected-rpc');}}}};
 const ctx={effect:f=>effect(initial,f),remote:{$mount:async info=>{mounts.push(info);return ()=>{};}},
 inject:(_names,f)=>{f(child);return {dispose(){for(const off of [...inner].reverse())off();}};}};
 regs.get('@yunshu/dsh-united')(req).apply(ctx);await tick();assert.equal(err.length,0);assert.equal(mounts.length,1);
 assert.deepEqual(slots.map(s=>[s.name,s.id]),[['conversation.chat.turnTail','@yunshu/dsh-united/choice-receipt']]);
 const tail=slots[0].render,id='1'.repeat(32), prompt='云舒选择 '+id+' 1';
 const project=(t,p,status='closed')=>tail({sessionId:'fixture-original',turn:{turn:t,status},useProjection:k=>{assert.equal(k,'turnOutline');return [{turn:2,seq:23,prompt:p}];}});
 for(const args of [[2,'一般消息'],[1,prompt],[2,prompt,'open']])assert.equal(project(...args),null);
 assert.deepEqual(fnames(project(2,prompt).children),['ChoiceReceiptButton','OriginalTicketMedia']);
 assert.equal(project(2,'云舒成品 '+id+' 满意').type.name,'FinalOpinionReceipt');assert.equal(rpc.length,0);
 return {async dispose(){for(const off of [...initial].reverse())off();await tick();assert.equal(rpc.length,0);}};
 }
 function visible(){const row=registry().get(key);assert(row&&row.group==='panel'&&row.id==='united-board');const el=row.render({sessionId:'fixture-original'});
 assert.equal(el.props.embedded,true);const wrap=el.type(el.props);assert.equal(wrap.props.className,'ysu-wrap ysu-embedded');
 assert.deepEqual(wrap.children.filter(Boolean).map(c=>c.type.name),['BoardPanel']);return row;}
 function gone(){assert.equal(registry().has(key),false,'stale-dock-entry');keepNeighbor();assert.equal(styles.size,0);}
 return {view,dock,registry,owner,visible,gone,addNeighbor,keepNeighbor,styles};
}
const cases={};
async function test(id,f){try{await f();cases[id]='pass';}catch(e){
 const line=String(e.stack).match(/check_dock_entry_lifecycle[.]mjs:(\d+)/u)?.[1];
 cases[id]='fail'+(line?'@'+line:'');}}
for(const order of ['dock-first','panel-first']){
 await test(order+'-normal-dispose',async()=>{const h=make();if(order==='dock-first')h.dock();h.addNeighbor();const a=await h.owner();
 if(order==='panel-first')h.dock();h.visible();await a.dispose();h.gone();await a.dispose();h.gone();});
}
await test('pre-drain-dispose',async()=>{const h=make();h.addNeighbor();const a=await h.owner();await a.dispose();await a.dispose();h.dock();h.gone();});
for(const order of ['dock-first','panel-first','both-queued']){
 await test(order+'-late-old-cleanup',async()=>{const h=make();if(order==='dock-first')h.dock();h.addNeighbor();const a=await h.owner();
 if(order==='panel-first')h.dock();const older=order==='both-queued'?null:h.visible();const b=await h.owner();
 if(order==='both-queued')h.dock();const replacement=h.visible();if(older)assert.notEqual(replacement,older);
 await a.dispose();await a.dispose();assert.equal(h.visible(),replacement);h.keepNeighbor();assert.equal(h.styles.size,1);
 await b.dispose();h.gone();await b.dispose();h.gone();});
}
for(const order of ['dock-first','panel-first']){
 await test(order+'-foreign-owner-preserved',async()=>{const h=make();if(order==='dock-first')h.dock();h.addNeighbor();const a=await h.owner();
 if(order==='panel-first')h.dock();h.visible();const foreign={group:'panel',id:'united-board',render:()=>null};const release=h.view.__yunshuDock.register(foreign);
 await a.dispose();await a.dispose();assert.equal(h.registry().get(key).render,foreign.render);h.keepNeighbor();release();h.gone();});
}
const passed=Object.values(cases).every(v=>v==='pass');
console.log(JSON.stringify({passed,cases,sha256:{desktop:sha(desktop),united:sha(united)},scope:'real-factories-isolated-vm-no-host'}));
if(!passed)process.exitCode=1;
