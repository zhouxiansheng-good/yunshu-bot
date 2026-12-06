// Full current desktop bundle, real section factories and real dock, isolated SDK boundary.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const root=fileURLToPath(new URL('../../',import.meta.url)),src=path.join(root,'packages/desktop/client.js');
const bytes=fs.readFileSync(src),sha=b=>createHash('sha256').update(b).digest('hex');
const keys={memory:['panel/yunshuMemory/memory','more/yunshu-workspace-services'],
 persona:['panel/yunshuPersona/persona','panel/yunshuPersona/media']};
const ids={memory:['memory','yunshu-workspace-services'],persona:['persona','media']};
const names={memory:['MemoryView','WorkspaceServicesView'],persona:['PersonaView','MediaView']};
const ns=k=>k==='memory'?'yunshuMemory':'yunshuPersona';
function make(){
 const factories=new Map(),errors=[],styles=new Set(),calls=[];
 const win=Object.assign(new EventTarget(),{__ModuleLoader__:{load({id,factory}){assert(!factories.has(id));factories.set(id,factory);}}});
 const document=Object.assign(new EventTarget(),{hidden:false,head:{append:s=>styles.add(s)},createElement(){const s={remove:()=>styles.delete(s)};return s;}});
 const sandbox=vm.createContext({window:win,document,Event,CustomEvent,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,
 console:{error(){errors.push('factory');},warn(){},log(){}}});
 vm.runInContext(bytes.toString('utf8'),sandbox,{timeout:3500});
 const req=k=>{if(k==='react')return {createElement:(type,props,...children)=>({type,props,children})};
 if(k==='zod')return {z:{custom:()=>({}),string:()=>({})}};
 assert.equal(k,'react-dom');return {};};
 const hub=()=>vm.runInContext("globalThis[Symbol.for('@yunshu/unified-panel/v1')]",sandbox).snapshot();
 const dock=()=>{factories.get('@yunshu/dsh-dock')(req);assert.equal(win.__yunshuDock.version,2);};
 function neighbor(){const other={group:'panel',id:'fixture-other',render:()=>null};
 if(win.__yunshuDock)win.__yunshuDock.register(other);else (win.__yunshuDockQueue??=[]).push(other);
 return ()=>assert.equal(win.__yunshuDockRegistry.get('panel/fixture-other')?.render,other.render);}
 async function mount(kind){
 const n=ns(kind),effects=[];let remoteReleased=false,scopeReleased=false,localCall=null;
 const child={effect:f=>{const off=f();if(off)effects.push(off);},remote:{[n]:{request(){calls.push(n);throw Error('unexpected RPC');}}},
 slots:{inject(){throw Error('unexpected slot');},register(){throw Error('unexpected slot');}}};
 const ctx={remote:{$mount:async info=>{assert.equal(info.package,'@yunshu/dsh-'+kind);return ()=>{remoteReleased=true;};}},
 inject:(deps,f)=>{assert.deepEqual(Array.from(deps),['remote.'+n,'slots']);f(child);return {dispose(){if(!scopeReleased){
 scopeReleased=true;for(const off of [...effects].reverse())off();}}};}};
 const dispose=await factories.get('@yunshu/dsh-desktop/internal-'+kind)(req).apply(ctx);assert.equal(typeof dispose,'function');
 const hubRows=Array.from(hub().sections).filter(s=>s.provider===n);assert.deepEqual(hubRows.map(s=>s.id).sort(),[...ids[kind]].sort());
 localCall=hubRows[0].call;assert(hubRows.every(row=>row.call===localCall));
 return {kind,call:localCall, async dispose(){await dispose();assert(remoteReleased&&scopeReleased);}};
 }
 function present(own){for(const [i,key] of keys[own.kind].entries()){
 const entry=win.__yunshuDockRegistry.get(key);assert(entry);const view=entry.render({sessionId:'fixture-session'});
 assert(view.props.embedded===true&&view.props.sessionId==='fixture-session'&&view.props.call===own.call&&view.type.name===names[own.kind][i]);}
 assert(hub().sections.filter(s=>s.provider===ns(own.kind)).every(s=>s.call===own.call));}
 function hubAbsent(k){return hub().sections.every(s=>s.provider!==ns(k));}
 function remaining(kind){return keys[kind].filter(key=>win.__yunshuDockRegistry.has(key)).length;}
 function clean(){assert.equal(calls.length,0);assert.equal(errors.length,0);assert.equal(styles.size,0);}
 return {win,hub,dock,neighbor,mount,present,remaining,hubAbsent,clean,styles};
}
const cases={};
async function runCase(label,fn){try{const observations=await fn();
 cases[label]={pass:Object.entries(observations).every(([k,v])=>!k.endsWith('Remaining')||v===0),...observations};
 }catch(e){const at=String(e.stack).match(/check_desktop_section_leases[.]mjs:(\d+)/u);cases[label]={pass:false,category:'test-or-contract-error',line:Number(at?.[1]??0)};}}
for(const timing of ['direct','late-dock'])for(const first of ['memory','persona']){
 const second=first==='memory'?'persona':'memory';
 await runCase(timing+'-unmount-'+first,async()=>{
 const r=make();if(timing==='direct')r.dock();const neighbor=r.neighbor(),a=await r.mount(first),b=await r.mount(second);
 if(timing==='late-dock')r.dock();r.present(a);r.present(b);neighbor();
 await a.dispose();assert(r.hubAbsent(first));r.present(b);assert.equal(r.styles.size,1);neighbor();
 const ownRemaining=r.remaining(first);await b.dispose();assert(r.hubAbsent(second));neighbor();r.clean();
 return {ownRemaining,otherRemaining:r.remaining(second),otherOwnerIntact:true,hubReleased:true};});
 await runCase(timing+'-hmr-'+first,async()=>{
 const r=make();if(timing==='direct')r.dock();const neighbor=r.neighbor(),a=await r.mount(first),other=await r.mount(second),newer=await r.mount(first);
 assert.notEqual(a.call,newer.call);if(timing==='late-dock')r.dock();r.present(newer);r.present(other);await a.dispose();await a.dispose();
 r.present(newer);r.present(other);neighbor();await newer.dispose();assert(r.hubAbsent(first));r.present(other);
 const ownRemaining=r.remaining(first);await other.dispose();neighbor();r.clean();return {ownRemaining,otherRemaining:r.remaining(second),newOwnerIntact:true};});
}
for(const first of ['memory','persona'])await runCase('cancel-before-dock-'+first,async()=>{
 const r=make(),neighbor=r.neighbor(),second=first==='memory'?'persona':'memory';const a=await r.mount(first),b=await r.mount(second);
 await a.dispose();assert(r.hubAbsent(first));r.dock();r.present(b);neighbor();const ownRemaining=r.remaining(first);
 await b.dispose();neighbor();r.clean();return {ownRemaining,otherRemaining:r.remaining(second),otherOwnerIntact:true};});
const passed=Object.values(cases).every(c=>c.pass),record={schema:1,suite:'desktop-section-owner-leases',sourceSHA256:sha(bytes),
 testSHA256:sha(fs.readFileSync(fileURLToPath(import.meta.url))),scope:'full-bundle-real-dock-real-internal-factories-simulated-sdk',liveHost:false,passed,cases};
const mode=process.argv[2];assert(process.argv.length===2||process.argv.length===3&&['before','after'].includes(mode));
if(mode){assert.equal(passed,mode==='after');assert(!Object.values(cases).some(v=>v.category));assert.equal(sha(fs.readFileSync(src)),record.sourceSHA256);
 const folder=path.join(root,'evidence/v3-m1-feature-leases-20261127');fs.mkdirSync(folder,{recursive:true});assert.equal(fs.realpathSync.native(folder),folder);
 const p=path.join(folder,'sections.'+mode+'.json'),body=JSON.stringify(record,null,2)+'\n';
 if(fs.existsSync(p))assert.equal(fs.readFileSync(p,'utf8'),body);else fs.writeFileSync(p,body,{flag:'wx'});}
console.log(JSON.stringify(record));if(!passed)process.exitCode=1;
