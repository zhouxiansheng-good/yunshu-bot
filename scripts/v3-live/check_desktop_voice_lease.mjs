// No browser/host/audio device. Run: node scripts/v3-live/check_desktop_voice_lease.mjs [--record-before|--record-after]
import assert from 'node:assert/strict';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
const script=new URL('../../packages/desktop/client.js',import.meta.url),input=readFileSync(script),desktopSHA256=createHash('sha256').update(input).digest('hex');
const KEY='panel/yunshuVoice',NEIGHBOR='more/voice-test-neighbor';
function runtime(){
 const globals=new EventTarget(),factory=new Map(),failed=[],listeners=new Set(),head=new Set(),body=new Set(),roots=new Set(),seen=new Set();
 let rpc=0,mounted=0,remoteOff=0;
 const original=globals.addEventListener.bind(globals),remove=globals.removeEventListener.bind(globals);
 globals.addEventListener=(type,fn,...rest)=>{if(type==='yunshu:dock-session')listeners.add(fn);original(type,fn,...rest);};
 globals.removeEventListener=(type,fn,...rest)=>{if(type==='yunshu:dock-session')listeners.delete(fn);remove(type,fn,...rest);};
 globals.__ModuleLoader__={load({id,factory:module}){assert.equal(typeof module,'function');assert(!factory.has(id));factory.set(id,module);}};
 const document=Object.assign(new EventTarget(),{head:{append(...nodes){for(const n of nodes)head.add(n);}},
   body:{append(...nodes){for(const n of nodes)body.add(n);}},createElement(tag){return {tag,style:{},remove(){head.delete(this);body.delete(this);}};}});
 const React={createElement:(type,props,...children)=>({type,props,children}),Fragment:Symbol('fragment')};
 const reactClient={createRoot(container){assert(body.has(container));const item={count:0,last:null,
   render(el){assert(roots.has(item));assert.equal(el.type.name,'VoiceView');item.last=el.props.sessionId;item.count++;},
   unmount(){assert(roots.delete(item));}};roots.add(item);return item;}};
 function req(k){if(k==='react')return React;if(k==='react-dom')return {};if(k==='react-dom/client')return reactClient;
   if(k==='zod')return {z:{custom:()=>({}),json:()=>({}),string:()=>({})}};throw Error('unexpected dependency '+k);}
 const context=vm.createContext({window:globals,document,Event,CustomEvent,AbortController,
   setTimeout(){throw Error('unexpected timer');},setInterval(){throw Error('unexpected timer');},clearTimeout(){},clearInterval(){},
   console:{warn(){},log(){},error(){failed.push('factory-error');}}});
 vm.runInContext(input.toString(),context,{timeout:3500,filename:'desktop/client.js'});
 function dock(){factory.get('@yunshu/dsh-dock')(req);assert.equal(typeof globals.__yunshuDock?.register,'function');}
 const voice=factory.get('@yunshu/dsh-desktop/internal-voice');assert.equal(typeof voice,'function');
 const neighbor={group:'more',id:'voice-test-neighbor',label:'neighbor',render(){return 'outside';}};
 function seed(){if(globals.__yunshuDock)globals.__yunshuDock.register(neighbor);else (globals.__yunshuDockQueue??=[]).push(neighbor);}
 const entry=()=>globals.__yunshuDockRegistry?.get(KEY);
 function checkNeighbor(){assert.equal(globals.__yunshuDockRegistry?.get(NEIGHBOR)?.render,neighbor.render);}
 function callEvent(id){globals.dispatchEvent(new CustomEvent('yunshu:dock-session',{detail:{sessionId:id,locked:true}}));}
 async function owner(){
   // Full factory and its real mountVoiceClient/cleanup are used. Only host dependencies are doubles:
   // effects belong to this exact injected scope and the synthetic ReactDOM root never executes device effects.
   const pre=new Set(roots),outer=[],inner=[];let disposed=false,disposedUI=false,disposedRemote=false;
   const effect=list=>f=>{const off=f();if(off)list.push(off);};
   const child={effect:effect(inner),remote:{yunshuVoice:{async request(){rpc++;throw Error('business RPC unexpectedly called');}}},slots:{}};
   const ctx={effect:effect(outer),remote:{async $mount(spec){assert.equal(spec.package,'@yunshu/dsh-voice');
      assert.equal(spec.descriptors.length,1);assert.equal(spec.descriptors[0].namespace,'yunshuVoice');mounted++;
      return async()=>{assert(!disposedRemote);disposedRemote=true;remoteOff++;};}},
     inject(keys,f){assert.deepEqual(Array.from(keys),['remote.yunshuVoice','slots']);f(child);
       return {async dispose(){assert(!disposedUI);disposedUI=true;for(const off of inner.reverse())await off();}};}};
   const plugin=voice(req);assert.deepEqual(Array.from(plugin.inject),['remote','slots']);
   const off=await plugin.apply(ctx);assert.equal(typeof off,'function');
   const own=[...roots].filter(i=>!pre.has(i));assert.equal(own.length,1);assert.equal(own[0].count,1);seen.add(own[0]);
   return {root:own[0],async dispose(){if(disposed)return;disposed=true;await off();for(const dispose of outer.reverse())await dispose();}};
 }
 function owned(n){return head.size===n&&body.size===2*n&&roots.size===n&&listeners.size===n&&mounted-remoteOff===n;}
 function clean(){return owned(0)&&rpc===0&&failed.length===0;}
 async function personaOwner(){
   const f=factory.get('@yunshu/dsh-desktop/internal-persona'),efs=[],outer=[];let remoteDone=false,closed=false;
   const source=()=>{rpc++;throw Error('cross-feature RPC unexpectedly called');};
   const off=await f(req).apply({effect:fn=>{const d=fn();if(d)outer.push(d);},remote:{async $mount(v){
     assert.equal(v.package,'@yunshu/dsh-persona');assert.equal(v.descriptors[0].namespace,'yunshuPersona');
     return async()=>{assert(!remoteDone);remoteDone=true;};}},inject(names,fn){
     assert.deepEqual(Array.from(names),['remote.yunshuPersona','slots']);fn({slots:{},remote:{yunshuPersona:{request:source}},
       effect:fn=>{const d=fn();if(d)efs.push(d);}});return {async dispose(){for(const d of efs.reverse())await d();}};}});
   return async()=>{if(closed)return;closed=true;await off();for(const d of outer.reverse())await d();assert(remoteDone);};
 }
 return {globals,seed,dock,owner,personaOwner,entry,checkNeighbor,callEvent,owned,clean};
}
const records={};
async function run(label,order,scenario){
 const x=runtime(),checks={};if(order==='direct')x.dock();x.seed();const a=await x.owner();
 assert(x.owned(1));x.callEvent('synthetic-a');assert.equal(a.root.last,'synthetic-a');
 if(scenario==='early'){
   const before=a.root.count;await a.dispose();await a.dispose();checks.pendingVoiceGone=!(x.globals.__yunshuDockQueue??[]).some(e=>e.id==='yunshuVoice');
   x.dock();x.callEvent('synthetic-after');checks.noDetachedRenders=a.root.count===before;checks.noVoiceAfterDrain=!x.entry();
 }else{
   if(order==='queued')x.dock();x.checkNeighbor();
   const v=x.entry();assert.equal(v?.label,'语音');assert.equal(typeof v.render,'function');
   const el=v.render({sessionId:'synthetic-open',locked:true});assert.equal(el.type,'div');
   const sub=el.children.find(k=>typeof k?.type==='function');assert.equal(sub.props.sessionId,'synthetic-open');assert.equal(sub.props.locked,true);
   if(scenario==='replace'){
     const b=await x.owner(),cur=x.entry();assert(cur!==v&&cur.render!==v.render);await a.dispose();await a.dispose();
     checks.replacementSurvives=x.entry()===cur;checks.secondScopeIntact=x.owned(1);const prev=a.root.count;x.callEvent('synthetic-b');
     checks.noDetachedRenders=a.root.count===prev&&b.root.last==='synthetic-b';await b.dispose();checks.voiceAfterBothGone=!x.entry();
   }else if(scenario==='foreign'){
     const foreign={id:'yunshuVoice',group:'panel',render:()=>null};const off=x.globals.__yunshuDock.register(foreign);
     await a.dispose();await a.dispose();checks.foreignSurvives=x.entry()?.render===foreign.render;
     off();checks.noVoiceAfterForeignRelease=!x.entry();
   }else{
     const prev=a.root.count;await a.dispose();await a.dispose();x.callEvent('synthetic-after');
     checks.noDetachedRenders=a.root.count===prev;checks.voiceAfterOwnerGone=!x.entry();
   }
 }
 x.checkNeighbor();checks.neighborPreserved=true;checks.listenersNodesRootsRemoteClean=x.clean();
 records[label]={pass:Object.values(checks).every(Boolean),checks};
}
const mode=process.argv[2];const mixed=mode?.includes('mixed')??false;
assert(process.argv.length<=3&&(!mode||['--record-before','--record-after','--record-mixed-before','--record-mixed-after','--mixed'].includes(mode)));
if(mixed){
  for(const order of ['direct','queued'])for(const close of ['voice','persona']){
    const x=runtime(),checks={};if(order==='direct')x.dock();x.seed();const voice=await x.owner(),delPersona=await x.personaOwner();
    if(order==='queued')x.dock();x.checkNeighbor();
    const reg=x.globals.__yunshuDockRegistry,ks=['panel/yunshuPersona/persona','panel/yunshuPersona/media'];
    const entry=x.entry(),pe=ks.map(k=>reg.get(k));assert(entry&&pe.every(p=>typeof p?.render==='function'));
    if(close==='voice'){await voice.dispose();checks.otherOwnersUnchanged=ks.every((k,i)=>reg.get(k)===pe[i]);
      checks.disposedOwnerReleased=!x.entry();await delPersona();}
    else{await delPersona();checks.otherOwnersUnchanged=x.entry()===entry;const renders=voice.root.count;x.callEvent('mixed-voice');
      checks.otherOwnerCanStillRender=voice.root.count===renders+1&&voice.root.last==='mixed-voice';
      checks.disposedOwnerReleased=ks.every(k=>!reg.has(k));await voice.dispose();}
    checks.allOwnKeysGone=!x.entry()&&ks.every(k=>!reg.has(k));x.checkNeighbor();
    checks.neighborPreserved=true;checks.listenersNodesRootsRemoteClean=x.clean();
    records[order+'-remove-'+close]={pass:Object.values(checks).every(Boolean),checks};
  }
}else{
  for(const order of ['direct','queued'])for(const scenario of ['teardown','replace','foreign'])await run(order+'-'+scenario,order,scenario);
  await run('queued-owner-disposed-before-drain','queued','early');
}
const report={scope:'actual desktop classic script, dock and internal-voice mount/teardown'+(mixed?' and real internal-persona':'')+'; synthetic owned DOM/React/remote; no device, browser, RPC, audio, or host',
  passed:Object.values(records).every(r=>r.pass),passedCount:Object.values(records).filter(r=>r.pass).length,total:Object.keys(records).length,
  desktopSHA256,records};
if(mode?.startsWith('--record-')){
 const phase=mode.endsWith('before')?'before':'after';assert.equal(report.passed,phase==='after','unexpected test phase');
 assert(Object.values(records).every(r=>r.checks.neighborPreserved&&r.checks.listenersNodesRootsRemoteClean));
 const out=new URL('../../evidence/v3-m1-feature-leases-20261127/',import.meta.url);mkdirSync(fileURLToPath(out),{recursive:true});
 writeFileSync(new URL((mixed?'voice-persona.':'voice.')+phase+'.json',out),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
}
console.log(JSON.stringify(report));if(!report.passed)process.exitCode=1;
