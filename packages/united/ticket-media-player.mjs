// Renderer-only. RPC ownership/authorization remains with the original chat's host.
// A URL is never accepted as input. The only playable URL is minted from verified bytes below.
export const TICKET_MEDIA_MAX_BYTES = 8 * 1024 * 1024;
const FIELDS = ['sessionId','ticketId','revision','artifactId','sha256','mime'];
const ids = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}$/;
const formats = new Map([['audio/wav','audio'],['video/mp4','video']]);
const problemText = {
  unavailable:'这一版没有可加载的媒体。', changed:'工件版本已变化，请刷新工单。',
  bytes:'媒体数据不完整，请重新加载。', digest:'媒体摘要与本版工件不一致。',
  format:'文件格式与工单记录不一致。', size:'媒体超过预览大小上限。',
  read:'没有读到这版工件。', timeout:'读取超时，可重新加载。', decode:'浏览器无法解码这版媒体。',
};
const failure = code => Object.assign(new Error(code),{code});
function bindingOf(v) {
  if (!v || typeof v!=='object' || Array.isArray(v) ||
      Object.keys(v).some(k=>!FIELDS.includes(k)) || FIELDS.some(k=>!Object.hasOwn(v,k))) return null;
  const {sessionId,ticketId,revision,artifactId,sha256,mime}=v;
  if (![sessionId,ticketId,revision,artifactId].every(s=>typeof s==='string' && ids.test(s)) ||
      typeof sha256!=='string' || !/^[a-f0-9]{64}$/.test(sha256) || !formats.has(mime)) return null;
  return Object.freeze({sessionId,ticketId,revision,artifactId,sha256,mime});
}
const keyOf=b=>b?JSON.stringify(FIELDS.map(k=>b[k])):'';
const state=(phase,b,extra={})=>Object.freeze({phase,kind:b?formats.get(b.mime):null,...extra});

function unpack(reply,b) {
  if (!reply || typeof reply!=='object' || FIELDS.some(k=>!Object.hasOwn(reply,k) || reply[k]!==b[k])) throw failure('changed');
  const {byteLength:n,base64:text}=reply;
  if (!Number.isSafeInteger(n) || n<12) throw failure('bytes');
  if (n>TICKET_MEDIA_MAX_BYTES) throw failure('size');
  if (typeof text!=='string' || text.length!==Math.ceil(n/3)*4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw failure('bytes');
  let binary;
  try {binary=globalThis.atob(text);} catch {throw failure('bytes');}
  if (binary.length!==n || globalThis.btoa(binary)!==text) throw failure('bytes');
  const bytes=new Uint8Array(n);
  for (let i=0;i<n;++i) bytes[i]=binary.charCodeAt(i);
  if (b.mime==='audio/wav') {
    if (binary.slice(0,4)!=='RIFF' || binary.slice(8,12)!=='WAVE') throw failure('format');
  } else {
    const ftyp=new DataView(bytes.buffer).getUint32(0);
    if (binary.slice(4,8)!=='ftyp' || ftyp<16 || ftyp>n) throw failure('format');
  }
  return bytes;
}
async function interruptible(work, signal) {
  let stop;
  const aborted=new Promise((_,reject)=>{stop=()=>reject(failure('cancelled'));signal.addEventListener('abort',stop,{once:true});});
  const finished=Promise.race([aborted,work]);
  try { if(signal.aborted)stop();return await finished; }
  finally { signal.removeEventListener('abort',stop); }
}

export function createTicketMediaController({readMedia,onChange=()=>{}}) {
  if (typeof readMedia!=='function') throw new TypeError('readMedia is required');
  let binding=null,snapshot=state('unavailable',null),url=null,attempt=null,closed=false;
  const emit=s=>{snapshot=s;onChange(s);};
  const drop=()=>{
    const run=attempt;attempt=null;
    if(run){clearTimeout(run.timer);run.controller.abort();}
    if(url){const prior=url;url=null;URL.revokeObjectURL(prior);}
  };
  return {
    get snapshot(){return snapshot;},
    setBinding(value){
      if(closed)return;
      const next=bindingOf(value);
      if(keyOf(next)===keyOf(binding))return;
      drop();binding=next;emit(state(binding?'idle':'unavailable',binding));
    },
    clear(){if(closed)return;drop();emit(state(binding?'idle':'unavailable',binding));},
    async load(){
      if(closed || !binding || attempt || url)return false;
      const b=binding,run={controller:new AbortController(),timer:null};
      attempt=run;
      const current=()=>!closed && attempt===run && binding===b && !run.controller.signal.aborted;
      run.timer=setTimeout(()=>{
        if(current()){drop();emit(state('error',b,{error:'timeout'}));}
      },20000);
      try{
        emit(state('loading',b));
        if(!current())return false;
        const reply=await interruptible(readMedia(b,{signal:run.controller.signal}),run.controller.signal);
        if(!current())return false;
        const bytes=unpack(reply,b);
        const raw=await globalThis.crypto.subtle.digest('SHA-256',bytes);
        if(!current())return false;
        const digest=Array.from(new Uint8Array(raw),c=>c.toString(16).padStart(2,'0')).join('');
        if(digest!==b.sha256)throw failure('digest');
        url=URL.createObjectURL(new Blob([bytes],{type:b.mime}));
        clearTimeout(run.timer);attempt=null;
        emit(state('ready',b,{url,byteLength:bytes.byteLength}));
        return true;
      }catch(e){
        if(!current())return false;
        drop();emit(state('error',b,{error:Object.hasOwn(problemText,e?.code)?e.code:'read'}));
        return false;
      }
    },
    decodeError(expectedURL){
      if(!closed && url && expectedURL===url){drop();emit(state('error',binding,{error:'decode'}));}
    },
    dispose(){if(closed)return;closed=true;drop();binding=null;snapshot=state('unavailable',null);}
  };
}

export function createTicketMediaPlayer(React) {
  const h=React.createElement;
  function Player({binding,readMedia}) {
    const rpc=React.useRef(readMedia), live=React.useRef(null), node=React.useRef(null);
    const [view,setView]=React.useState(()=>state('idle',binding));
    const detach=React.useCallback(next=>{
      const old=node.current;node.current=next;
      if(old && old!==next){old.pause();old.removeAttribute('src');old.load();}
    },[]);
    React.useLayoutEffect(()=>{rpc.current=readMedia;},[readMedia]);
    React.useLayoutEffect(()=>{
      const c=createTicketMediaController({readMedia:(b,opts)=>rpc.current(b,opts),onChange:setView});
      live.current=c;c.setBinding(binding);
      return ()=>{live.current=null;try{detach(null);}finally{c.dispose();}};
    },[]); // The outer element key contains the entire immutable binding (including session + revision).
    const audio=binding.mime==='audio/wav', label=audio?'旁白试听':'成片预览';
    if(view.phase==='ready'){
      return h('div',{className:'yunshu-ticket-media'},
        h(view.kind,{src:view.url,controls:true,autoPlay:false,preload:'metadata',playsInline:true,ref:detach,
          'aria-label':label,onError:()=>live.current?.decodeError(view.url),
          style:{maxWidth:'100%',width:'100%',...(audio?{}:{maxHeight:'48vh'})}}),
        h('button',{type:'button',onClick:()=>live.current?.clear()},'收起'+(audio?'试听':'预览')));
    }
    return h('div',{className:'yunshu-ticket-media'},
      view.phase==='error'?h('span',{role:'status'},problemText[view.error]||problemText.read):null,
      h('button',{type:'button',onClick:()=>view.phase==='loading'?live.current?.clear():void live.current?.load()},
        view.phase==='loading'?'取消加载':(view.phase==='error'?'重新加载':'加载')+label));
  }
  return function TicketMediaPlayer({binding,readMedia}){
    const b=bindingOf(binding);
    if(!b || typeof readMedia!=='function')return null;
    return h(Player,{key:keyOf(b),binding:b,readMedia});
  };
}
