/**
 * 云舒联合体 · 任务台（客户端面板）0.2.0
 *
 * 设计约束（都是踩过的坑）：
 *   1. 不要用 Panel / createPortal —— 嵌套面板会互相判"点外面"，一碰就全关
 *   2. 数据全走 remote 调用，不在客户端读文件
 *   3. 自己刷：任务 4 秒、体检 15 秒，不需要人手动点
 *   4. 面板显示四段：待修 → 后台执行 → 联合体 → 体检明细
 *      待修段是给「我们」看的：每条写清 谁修 + 怎么修，不推给用户
 */
(function () {
  'use strict'

  const NAMESPACE = 'yunshuUnited'

  // BEGIN generated ticket-media-player
  const makeYunshuTicketMediaPlayer = (()=>{
// Renderer-only. RPC ownership/authorization remains with the original chat's host.
// A URL is never accepted as input. The only playable URL is minted from verified bytes below.
const TICKET_MEDIA_MAX_BYTES = 8 * 1024 * 1024;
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

function createTicketMediaController({readMedia,onChange=()=>{}}) {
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

function createTicketMediaPlayer(React) {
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
return createTicketMediaPlayer;
  })();
  // END generated ticket-media-player

  const CSS = `
.ysu-wrap{position:relative;display:inline-flex;align-items:center;gap:6px;font:inherit;color:inherit}
.ysu-btn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 9px;border-radius:8px;
  border:1px solid rgba(127,127,127,.28);background:transparent;color:inherit;font:inherit;font-size:12px;
  cursor:pointer;transition:background .15s ease}
.ysu-btn:hover{background:rgba(127,127,127,.12)}
.ysu-btn[data-hot="1"]{border-color:#9a4a4e}

/* Quiet workspace: one host-derived palette; only the current action gets accent. */
.yb-shell {
  --yb-muted:var(--desk-muted,var(--dsw-alias-label-secondary,GrayText));
  --yb-line:color-mix(in srgb,currentColor 14%,transparent);
  --yb-hover:color-mix(in srgb,currentColor 5%,transparent);
  --yb-accent:var(--desk-accent,var(--dsw-alias-brand-primary,Highlight));
  --yb-warn:var(--desk-warn,var(--dsw-alias-state-warn-primary,#96621f));
  --yb-ok:var(--desk-success,var(--dsw-alias-state-success-primary,#4c7962));
  --yb-ease:cubic-bezier(.2,.7,.25,1);
  font-family:inherit;
}
.ysu-embedded>.yb-shell{padding:0;overflow-wrap:anywhere}
.yb-shell .yb-page{min-width:0;max-width:46rem;margin-inline:auto;padding:12px clamp(10px,3%,24px) 24px}
.ysd-panel .yb-shell .yb-page{padding:0;max-width:none}
.yb-shell .yb-head--embedded{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden;margin:0;white-space:nowrap}
.yb-shell .yb-crumb{display:flex;align-items:center;gap:5px;margin-block-end:6px}
.yb-shell .yb-crumb svg{width:12px;height:12px}
.yb-shell .yb-focus-link{background:var(--desk-tint,transparent)}
.yb-shell .yb-state{line-height:1.6;margin-block-end:10px}
.yb-shell .yb-state strong{font-size:14px}
.yb-shell .yb-head{display:flex;flex-wrap:wrap;align-items:end;justify-content:space-between;gap:7px 12px;margin:0 0 13px}
.yb-shell .yb-head h2{font-family:inherit;font-size:16px;font-weight:650;line-height:1.45;margin:0}
.yb-shell .yb-head h2:focus{outline:none}
.yb-shell :is(.yb-state p,.yb-note){margin:4px 0 0;color:var(--yb-muted);font-size:12px;line-height:1.65}
.yb-shell .yb-focus-badge{display:inline-flex;align-items:center;justify-self:start;padding:2px 6px;border-radius:5px;background:color-mix(in srgb,var(--yb-warn) 11%,transparent);color:var(--yb-warn);font-size:11px}
.yb-shell .yb-health-note{display:inline-flex;align-items:center;gap:6px;color:var(--yb-muted);font-size:11px;line-height:1.45}
.yb-shell .yb-health-note::before,.yb-shell .yb-meta[data-alert="true"]::before{
  content:'';display:inline-block;inline-size:6px;block-size:6px;border-radius:50%;background:currentColor;flex:none
}
.yb-shell .yb-health-note[data-tone="okay"]::before{background:var(--yb-ok)}
.yb-shell .yb-health-note[data-tone="warn"],.yb-shell .yb-meta[data-alert="true"]{color:var(--yb-warn)}
.yb-shell .yb-ledger{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));margin:14px 0 0;padding:8px 0;
  border-block-end:1px solid var(--yb-line)}
.yb-shell .yb-ledger>div{display:flex;flex-wrap:wrap;align-items:baseline;gap:1px 8px;padding-inline:4px}
.yb-shell .yb-ledger dt{font-size:12px;color:var(--yb-muted)}
.yb-shell .yb-ledger dd{order:-1;font-size:16px;line-height:1.15;font-weight:620;font-variant-numeric:tabular-nums;margin:0}
.yb-shell .yb-ledger [data-alert="true"] dd{color:var(--yb-warn)}
.yb-shell .yb-pocket-empty{display:flex;align-items:baseline;flex-wrap:wrap;gap:3px 12px;
  margin:0 0 10px;padding:3px 4px 12px;border-block-end:1px solid var(--yb-line)}
.yb-shell .yb-pocket-empty p{flex:1 1 auto;min-width:0;font:inherit;font-size:13px;line-height:1.65;margin:0;text-wrap:pretty;color:var(--yb-muted)}
.yb-shell.yb-shell button.yb-return-chat{display:inline-block;border:0;background:transparent;color:var(--yb-accent);
  font:inherit;font-size:12px;min-height:28px;padding:3px 4px;cursor:pointer;text-underline-offset:3px}
.yb-shell .yb-return-chat:is(:hover,:focus-visible){text-decoration:underline}
.yb-shell .yb-return-chat:focus-visible{outline:2px solid var(--yb-accent);outline-offset:1px;border-radius:3px}
.yb-shell .yb-stack{display:grid;gap:0}
.yb-shell .yb-pocket-nav{margin-top:8px}
.yb-shell .yb-pocket-tools{border-top:1px solid var(--yb-line);padding:2px 0}
.yb-shell .yb-pocket-tools>summary{display:flex;align-items:center;gap:9px;min-height:36px;padding:1px 10px;
  cursor:pointer;list-style:none;color:var(--yb-muted);font-size:12px}
.yb-shell .yb-pocket-tools>summary::-webkit-details-marker{display:none}
.yb-shell .yb-pocket-tools>summary::before{content:'›';display:inline-grid;place-items:center;inline-size:26px;font:16px/1 sans-serif}
.yb-shell .yb-pocket-tools[open]>summary::before{transform:rotate(90deg)}
.yb-shell .yb-pocket-tools>summary:focus-visible{outline:2px solid var(--yb-accent);outline-offset:-2px;border-radius:5px}
.yb-shell .yb-pocket-tools .yb-entry{min-height:38px}
.yb-shell .yb-pocket-choice{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:3px 10px;padding:6px 4px 0}
.yb-shell .yb-pocket-choice>div{flex:1 1 13em;min-width:0}
.yb-shell .yb-pocket-choice ol{margin:5px 0;padding-inline-start:1.5em;font-size:13px;line-height:1.65}
.yb-shell .yb-pocket-choice p{margin:0;color:var(--yb-muted);font-size:13px;line-height:1.6}
.yb-shell .yb-stack button+button{border-block-start:1px solid var(--yb-line)}
.yb-shell .yb-stack button.yb-entry[data-primary="true"]{background:transparent}
/* The perforation is decorative: the whole ticket, including the stub, is one target. */
.yb-shell .yb-docket{
  --docket-ink:var(--desk-ink,light-dark(#2f291f,#f2e9db));--docket-sub:var(--desk-muted,light-dark(#685c4c,#c0b4a2));
  --docket-state:var(--desk-warn,light-dark(#90501d,#e4ad75));
  --docket-edge:light-dark(#d9c7a9,#61513f);--docket-fold:light-dark(#e8dcc7,#473c2e);
  --docket-paper:radial-gradient(ellipse at 4% 0%,light-dark(#fffdf5,#443728),transparent 70%),
    linear-gradient(110deg,light-dark(#faf6ed,#342b22),light-dark(#efe6d6,#29241e));
  position:relative;isolation:isolate;display:grid;grid-template-columns:minmax(0,1fr) auto;
  min-width:0;border:1px solid var(--docket-edge);border-radius:11px;
  text-align:start;color:var(--docket-ink);background:var(--docket-paper);
  box-shadow:var(--ys-sheet-rim,inset 0 1px 0 light-dark(#fff9,#fff1)),var(--ys-sheet-shadow,0 2px 5px light-dark(#4b35290b,#0003));
}
.yb-shell .yb-docket::before{
  content:'';position:absolute;inset:0;border-radius:inherit;pointer-events:none;z-index:-1;opacity:.15;
  background:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='156' height='108'%3E%3Cfilter id='f'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.21 .65' numOctaves='3' seed='22' stitchTiles='stitch'/%3E%3CfeColorMatrix type='matrix' values='0 0 0 0 .53 0 0 0 0 .42 0 0 0 0 .29 0 0 1 0 0'/%3E%3C/filter%3E%3Crect width='156' height='108' opacity='.62' filter='url(%23f)'/%3E%3C/svg%3E");
}
.yb-shell.yb-shell button.yb-focus-link{width:100%;padding:0;cursor:pointer;margin-block:0;background:var(--docket-paper);color:var(--docket-ink)}
.yb-shell.yb-shell button.yb-focus-link:is(:hover,:focus-visible){
  border-color:light-dark(#b79870,#9f805b);
  box-shadow:inset 0 1px 0 light-dark(#fff,#fff2),0 3px 10px light-dark(#4b35291c,#0005);
}
.yb-shell .yb-focus-link:focus-visible{outline:2px solid var(--yb-accent);outline-offset:2px}
.yb-shell .yb-docket-copy{display:grid;align-content:center;gap:4px;min-width:0;padding:13px 15px;overflow-wrap:anywhere}
.yb-shell .yb-docket-title,.yb-shell .ysu-focus .yb-docket h2{
  margin:0;color:inherit;font:var(--ys-weight-emphasis,650) var(--ys-type-title,18px)/1.4 var(--ys-type-paper,"Noto Serif SC","Songti SC","SimSun",serif);overflow-wrap:anywhere;
}
.yb-shell .yb-docket-sub{color:var(--docket-sub);font-size:var(--ys-type-body,12px);line-height:1.5}
.yb-shell .yb-docket-brief{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.yb-shell .yb-page:has(.yt-plans)>.yb-ledger{display:none}
.yb-shell .yb-docket .ysu-phase{display:inline-flex;align-items:center;gap:6px;color:var(--docket-state);font-size:var(--ys-type-caption,11px);font-weight:650}
.yb-shell .yb-docket .ysu-phase:is([data-tone="success"],[data-tone="active"]){color:var(--desk-success,light-dark(#355b48,#a0c6ae))}
.yb-shell .yb-docket .ysu-phase[data-tone="neutral"]{color:var(--docket-sub)}
.yb-shell .yb-ticket-number{color:var(--docket-sub);font:11px/1.35 ui-monospace,monospace;overflow-wrap:anywhere}
.yb-shell .yb-ticket{
  position:relative;display:grid;align-content:center;justify-items:center;gap:4px;min-inline-size:76px;
  padding:8px 9px;border-inline-start:1px dashed var(--docket-edge);border-radius:0 10px 10px 0;
  background:color-mix(in srgb,var(--docket-fold) 38%,transparent);color:var(--docket-sub);
}
.yb-shell .yb-ticket::before,.yb-shell .yb-ticket::after{
  content:'';position:absolute;inset-inline-start:-4px;inline-size:7px;block-size:4px;
  border:1px solid var(--docket-edge);background:var(--desk-paper,Canvas);
}
.yb-shell .yb-ticket::before{inset-block-start:-1px;border-block-start:0;border-radius:0 0 5px 5px}
.yb-shell .yb-ticket::after{inset-block-end:-1px;border-block-end:0;border-radius:5px 5px 0 0}
.yb-shell .yb-focus-link:is(:hover,:focus-visible) .yb-ticket{background:color-mix(in srgb,var(--docket-fold) 80%,transparent)}
.yb-shell .yb-ticket-progress{color:var(--docket-ink);font:var(--ys-weight-emphasis,700) var(--ys-type-section,14px)/1.1 ui-monospace,monospace;font-variant-numeric:tabular-nums;white-space:nowrap}
.yb-shell .yb-ticket-label{font-size:var(--ys-type-caption,11px);line-height:1.3;text-align:center}
@media(max-width:400px){
  .yb-shell .yb-docket-copy{padding:11px 10px}
  .yb-shell .yb-ticket{min-inline-size:62px;padding-inline:6px}
}
@media(prefers-reduced-motion:no-preference){
  .yb-shell button.yb-focus-link{transition:border-color .16s ease-out,box-shadow .16s ease-out}
  .yb-shell .yb-focus-link .yb-ticket{transition:background-color .16s ease-out}
}
@media(forced-colors:active){.yb-shell .yb-docket::before,.yb-shell .yb-ticket::before,.yb-shell .yb-ticket::after{display:none}}
.yb-shell .yb-group{margin:12px 0 3px;padding:0 4px;color:var(--yb-muted);font-size:12px;font-weight:500}
.yb-shell.yb-shell button.yb-entry{box-sizing:border-box;display:grid;grid-template-columns:28px minmax(0,1fr) minmax(0,auto) 13px;
  align-items:center;gap:8px 11px;width:100%;min-height:48px;margin:0;padding:8px 9px;text-align:start;
  color:inherit;background:transparent;border:0;border-radius:8px;box-shadow:none;font:inherit;cursor:pointer}

.yb-shell.yb-shell button.yb-entry:hover{background:var(--yb-hover)}

.yb-shell .yb-entry-icon{display:grid;place-items:center;inline-size:28px;block-size:28px;color:var(--yb-muted)}
.yb-shell .yb-entry[data-primary="true"] .yb-entry-icon{color:var(--yb-accent)}
.yb-shell .yb-entry svg,.yb-shell .yb-back svg{width:16px;height:16px;flex:none}
.yb-shell .yb-label{font-size:14px;line-height:1.45;font-weight:590}
.yb-shell :is(.yb-meta,.yb-chevron){font-size:12px;color:var(--yb-muted)}
.yb-shell .yb-meta{display:flex;justify-content:flex-end;align-items:center;gap:5px;text-align:end;max-inline-size:14rem}
.yb-shell .yb-chevron{display:grid;place-items:center}
.yb-shell .yb-chevron svg{inline-size:13px;block-size:13px}
.yb-shell .yb-back{display:inline-flex;align-items:center;gap:5px;min-height:32px;margin:0 0 9px;
  padding:3px 7px 3px 4px;background:transparent;border:0;border-radius:6px;color:var(--yb-muted);font:inherit;font-size:12px;cursor:pointer}
.yb-shell .yb-back:hover{background:var(--yb-hover);color:inherit}
.yb-shell :is(.yb-entry,.yb-back):focus-visible{outline:2px solid var(--yb-accent);outline-offset:-2px}
.yb-shell .yb-state{padding:12px 14px;margin:0 0 12px;border-radius:8px;background:var(--yb-hover)}
.yb-shell .yb-module-switch{margin-bottom:10px}
.yb-shell .yb-module-pane[hidden]{display:none}
.yb-shell .yb-tool-list{display:grid;gap:5px}.yb-shell .yb-tool-list>div{border:0;margin:0;padding:0}.yb-shell .yb-tool-list .ysu-directory-row{border-radius:8px}
.yb-shell .yb-health-checks{background:var(--desk-card,Canvas);border:1px solid var(--desk-edge,var(--yb-line));border-radius:10px;padding:10px 12px}
.yb-shell .yb-health-top{display:flex;gap:8px;justify-content:space-between;align-items:center;flex-wrap:wrap}
.yb-shell .yb-health-title{color:var(--yb-muted);font-size:14px}
.yb-shell .yb-health-title[data-tone=okay]{color:var(--yb-ok)}
.yb-shell .yb-health-title[data-alert=true]{color:var(--yb-warn)}
.yb-shell .yb-passed{margin-block-start:4px}
.yb-shell .yb-health-checks summary{cursor:pointer;min-height:28px}
@media(prefers-reduced-motion:no-preference){
 .yb-shell .yb-module-pane{animation:yb-detail-reveal .17s cubic-bezier(.22,.61,.36,1) both}
}
@keyframes yb-detail-reveal{from{opacity:.66}to{opacity:1}}
.yb-shell .yb-state small{display:block;font-size:11px;color:var(--yb-muted);margin-block-start:5px}
.yb-shell .yb-note{margin:10px 0 0;padding-inline:4px}
/* Real stage and receipt controls sit inside the same paper folder, on lighter insets. */
.yb-shell .yb-folio{--folio-edge:light-dark(#cbbca0,#4a4335);--folio-inset:var(--ys-sheet-raised,light-dark(#fffdf8,#302b24));margin:0}
.yb-shell .yb-folio-tabs{display:flex;align-items:end;gap:4px;margin:0 0 -1px 5px}
.yb-shell .yb-folio .yb-folio-tabs>button{
  position:relative;z-index:1;padding:6px 12px 5px;min-height:31px;border:1px solid var(--folio-edge);
  border-radius:8px 8px 0 0;background:light-dark(#d5c8b0,#1b1a17);
  color:var(--desk-muted,GrayText);font:inherit;font-size:var(--ys-type-body,12px);cursor:pointer;
}
.yb-shell .yb-folio .yb-folio-tabs>button[aria-pressed="true"]{
  background:light-dark(#e8dfce,#272520);border-bottom-color:transparent;color:inherit;font-weight:650;
}
.yb-shell .yb-execution-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start}
.yb-shell .yb-execution-grid>section{min-width:0;padding:9px;border:1px solid var(--folio-edge);border-radius:7px;background:var(--folio-inset);box-shadow:var(--ys-sheet-rim,0 0 transparent),var(--ys-sheet-shadow,0 2px 4px #37271520)}
.yb-shell .yb-execution-grid h4{margin:0 0 5px;font-size:var(--ys-type-section,13px);font-weight:var(--ys-weight-emphasis,650)}
.yb-shell .yb-execution-grid ul{list-style:none;margin:0;padding:0}
.yb-shell .yb-execution-grid li+li{border-block-start:1px solid var(--folio-edge)}
.yb-shell .yb-execution-grid :is([data-role-id],.yb-event){box-sizing:border-box;width:100%;padding:7px 4px;word-break:break-word}
.yb-shell .yb-execution-grid [data-role-id]{
  display:grid;grid-template-columns:minmax(0,1fr) auto;gap:3px 7px;align-items:center;
  text-align:start;color:inherit;border:0;border-radius:5px;background:none;font:inherit;
}
.yb-shell .yb-execution-grid button[data-role-id]{cursor:pointer}
.yb-shell .yb-execution-grid button[data-role-id]:is(:hover,:focus-visible){background:light-dark(#eadaaf53,#a5896424)}
.yb-shell .yb-execution-grid button[data-role-id]:active{background:light-dark(#e4d1af,#423724)}
.yb-shell .yb-execution-grid .yb-role-copy{display:grid;gap:2px}
.yb-shell .yb-execution-grid .yb-role-copy strong,.yb-shell .yb-event strong{font-size:var(--ys-type-body,12px)}
.yb-shell .yb-execution-grid :is(small,.yb-role-state){font-size:var(--ys-type-caption,11px);color:var(--desk-muted,GrayText)}
.yb-shell .yb-role-state{display:inline-flex;gap:5px;align-items:center}
.yb-shell :is([data-role-state="active"],[data-role-state="fault"],[data-role-state="idle"]) .yb-role-state::before{content:'';inline-size:7px;block-size:7px;border-radius:50%;background:currentColor}
.yb-shell [data-role-state="active"] .yb-role-state{color:var(--desk-success,light-dark(#276349,#99c8aa))}
.yb-shell [data-role-state="fault"] .yb-role-state{color:var(--dsw-alias-state-error-primary,light-dark(#963e43,#e5a3a5))}
.yb-shell [data-role-state="idle"] .yb-role-state{color:light-dark(#785919,#e3c17e)}
.yb-shell .yb-event{display:grid;gap:3px}
.yb-shell .yb-event p{margin:0;font-size:var(--ys-type-body,12px);line-height:1.45}
.yb-shell .yb-handoff{border-block-start:1px solid var(--folio-edge);padding:7px 4px 1px;margin-block-start:4px;overflow-wrap:anywhere}
.yb-shell .yb-handoff p{margin:3px 0 0;font-size:var(--ys-type-body,12px)}
.yb-shell .yb-handoff .ysu-controls{margin-block:5px 0;gap:6px}
.yb-shell .yb-role-config{margin-block:10px;border:1px solid var(--desk-edge,GrayText);border-radius:9px;padding:10px;background:var(--desk-card,Canvas)}
.yb-shell .yb-role-config [data-role-heading]{margin:0 0 8px;font-size:var(--ys-type-section,15px)}
.yb-shell .yb-role-config [data-role-heading]:focus{outline:none}
@container(max-width:490px){.yb-shell .yb-execution-grid{grid-template-columns:minmax(0,1fr)}}
@media(max-width:490px){.yb-shell .yb-execution-grid{grid-template-columns:minmax(0,1fr)}}
.yb-shell .yb-folio>h3{
  display:table;position:relative;margin:0 0 -1px 5px;padding:6px 12px 5px;
  border:1px solid var(--folio-edge);border-bottom-color:light-dark(#ebe1ce,#372f24);border-radius:8px 8px 0 0;
  background:light-dark(#ebe1ce,#372f24);font-size:12px;font-weight:650;
}
.yb-shell .yb-folio-body{
  --ys-folio-base:light-dark(#ddd0b9,#1f1e1a);
  position:relative;isolation:isolate;display:grid;gap:0;padding:11px 13px 13px;
  border:1px solid var(--folio-edge);border-radius:0 10px 10px 10px;
  background:linear-gradient(160deg,light-dark(#e8dfce,#272520),var(--ys-folio-base) 53%,light-dark(#e4d9c6,#24221d));
  box-shadow:inset 0 1px 3px light-dark(#63492218,#0005);
}
.yb-shell .yb-folio-body::before{
  content:'';position:absolute;inset:0;z-index:-1;border-radius:inherit;opacity:.17;pointer-events:none;
  background:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='112' height='115'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.8' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='112' height='115' opacity='.55' filter='url(%23n)'/%3E%3C/svg%3E");
}
.yb-shell .yb-folder-title{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:3px 10px;margin:0 0 12px}
.yb-shell .yb-folio .yb-folder-title h2{margin:0;font:var(--ys-weight-emphasis,650) var(--ys-type-title,16px)/1.35 var(--ys-type-paper,"Noto Serif SC","Songti SC","STSong","SimSun",serif)}
.yb-shell .yb-folder-title>span[role=status]{color:var(--desk-muted,GrayText);font-size:var(--ys-type-caption,12px);white-space:nowrap}
.yb-shell .yb-folder-title>span[data-tone=attention]{color:var(--desk-warn,light-dark(#824917,#ebbe93))}
.yb-shell .yb-folder-title>span[data-tone=success]{color:var(--desk-success,light-dark(#285d46,#a4d0b5))}
.yb-shell .yb-progress-grid{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:12px;align-items:start}
.yb-shell .yb-paper-memo,.yb-shell .yb-paper-steps,.yb-shell .yb-communication-note{
  min-width:0;padding:10px;border:1px solid light-dark(#e3d9c5,#554b3e);border-radius:7px;background:var(--folio-inset);
  box-shadow:var(--ys-sheet-rim,0 0 transparent),var(--ys-sheet-shadow,0 1px 3px light-dark(#52402816,#0002));
}
.yb-shell .yb-paper-memo{position:relative;border-radius:4px;background:var(--ys-memo-raised,light-dark(#fbf6e9,#373024))}
.yb-shell .yb-paper-memo::before{
  content:'';position:absolute;inline-size:58px;block-size:13px;inset-block-start:-7px;inset-inline-start:calc(50% - 29px);
  pointer-events:none;background:light-dark(#fffbedc9,#8e76566b);transform:rotate(-1deg);
  filter:drop-shadow(0 1px 1px light-dark(#51402222,#0007));
  clip-path:polygon(0 8%,100% 0,98% 22%,100% 38%,98% 50%,100% 100%,0 96%,2% 76%,0 55%,2% 33%);
}
.yb-shell .yb-folio .yb-paper-memo h3{margin:2px 0 5px;font-size:var(--ys-type-section,13px);font-weight:var(--ys-weight-emphasis,650);line-height:1.45}
.yb-shell .yb-criteria-list{display:grid;gap:3px;list-style:none;margin:0;padding:0}
.yb-shell .yb-criteria-list>li{min-width:0}
.yb-shell .yb-paper-memo .yb-criteria-list button,.yb-shell .yb-paper-memo button.yb-criterion{
  display:grid;grid-template-columns:12px minmax(0,1fr);gap:5px;align-items:baseline;text-align:start;
  width:100%;min-height:29px;padding:4px;border:0;border-radius:4px;background:light-dark(#f2eddf,#433a2d);
  color:inherit;line-height:1.45;overflow-wrap:anywhere;
}
.yb-shell .yb-criteria-list button>span:first-child,.yb-shell .yb-criterion>span:first-child{color:light-dark(#49705b,#a9c6ab)}
.yb-shell .yb-paper-memo button:is(:hover,:focus-visible),.yb-shell .yb-paper-steps li>button:is(:hover,:focus-visible){
  background:light-dark(#eee5d5,#4b4033);
}
.yb-shell .yb-paper-steps .ysu-track{display:block;margin:0}
.yb-shell .yb-paper-steps .ysu-track li+li{border-top:1px solid light-dark(#eee8de,#494237)}
.yb-shell .yb-paper-steps .ysu-track li>button{min-height:33px;padding:4px 6px;color:inherit}
.yb-shell .yb-paper-steps .ysu-step-state{color:var(--desk-muted,GrayText)}
.yb-shell .yb-paper-steps .ysu-track li>button:is([data-step=current],[data-step=blocked],[data-step=returned]){
  background:light-dark(#f6f1e8,#3d352b);font-weight:550;
}
.yb-shell .yb-paper-steps button:is([data-step=blocked],[data-step=returned]) .ysu-step-state{color:var(--desk-warn,light-dark(#935a26,#e8ba88))}
.yb-shell .yb-folio-body.yb-execution-grid{gap:12px}
.yb-shell .yb-folio-detail{margin-block-start:9px}
.yb-shell .yb-detail-sheet{padding:11px 13px;border:1px solid var(--desk-edge,GrayText);border-radius:8px;background:var(--desk-card,Canvas)}
.yb-shell .yb-detail-sheet h3[tabindex="-1"]:focus{outline:0}
.yb-shell .yb-detail-status{color:var(--desk-muted,GrayText);font-size:var(--ys-type-caption,12px)}
.yb-shell .yb-folio-action{margin-block-start:7px;display:flex;justify-content:flex-end}
.yb-shell .yb-detail-id{position:absolute;clip-path:inset(50%);inline-size:1px;block-size:1px;overflow:hidden}
@container(max-width:465px){.yb-shell .yb-progress-grid{grid-template-columns:minmax(0,1fr)}}
@media(max-width:465px){.yb-shell .yb-progress-grid{grid-template-columns:minmax(0,1fr)}}
.yb-shell .yb-folio .ysu-progress,.yb-shell .yb-folio .ysu-doc-tools{
  margin:0;padding:0;border:1px solid var(--folio-edge);border-radius:7px;background:var(--folio-inset);
}
.yb-shell .yb-folio .ysu-progress>summary,.yb-shell .yb-folio .ysu-doc-tools>button{
  min-height:35px;box-sizing:border-box;padding:8px 10px;
}
.yb-shell .yb-folio .ysu-progress>summary:hover,.yb-shell .yb-folio .ysu-doc-tools>button:hover{
  background:light-dark(#eadaaf53,#a5896424);
}
.yb-shell .yb-folio .ysu-progress>summary:focus-visible,.yb-shell .yb-folio .ysu-doc-tools>button:focus-visible{
  outline:2px solid var(--yb-accent);outline-offset:-2px;
}
.yb-shell .yb-folio .ysu-track{margin:0 7px 6px}
.yb-shell .yb-folio .ysu-progress .ysu-evidence{margin-inline:8px}
.yb-shell .yb-folio .ysu-doc-tools{display:grid;gap:0;grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))}
.yb-shell .yb-folio .ysu-doc-tools>button{border:0;box-shadow:inset 0 0 0 1px transparent}
.yb-shell .yb-folio .ysu-doc-tools>button[aria-expanded="true"]{box-shadow:inset 0 0 0 1px var(--task-accent)}
.yb-shell .ysu-focus .ysu-track li>button{padding:7px 5px;word-break:normal;overflow-wrap:break-word}
.yb-shell .ysu-directory :is(.ysu-directory-heading,.ysu-directory-row){border-radius:6px;padding-inline:6px}
.yb-shell .ysu-directory h3{font-size:13px}
@media(prefers-reduced-motion:no-preference){
  .yb-shell :is(.yb-entry,.yb-back){transition:background-color .14s var(--yb-ease),color .14s var(--yb-ease)}
  .yb-shell .yb-chevron{transition:transform .14s var(--yb-ease)}
  .yb-shell .yb-entry:hover .yb-chevron{transform:translateX(2px)}
}
/* 输入区入口只设置自己的按钮，避免任务台样式影响其他插件。 */
.ysu-wrap button.ysu-chip{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;
  height:28px;padding:0 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 20%,transparent));
  background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1;white-space:nowrap;cursor:pointer;transition:background .15s ease}
.ysu-wrap button.ysu-chip:hover{background:var(--dsw-alias-bg-layer-2,color-mix(in srgb,currentColor 10%,transparent))}
.ysu-wrap button.ysu-chip:disabled{opacity:.45;cursor:default}
.ysu-wrap button.ysu-chip[data-health="warn"]{border-color:var(--dsw-alias-state-warn-primary,#805e29)}
.ysu-wrap button.ysu-chip[data-health="late"]{border-color:var(--dsw-alias-state-error-primary,#9a4a4e)}
.ysu-wrap button.ysu-chip svg{width:14px;height:14px;flex:0 0 auto;opacity:.85}
.ysu-wrap .ysu-chip-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary,#888);flex:0 0 auto}
.ysu-directory{margin:12px 0 4px;padding-block:4px;border-block:1px solid var(--dsw-alias-border-l2,#454545);font:inherit}
.ysu-panel .yt-nav,.ysu-panel .yt-list-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.ysu-panel .yt-nav>span{font-size:12px;color:var(--dsw-alias-label-secondary,GrayText)}
.ysu-panel button.yt-link,.ysu-panel button.yt-list-item{background:transparent;color:inherit;cursor:pointer;text-align:start;font:inherit;border:0}
.ysu-panel button.yt-link{padding:3px 5px;font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}
.ysu-panel button.yt-link:hover,.ysu-panel button.yt-list-item:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12))}
.ysu-panel .yt-list{margin:0;padding:0;list-style:none}
.ysu-panel .yt-list-item{width:100%;display:flex;align-items:center;gap:10px;padding:9px 4px}
.ysu-panel .yt-list li+li{border-top:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22))}
.ysu-panel .yt-list-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:550}
.ysu-panel .yt-list-state{font-size:12px;color:var(--dsw-alias-label-secondary,inherit);text-align:end}
.ysu-panel .yt-list-item[data-current="true"]{box-shadow:inset 2px 0 var(--dsw-alias-brand-primary,#769ad4);padding-inline-start:9px}
.ysu-panel .yt-link:focus-visible,.ysu-panel .yt-list-item:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,Highlight);outline-offset:-2px}
.ysu-panel .yt-nav-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.ysu-panel .yt-plans{
  --plan-ink:var(--desk-ink,light-dark(#302a22,#e8dfcc));
  --plan-muted:var(--desk-muted,light-dark(#6c6252,#bbb1a0));
  --plan-sheet:light-dark(#f9f7f2,#1e1c18);
  --plan-row:light-dark(#fffefa,#25221c);
  --plan-border:light-dark(#ebe6dc,#303026);
  --plan-hold:var(--desk-warn,light-dark(#805716,#dfbc82));
  --plan-run:var(--desk-success,light-dark(#28684f,#a0d6b9));
  min-width:0;padding:12px clamp(9px,2%,14px);border:1px solid var(--plan-border);border-radius:10px;
  background:var(--plan-sheet);color:var(--plan-ink);
}
.ysu-panel .yt-plan-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px 12px;margin-bottom:10px}
.ysu-panel .yt-plan-heading{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;min-width:0}
.ysu-panel .yt-plan-heading h2{margin:0;font:var(--ys-weight-emphasis,650) var(--ys-type-title,19px)/1.4 var(--ys-type-ui,system-ui,sans-serif)}
.ysu-panel .yt-plan-scope,.ysu-panel .yt-plan-clock{font-size:var(--ys-type-caption,11.5px);color:var(--plan-muted);overflow-wrap:anywhere}
.ysu-panel .yt-plan-head-right{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;min-width:0}
.ysu-panel .yt-plan-clock{display:inline-flex;align-items:center;gap:4px}
.ysu-panel .yt-plan-clock svg{inline-size:13px;block-size:13px;flex:none}
.ysu-panel .yt-plan-head-right .yt-link{color:var(--plan-muted);border-radius:5px}
.ysu-panel .yt-plan-group+.yt-plan-group{margin-top:9px}
.ysu-panel .yt-plan-group h3,.ysu-panel .yt-plan-other summary{margin:0 0 4px;font-weight:600;font-size:var(--ys-type-section,11.5px);color:var(--plan-muted)}
.ysu-panel .yt-plan-list{display:grid;gap:4px;margin:0;padding:0;list-style:none}
.ysu-panel .yt-plan-list li{min-width:0}
.ysu-panel button.yt-plan-row{
  box-sizing:border-box;display:grid;grid-template-columns:28px minmax(0,1fr) minmax(62px,auto);
  align-items:center;gap:8px;inline-size:100%;min-block-size:49px;padding:6px 8px;border:1px solid var(--plan-border);
  border-radius:7px;background:var(--plan-row);color:var(--plan-ink);text-align:start;cursor:pointer;
}
.ysu-panel button.yt-plan-row[data-group="attention"]{border-color:light-dark(#ded2bb,#49402f);background:linear-gradient(105deg,light-dark(#faf2df,#29241a),light-dark(#f4efe5,#25221a))}
.ysu-panel button.yt-plan-row:hover{background:color-mix(in srgb,var(--plan-hold) 7%,var(--plan-row));border-color:color-mix(in srgb,var(--plan-hold) 44%,var(--plan-border))}
.ysu-panel button.yt-plan-row:active{box-shadow:inset 0 1px 3px light-dark(#6851242b,#0008)}
.ysu-panel button.yt-plan-row:disabled{cursor:default;opacity:.68}
.ysu-panel .yt-plan-icon{display:grid;place-items:center;inline-size:28px;block-size:28px;border-radius:6px;color:var(--plan-muted);background:light-dark(#f1ede4,#30291e)}
.ysu-panel .yt-plan-icon svg{inline-size:16px;block-size:16px}
.ysu-panel .yt-plan-copy{display:grid;gap:2px;min-width:0;overflow-wrap:anywhere}
.ysu-panel .yt-plan-titleline{display:flex;align-items:baseline;flex-wrap:wrap;gap:1px 7px;min-width:0}
.ysu-panel .yt-plan-titleline strong{min-width:0;font-size:var(--ys-type-body,13px);font-weight:var(--ys-weight-emphasis,650);line-height:1.35;overflow-wrap:anywhere}
.ysu-panel :is(.yt-plan-meta,.yt-plan-type,.yt-plan-state){color:var(--plan-muted);font-size:var(--ys-type-caption,11.5px);line-height:1.4}
.ysu-panel .yt-plan-type{white-space:nowrap}
.ysu-panel .yt-plan-state{text-align:end;font-weight:550;max-inline-size:10em;overflow-wrap:anywhere}
.ysu-panel .yt-plan-row[data-state-tone="attention"] .yt-plan-state{color:var(--plan-hold)}
.ysu-panel .yt-plan-row[data-state-tone="active"] .yt-plan-state{color:var(--plan-run)}
.ysu-panel .yt-plan-other{margin-top:8px}
.ysu-panel .yt-plan-other summary{width:fit-content;padding:4px 2px;cursor:pointer}
.ysu-panel .yt-plan-empty{margin:6px 0 2px;color:var(--plan-muted);font-size:12px}
@media(max-width:450px){
  .ysu-panel button.yt-plan-row{grid-template-columns:22px minmax(0,1fr) minmax(52px,auto);gap:6px;padding-inline:6px}
  .ysu-panel .yt-plan-icon{inline-size:22px;block-size:24px}
  .ysu-panel .yt-plan-icon svg{inline-size:14px;block-size:14px}
  .ysu-panel .yt-plan-state{max-inline-size:6.5em}
}
.ysu-panel .ysu-directory{--dir-muted:var(--dsw-alias-label-secondary,light-dark(#58616b,#aeb5bd));--dir-line:var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 15%,transparent));overflow-wrap:anywhere}
.ysu-panel .ysu-directory :is(.ysu-directory-heading,.ysu-directory-row){display:flex;align-items:center;gap:10px;width:100%;min-height:32px;margin:0;padding:7px 2px;border:0;border-radius:3px;background:transparent;color:inherit;font:inherit;text-align:start;cursor:pointer}
.ysu-panel .ysu-directory :is(.ysu-directory-heading,.ysu-directory-row):hover{background:var(--dsw-alias-bg-layer-2,color-mix(in srgb,currentColor 6%,transparent))}
.ysu-directory .ysu-directory-body{margin:2px 0 7px 2px}
.ysu-directory :is(.ysu-directory-list,.ysu-directory-group,.ysu-directory-form){display:grid;min-width:0;gap:5px}
.ysu-directory .ysu-directory-item+.ysu-directory-item{border-top:1px solid var(--dir-line)}
.ysu-directory .ysu-directory-copy{display:grid;gap:2px;flex:1;min-width:0}
.ysu-directory .ysu-directory-copy strong{font-weight:550}
.ysu-directory :is(small,.ysu-directory-chevron,.ysu-directory-meta){color:var(--dir-muted);font-size:12px}
.ysu-directory .ysu-directory-meta{margin-inline-start:auto;text-align:end}
.ysu-directory .ysu-directory-chevron{flex:none}
.ysu-directory .ysu-directory-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin:5px 0}
.ysu-directory .ysu-directory-actions button{width:auto;align-self:start}
.ysu-directory button.ysu-directory-action{appearance:none;min-height:30px;max-width:100%;box-sizing:border-box;border:1px solid var(--dir-line);border-radius:6px;padding:5px 10px;background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;font:inherit;line-height:1.4;text-align:start;cursor:pointer}
.ysu-directory button.ysu-directory-action:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,color-mix(in srgb,currentColor 8%,transparent))}
.ysu-directory button.ysu-directory-action:disabled{opacity:.5;cursor:default}
.ysu-directory .ysu-directory-confirm{display:grid;gap:8px;border-block:1px solid var(--dir-line);padding:10px 0;margin:6px 0}
.ysu-directory .ysu-directory-item-title{display:flex;align-items:baseline;justify-content:space-between;gap:10px;min-width:0}
.ysu-directory .ysu-directory-item-title strong{font-weight:550;min-width:0}
.ysu-directory .ysu-directory-record{padding-block:7px}
.ysu-goal-budget{margin:4px 0;font-size:.92em}.ysu-goal-budget summary{cursor:pointer}.ysu-goal-budget table{width:100%;margin:6px 0;border-collapse:collapse;font-variant-numeric:tabular-nums}.ysu-goal-budget th,.ysu-goal-budget td{text-align:end;padding:2px;overflow-wrap:anywhere}.ysu-goal-budget th:first-child{text-align:start}
.ysu-directory .ysu-directory-lines{margin:2px 0 5px;padding-inline-start:19px}
.ysu-directory .ysu-directory-metrics{color:var(--dir-muted);font-size:12px}
.ysu-directory .ysu-directory-field :is(input,select,textarea){appearance:auto;min-height:32px;border:1px solid var(--dir-line);border-radius:5px;padding:6px 8px;background:var(--dsw-alias-bg-layer-1,Canvas);color:inherit;font:inherit;line-height:1.5}
.ysu-directory .ysu-directory-field textarea{resize:vertical;min-height:68px}
.ysu-directory .ysu-directory-field input[type="checkbox"]{width:auto;min-height:auto;justify-self:start}
.ysu-directory .ysu-directory-inline{display:flex;align-items:center;gap:7px}
.ysu-directory .ysu-directory-inline input{flex:none}
.ysu-directory details>summary{cursor:pointer}
@media(prefers-reduced-motion:reduce){.ysu-directory *{scroll-behavior:auto}}
.ysu-directory .ysu-directory-back{justify-self:start;margin:3px 0}
.ysu-directory h3{font-family:inherit;font-size:14px;font-weight:600;line-height:1.5;margin:5px 0}
.ysu-directory p{margin:2px 0 6px}
.ysu-directory .ysu-directory-detail{display:grid;gap:3px;padding:4px 8px 8px 12px;border-inline-start:2px solid var(--dir-line)}
.ysu-directory [data-state="available"]{color:var(--dsw-alias-state-success-primary,light-dark(#2c6847,#91c6ab))}
.ysu-directory [data-state="unavailable"],.ysu-directory [role="alert"]{color:var(--dsw-alias-state-warn-primary,light-dark(#845015,#e3b67e))}
.ysu-directory .ysu-directory-form fieldset{display:grid;gap:10px;min-width:0;border:0;padding:0;margin:0}
.ysu-directory .ysu-directory-form details{border-block-start:1px solid var(--dir-line);padding:6px 0 0}
.ysu-directory .ysu-directory-form summary{cursor:pointer;margin-bottom:6px}
.ysu-directory .ysu-directory-field{display:grid;min-width:0;gap:3px}
.ysu-directory .ysu-directory-field :is(input,select,textarea){width:100%;max-width:34rem;min-width:0;box-sizing:border-box}
.ysu-directory .ysu-directory-notice{font-size:12px;color:var(--dir-muted)}
.ysu-directory :focus-visible{outline:2px solid var(--dsw-alias-brand-primary,Highlight);outline-offset:-2px}
.ysu-focus{--task-line:var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 18%,transparent));--task-muted:var(--desk-muted,var(--dsw-alias-label-secondary,GrayText));--task-accent:var(--desk-accent,var(--dsw-alias-brand-primary,light-dark(#315d92,#a5c6f3)));--task-warn:var(--desk-warn,var(--dsw-alias-state-warn-primary,light-dark(#845015,#e5b77e)));min-width:0;overflow-wrap:anywhere}
.ysu-focus .ysu-focus-head{display:flex;gap:8px 16px;align-items:baseline;justify-content:space-between;flex-wrap:wrap}
.ysu-focus .ysu-focus-head>h2{margin:0;min-width:0;font-size:17px;font-weight:600;line-height:1.45}
.ysu-focus .ysu-objective{margin:3px 0 0;color:var(--task-muted);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ysu-focus .ysu-phase{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--task-muted)}
.ysu-phase::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor;flex-shrink:0}
.ysu-focus [data-tone="attention"]{color:var(--task-warn)}
.ysu-focus [data-tone="active"]{color:var(--task-accent)}
.ysu-focus [data-tone="success"]{color:var(--dsw-alias-state-success-primary,light-dark(#24633e,#9dcbae))}
.ysu-focus .ysu-progress{margin-block:9px;border-block-start:1px solid var(--task-line)}
.ysu-focus .ysu-progress>summary{min-height:34px;padding-block:8px 5px;box-sizing:border-box}
.ysu-focus .ysu-track{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 12px;margin:0 0 6px;padding:0;list-style:none}
.ysu-focus .ysu-track li{min-width:0}
.ysu-panel .ysu-focus .ysu-track li>button{display:flex;align-items:baseline;justify-content:space-between;gap:4px 7px;flex-wrap:wrap;width:100%;min-height:33px;border:0;border-radius:6px;padding:5px 6px;background:none;color:var(--task-muted);text-align:start;font:inherit;font-size:var(--ys-type-body,12px)}
.ysu-panel .ysu-focus .ysu-track button:is(:hover,[aria-expanded="true"]){background:var(--desk-hover,var(--yb-hover))}
.ysu-panel .ysu-focus .ysu-track button[data-step="current"]{color:var(--task-accent);font-weight:600}
.ysu-panel .ysu-focus .ysu-track button:is([data-step="blocked"],[data-step="returned"]){color:var(--task-warn);font-weight:600}
.ysu-focus .ysu-step-state{font-size:var(--ys-type-caption,12px);font-weight:400}
.ysu-focus .ysu-step-name{overflow-wrap:anywhere}
.ysu-panel .ysu-task-summary{display:block;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ysu-panel .ysu-task-summary-inline{display:inline-block;max-width:calc(100% - 1.4em);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom}
.ysu-focus .ysu-fact>.ysu-task-summary{flex:1}
.ysu-task-hint{
  position:fixed;inset:auto;margin:0;box-sizing:border-box;width:max-content;
  max-inline-size:min(30rem,calc(100vw - 16px));max-block-size:min(18rem,calc(100vh - 16px));overflow:auto;
  border:1px solid var(--task-line,GrayText);border-radius:7px;padding:8px 10px;
  color:var(--desk-ink,CanvasText);background:var(--desk-card,Canvas);box-shadow:0 5px 18px #0004;
  font:400 13px/1.5 system-ui,sans-serif;text-align:start;white-space:pre-wrap;overflow-wrap:anywhere;
}
.ysu-focus{min-width:0}
.ysu-focus .ysu-fact{display:flex;align-items:baseline;gap:10px;margin:8px 0;line-height:1.5;font-size:13px}
.ysu-focus .ysu-fact>span:first-child{flex:none;color:var(--task-muted);font-size:12px}
.ysu-focus .ysu-fact details{min-width:0}
.ysu-focus .ysu-long,.ysu-focus pre,.ysu-focus .ysu-evidence li{white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
.ysu-focus p,.ysu-focus ol:not(.ysu-track),.ysu-focus ul{margin:.35em 0 .6em}
.ysu-focus .ysu-evidence{border-inline-start:2px solid var(--task-line);padding:2px 10px;margin:8px 0;color:inherit;font-size:13px}
.ysu-focus .ysu-evidence h4,.ysu-focus .ysu-spec h4{font-size:12px;color:var(--task-muted);margin:8px 0 3px}
.ysu-focus .ysu-evidence ul,.ysu-focus .ysu-evidence ol{padding-inline-start:1.45em}
.ysu-focus .ysu-spec{border-top:1px solid var(--task-line);padding-top:7px;margin-top:10px}
.ysu-focus :is(summary,.ysu-fact button){font-family:inherit;font-size:13px;cursor:pointer}
.ysu-focus .ysu-fact button{border:0;background:transparent;color:var(--task-accent);padding:0 2px;text-align:start}
.ysu-focus .ysu-controls{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-block:8px}
.ysu-focus .ysu-controls:empty{display:none}
.ysu-focus pre{font:inherit;max-height:14rem;overflow:auto}
.ysu-focus textarea{box-sizing:border-box;width:100%;margin:5px 0}
.ysu-doc-tools{border-block-start:1px solid var(--task-line);margin-top:12px;padding:8px 0;display:flex;gap:7px;flex-wrap:wrap}
.ysu-panel .ysu-doc-tools>button{display:inline-flex;align-items:center;gap:8px;background:transparent;text-align:start;color:inherit;border:1px solid var(--task-line);border-radius:6px;padding:5px 9px;font:inherit;cursor:pointer}
.ysu-panel .ysu-doc-tools>button[aria-expanded=true]{border-color:var(--task-accent);background:color-mix(in srgb,var(--task-accent) 8%,transparent)}
.ysu-doc-tools small,.ysu-maint-summary small{font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary,GrayText)}
.ysu-focus .ysu-doc-body{margin:0 0 8px;padding:4px 12px 8px;border-inline-start:2px solid var(--task-line)}
.ysu-doc-body .ysu-evidence{border:0;margin:0;padding:0}
.ysu-doc-body h4,.ysu-maint h4{font-size:12px;font-weight:600;margin:7px 0 3px}
.ysu-doc-body .ysu-delivery-text{max-block-size:15rem;min-inline-size:0;max-inline-size:100%;margin:6px 0 0;padding:8px 10px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid var(--task-line);border-radius:6px}
.ysu-panel .ysu-workspace-tools{border-top:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));margin:12px 0 0;padding-top:9px;min-width:0}
.ysu-workspace-tools>h3{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,GrayText);margin:0 0 3px}
.ysu-maint-summary{display:flex;align-items:center;gap:10px;list-style:none;cursor:pointer;min-height:32px;font:inherit}
.ysu-maint-summary::-webkit-details-marker{display:none}
.ysu-maint-summary::after{content:'›';margin-inline-start:auto}.ysu-maint[open]>.ysu-maint-summary::after{transform:rotate(90deg)}
.ysu-maint-summary small[data-alert=true]{color:var(--dsw-alias-state-warn-primary,light-dark(#8f530c,#eac08a))}
.ysu-maint-body{padding:0 2px 8px;overflow-wrap:anywhere}.ysu-maint-body p{margin:4px 0}
.ysu-maint-body .ysu-check{font-size:12px;opacity:1;padding:4px 0}.ysu-maint-body details{margin-top:4px}
.ysu-focus :focus-visible{outline:2px solid var(--task-accent);outline-offset:1px}
.ysu-wrap .ysu-chip-dot[data-s="ok"]{background:var(--dsw-alias-state-success-primary,#2e6b53)}
.ysu-wrap .ysu-chip-dot[data-s="warn"]{background:var(--dsw-alias-state-warn-primary,#805e29)}
.ysu-wrap .ysu-chip-dot[data-s="late"]{background:var(--dsw-alias-state-error-primary,#9a4a4e)}
.ysu-dot{width:6px;height:6px;border-radius:50%;background:#2e6b53;flex:0 0 auto}
.ysu-dot[data-s="work"]{background:#356e75}
.ysu-dot[data-s="late"]{background:#9a4a4e}
.ysu-dot[data-s="warn"]{background:#805e29}
.ysu-panel{position:absolute;left:0;bottom:36px;z-index:60;width:560px;max-height:min(74vh,620px);
  overflow:auto;padding:14px;border-radius:12px;background:var(--dsh-bg-elevated,#1c1f23);
  border:1px solid rgba(127,127,127,.24);box-shadow:0 10px 32px rgba(0,0,0,.28);color:inherit;
  font-size:13px;line-height:1.5}
/* Dock owns positioning and scrolling; an absolute child otherwise has zero flow height. */
.ysu-wrap.ysu-embedded{display:block;width:100%;min-width:0}
.ysu-embedded>.ysu-panel{position:static;inset:auto;z-index:auto;box-sizing:border-box;
  width:100%;min-width:0;max-height:none;overflow:visible;padding:4px 2px;
  border:0;border-radius:0;box-shadow:none;background:transparent}
.ysu-embedded .ysu-sub{opacity:.85;font-size:12px}
.ysu-embedded .ysu-goal,.ysu-embedded .ysu-meta,.ysu-embedded .ysu-check{overflow-wrap:anywhere}
.ysu-embedded .ysu-check>span:first-child{flex:0 0 auto;white-space:nowrap}
.ysu-embedded .ysu-check>span:last-child{min-width:0}
.ysu-embedded .ysu-row{flex-wrap:wrap}
.ysu-embedded .ysu-ask{flex-basis:150px}
.ysu-requirements{font-size:12px;margin:4px 0;overflow-wrap:anywhere}
.ysu-requirements>summary{cursor:pointer;opacity:.75}
.ysu-requirements>div{margin:6px 0;line-height:1.6}
.ysu-embedded .ysu-st[data-s="done"],.ysu-embedded .ysu-ok{
  color:var(--dsw-alias-state-success-primary,light-dark(#236d49,#91c7ab))}
.ysu-embedded .ysu-bad{color:var(--dsw-alias-state-error-primary,light-dark(#963e43,#e5a3a5))}
.ysu-alert{margin:8px 0;padding:8px;border:1px solid #805e29;border-radius:6px;
  font-size:12px;overflow-wrap:anywhere;background:rgba(128,94,41,.08)}
.ysu-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:8px}
.ysu-title{font-size:14px;font-weight:600}
.ysu-sub{font-size:11px;opacity:.6}
.ysu-sec{margin:12px 0 6px;font-size:11px;letter-spacing:.04em;opacity:.55;text-transform:none}
.ysu-toggle{cursor:pointer;user-select:none}
.ysu-toggle:hover{opacity:.85}
.ysu-bar{display:flex;gap:10px;font-size:11px;opacity:.7;flex-wrap:wrap}
.ysu-bar b{font-weight:600;opacity:.95}
.ysu-card{border:1px solid rgba(127,127,127,.18);border-radius:10px;padding:10px 12px;margin-bottom:10px}
.ysu-card:last-child{margin-bottom:0}
.ysu-goal{font-size:13px;font-weight:600;margin-bottom:2px}
.ysu-meta{font-size:11px;opacity:.62;margin-bottom:8px}
.ysu-row{display:flex;gap:8px;align-items:flex-start;padding:5px 0;border-top:1px dashed rgba(127,127,127,.14)}
.ysu-row:first-of-type{border-top:0}
.ysu-who{flex:0 0 auto;font-size:11px;padding:1px 6px;border-radius:5px;background:rgba(127,127,127,.14);white-space:nowrap}
.ysu-who[data-r="builder"]{background:rgba(53,110,117,.22)}
.ysu-who[data-r="explorer"]{background:rgba(46,107,83,.22)}
.ysu-who[data-r="guardian"]{background:rgba(128,94,41,.22)}
.ysu-who[data-r="external"]{background:rgba(154,74,78,.2)}
.ysu-who[data-r="codex"]{background:rgba(96,86,140,.24)}
.ysu-ask{flex:1 1 auto;min-width:0;word-break:break-word}
.ysu-st{flex:0 0 auto;font-size:11px;white-space:nowrap}
.ysu-st[data-s="open"]{color:#83b9c0}
.ysu-st[data-s="running"]{color:#83b9c0}
.ysu-st[data-s="late"]{color:#e5a3a5}
.ysu-st[data-s="stalled"]{color:#e5a3a5}
.ysu-st[data-s="done"]{color:#91c7ab}
.ysu-got{font-size:11px;opacity:.72;margin-top:2px}
.ysu-empty{opacity:.6;font-size:12px;padding:14px 0;text-align:center}
.ysu-prob{border:1px solid rgba(154,74,78,.34);border-left:3px solid #9a4a4e;border-radius:8px;
  padding:8px 10px;margin-bottom:8px;background:rgba(154,74,78,.07)}
.ysu-prob[data-lv="mid"]{border-color:rgba(128,94,41,.34);border-left-color:#805e29;background:rgba(128,94,41,.07)}
.ysu-prob-what{font-size:12px}
.ysu-prob-fix{font-size:11px;opacity:.72;margin-top:4px;font-family:ui-monospace,Consolas,monospace;
  white-space:pre-wrap;word-break:break-all;user-select:text}
.ysu-own{font-size:11px;padding:1px 6px;border-radius:5px;background:rgba(127,127,127,.16);margin-right:6px}
.ysu-check{display:flex;gap:8px;align-items:baseline;font-size:11px;padding:2px 0;opacity:.85}
.ysu-ok{color:#91c7ab}
.ysu-bad{color:#e5a3a5}
.ysu-idle{opacity:.55;font-size:11px;white-space:nowrap}
.ysu-step{font-size:11px;opacity:.7;margin-top:2px}
.ysu-activity{margin:8px 0 4px;padding:8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.24));border-radius:7px;min-width:0;overflow-wrap:anywhere}
.ysu-activity[data-tone="warn"]{border-left:3px solid var(--dsw-alias-state-warn-primary,#a67a35)}
.ysu-activity[data-tone="ok"]{border-left:3px solid var(--dsw-alias-state-success-primary,#2e6b53)}
.ysu-activity-title{font-weight:600;font-size:12px}
.ysu-activity dl{margin:6px 0;font-size:12px}.ysu-activity dt{opacity:.68;margin-top:4px}.ysu-activity dd{margin:0;white-space:pre-wrap}
.ysu-activity summary{cursor:pointer;font-size:12px}.ysu-activity ol{padding-left:20px;margin:6px 0}
.ysu-activity li{padding:4px 0}.ysu-activity small{display:block;font-size:11px;opacity:.75;white-space:pre-wrap}
`

  // Harness loads this entire entry as a classic script. Keep its components in this scope.
  const channelStateLabels={available:'可用',busy:'工作中',unverified:'待验证',unavailable:'不可用',disabled:'已关闭'};
  function clientMessage(err){
    const raw=String(err?.message??err??'');
    if(/insufficient.quota|billing|credit.balance|余额不足/iu.test(raw))return '服务账户额度不足，请检查余额或配额。';
    if(/\b429\b|rate.limit/iu.test(raw))return '服务正在限制请求频率，请稍后刷新。';
    if(/\b501\b|not implemented/iu.test(raw))return '当前接口不支持此功能，请检查渠道配置。';
    if(/\b40[13]\b|unauthori[sz]ed|forbidden/iu.test(raw))return '登录已失效或没有访问权限，请核对账户。';
    if(/\b5\d\d\b|failed to fetch|transport failure|ECONN/iu.test(raw))return '暂时连不上服务，请检查连接后刷新。';
    return /[\u3400-\u9fff]/u.test(raw)?raw.slice(0,220):'暂时读取失败，请刷新后再试。';
  }
  function channelCounts(c){
    return [c.total+' 个',...Object.keys(channelStateLabels).filter(k=>c[k]>0).map(k=>c[k]+' '+channelStateLabels[k])].join(' · ');
  }

  // Let native disclosure and React commit first. Move only the task panel's
  // own viewport: scrollIntoView would also move the surrounding conversation.
  function revealBoardDisclosure(event){
    const trigger=event.target.closest?.('summary,button[aria-expanded]');
    if(!trigger)return;
    const details=trigger.tagName==='SUMMARY'?trigger.parentElement:null;
    if(details?.open || trigger.getAttribute('aria-expanded')==='true')return;
    const anchor=trigger.closest('.ysu-doc-tools,.ysu-track')||trigger;
    const panel=trigger.closest('.ysu-panel');
    const viewport=panel?.parentElement?.classList.contains('ysu-embedded')?panel.closest('.ysd-pbody'):panel;
    if(!viewport)return;
    requestAnimationFrame(()=>{
      if(!trigger.isConnected || (details?!details.open:trigger.getAttribute('aria-expanded')!=='true'))return;
      const body=details||anchor.nextElementSibling;
      if(!body||viewport.scrollHeight<=viewport.clientHeight)return;
      const rect=anchor.getBoundingClientRect(),clip=viewport.getBoundingClientRect();
      const top=clip.top+viewport.clientTop+6,bottom=clip.top+viewport.clientTop+viewport.clientHeight-6;
      const preview=Math.min(body.getBoundingClientRect().bottom,rect.bottom+Math.min(160,viewport.clientHeight/2));
      if(rect.top<top)viewport.scrollTop+=rect.top-top;
      else if(preview>bottom)viewport.scrollTop+=Math.min(preview-bottom,rect.top-top);
    });
  }
  function GoalBudgetDetail({React,budget,runId,objectiveId,version}){
    if(!budget||budget.schema!=='goal-budget-view/v1'||budget.runId!==runId||budget.objectiveId!==objectiveId||budget.version!==version)return null
    const h=React.createElement,keys=['modelCalls','tokens','costUsd'],rows=budget.rows
    if(!Array.isArray(rows)||rows.length!==3||!keys.every((k,i)=>rows[i]?.key===k))return null
    const labels=['模型调用（次）','Token','费用（USD）'],pending=['unknown','usage_unknown'].includes(budget.hold)
    const fmt=(n,fallback)=>Number.isFinite(n)?String(n):fallback
    const a=budget.attempts,known=a&&Number.isSafeInteger(a.limit)&&a.limit>0&&Number.isSafeInteger(a.used)&&a.used>=0&&a.used<=a.limit&&a.remaining===a.limit-a.used
    const stepText=known?'步骤余量 '+a.remaining:'步骤余量未知'
    return h('details',{className:'ysu-goal-budget'},h('summary',null,'本单预算 · '+stepText+' · 调用余量 '+fmt(rows[0].available,'未知')+' 次'+(pending?' · 待核对':'')),
      h('table',{'aria-label':'本单合同预算'},h('thead',null,h('tr',null,...['项目','账面可用','已预留','已结算'].map(s=>h('th',{key:s,scope:'col'},s)))),
        h('tbody',null,...rows.map((r,i)=>h('tr',{key:r.key},h('th',{scope:'row'},labels[i]),h('td',null,r.exact?.available??fmt(r.available,r.limit===null?'未设上限':'未知'),(r.exact?.overrun||r.overrun>0)?'（已超额 '+(r.exact?.overrun??r.overrun)+'）':''),h('td',null,fmt(r.reserved,'未预估')),h('td',null,r.exact?.settled??fmt(r.settled,'未计量')))))),
      pending&&budget.frozenRead?.scope==='archived-registration-only'&&Number.isSafeInteger(budget.frozenRead.generation)&&h('p',null,'已核对第 '+budget.frozenRead.generation+' 代旁白登记与原画面引用；未读取媒体，未试听。'),
      h('small',null,(known?'本单已发起 '+a.used+' / '+a.limit+' 步。':'')+(known&&a.remaining===0?'新步骤额度已用尽，已发起的步骤仍可对账。':'')+'仅为本单额度，不是账户余额。'+(pending?'结果尚未确认，预留未释放。':'')))
  }
  function BotTools({React,sessionId,call,bots,heading='管理详情',flat=false}){
    const h=React.createElement,[id,setId]=React.useState(''),[view,setView]=React.useState(null),[busy,setBusy]=React.useState(false),[error,setError]=React.useState(''),[draft,setDraft]=React.useState(null),[actionDraft,setActionDraft]=React.useState(null);
    const seq=React.useRef(0),pending=React.useRef(0),section=React.useRef(null),feedbackRef=React.useRef(null);
    React.useEffect(()=>{seq.current++;pending.current=0;setId('');setView(null);setBusy(false);setError('');setDraft(null);setActionDraft(null);return()=>{seq.current++;};},[sessionId]);
    async function read(key,extra={},quiet=false){
      if(pending.current)return;const n=++seq.current,operation=Boolean(extra.operation);if(operation)pending.current=n;
      if(!quiet){setBusy(true);setError('');setView(current=>current?{...current,feedback:'',result:null}:current);}
      try{const data=await call(sessionId,'bot-detail',{id:key,...extra});if(seq.current===n){setView(data);if(operation){setActionDraft(null);if(extra.operation==='create')setDraft(null);}if(!quiet)setError('');}}
      catch(e){if(seq.current===n)setError(clientMessage(e));}
      finally{if(pending.current===n)pending.current=0;if(seq.current===n)setBusy(false);}
    }
    React.useEffect(()=>{
      if(id!=='goals'||draft||actionDraft||busy||error)return;
      const timer=setInterval(()=>{
        const panel=section.current;
        if(panel&&(flat||panel.open)&&panel.getClientRects().length&&!document.hidden)void read(id,{},true);
      },5000);
      return()=>clearInterval(timer);
    },[id,draft,actionDraft,busy,error,sessionId,flat]);
    React.useEffect(()=>{if(actionDraft)feedbackRef.current?.focus();},[actionDraft]);
    const empty={goals:'当前会话还没有目标。',maintenance:'尚未产生诊断、修复提案或执行记录。',health:'尚未进行网络检查。',skills:'当前工作区没有已加载的技能。',plugins:'没有已登记的插件。',notices:'暂无任务提醒。'};
    const states={ready:'待调度',active:'推进中',paused_by_user:'已暂停',succeeded:'已通过验收',failed_terminal:'已失败',cancelled:'已取消',waiting_external:'等待外部条件',waiting_budget:'等待预算',waiting_capacity:'等待可用渠道',waiting_usage_reconciliation:'等待用量核对',blocked_no_progress:'暂无进展',held:'记录需核对',proposed:'待决定',approved:'已批准',rejected:'已拒绝',revoked:'已撤销',accepted:'提醒适配器已接收',viewed:'已查看',superseded:'已被新状态替代',unknown:'结果未确认',enabled:'已启用',disabled:'已停用',applied:'已应用',rolled_back:'已回退',failed:'失败',unverified:'尚未验证','restart-required':'等待重启生效'};
    const label=value=>states[value]??value;
    const btn=(title,fn,props={})=>h('button',{type:'button',className:'ysu-directory-action',disabled:busy,onClick:fn,...props},title);
    const lines=values=>values?.length?h('ul',{className:'ysu-directory-lines'},...values.map((value,i)=>h('li',{key:i},String(value)))):null;
    function select(key){if(pending.current)return;seq.current++;const next=id===key?'':key;setId(next);setView(null);setError('');setBusy(false);setDraft(null);setActionDraft(null);if(next)void read(next);}
    function run(action){
      if(busy)return;
      if(action.requiresConfirmation||action.confirmation||action.fields?.length){
        const values=Object.fromEntries((action.fields??[]).map(field=>[field.name,field.value??(field.type==='checkbox'?false:'')]));
        setActionDraft({action,values});setError('');
      }else void read(id,{...action.payload,operation:action.operation});
    }
    function actionButtons(actions){return actions?.length?h('div',{className:'ysu-directory-actions'},...actions.map((action,i)=>btn(action.label,()=>run(action),{key:action.operation+'-'+i}))):null;}
    function fieldNode(field,value,change){
      const common={name:field.name,value,required:field.required===true,disabled:busy,onChange:e=>change(field.type==='checkbox'?e.target.checked:e.target.value)};
      if(field.type==='select')return h('select',common,...(field.options??[]).map(option=>h('option',{key:typeof option==='string'?option:option.value,value:typeof option==='string'?option:option.value},typeof option==='string'?option:option.label)));
      if(field.type==='textarea')return h('textarea',{...common,rows:3,maxLength:field.maxLength??2000});
      if(field.type==='checkbox')return h('input',{...common,type:'checkbox',value:undefined,checked:Boolean(value)});
      return h('input',{...common,type:field.type==='number'?'number':'text',min:field.min,max:field.max,maxLength:field.maxLength??2000,autoComplete:'off'});
    }
    function confirmation(){
      if(!actionDraft)return null;const {action,values}=actionDraft;
      return h('form',{className:'ysu-directory-form ysu-directory-confirm','aria-label':action.label,onSubmit:e=>{
        e.preventDefault();const data={...action.payload};for(const field of action.fields??[])data[field.name]=field.type==='number'?Number(values[field.name]):values[field.name];
        if(action.confirmation)data.confirmation=action.confirmation;void read(id,{...data,operation:action.operation});
      }},h('h3',{ref:feedbackRef,tabIndex:-1},action.requiresConfirmation?'确认'+action.label:action.label),
        action.requiresConfirmation&&h('p',null,'本次操作仅针对上方展示的事项。内容或状态变化后，需要重新核对。'),
        ...(action.fields??[]).map(field=>h('label',{key:field.name,className:'ysu-directory-field'},field.label,fieldNode(field,values[field.name],value=>setActionDraft(current=>({...current,values:{...current.values,[field.name]:value}}))))),
        h('div',{className:'ysu-directory-actions'},h('button',{type:'submit',className:'ysu-directory-action',disabled:busy},busy?'处理中…':action.requiresConfirmation?'确认'+action.label:action.label),btn('取消',()=>setActionDraft(null))));
    }
    function editor(){const field=(key,title)=>h('label',{className:'ysu-directory-field'},title,h('textarea',{name:key,required:true,rows:2,maxLength:2000,value:draft[key],onChange:e=>setDraft({...draft,[key]:e.target.value,requestId:crypto.randomUUID()})}));
      return h('form',{className:'ysu-directory-form',onSubmit:e=>{e.preventDefault();if(draft.goal.trim()&&draft.acceptance.trim())void read(id,{operation:'create',...draft});}},h('fieldset',{disabled:busy},field('goal','目标'),field('acceptance','验收标准'),h('small',null,'提交后，按角色分工在当前工作区执行。'),h('div',{className:'ysu-directory-actions'},h('button',{type:'submit',className:'ysu-directory-action',disabled:!draft.goal.trim()||!draft.acceptance.trim()},busy?'提交中…':'创建并开始'),btn('取消',()=>setDraft(null)))));
    }
    function detailNode(detail){if(!detail)return null;return h('section',{className:'ysu-directory-detail','aria-label':detail.title||'事项详情'},
      h('div',{className:'ysu-directory-item-title'},h('strong',null,detail.title),detail.status&&h('small',null,label(detail.status))),
      detail.description&&h('p',null,detail.description),detail.source&&h('p',null,'来源：'+detail.source),detail.path&&h('p',null,'位置：'+detail.path),detail.version&&h('p',null,'版本：'+detail.version),
      detail.note&&h('p',{className:'ysu-directory-notice'},detail.note),detail.changeSummary&&h('p',null,detail.changeSummary),detail.scope?.length&&h(React.Fragment,null,h('strong',null,'变更范围'),lines(detail.scope)),
      detail.changedPaths?.length&&h(React.Fragment,null,h('strong',null,'已修改文件'),lines(detail.changedPaths)),
      detail.validation?.length&&h(React.Fragment,null,h('strong',null,'验收方法'),lines(detail.validation)),detail.rollback?.length&&h(React.Fragment,null,h('strong',null,'回退方法'),lines(detail.rollback)),
      typeof detail.deployIncluded==='boolean'&&h('p',null,'部署：'+(detail.deployIncluded?'包含':'不包含')),
      typeof detail.baseMatches==='boolean'&&h('p',null,detail.baseMatches?'文件与提案基线一致。':'文件基线已经变化；此提案不可直接执行。'),
      lines(detail.lines),detail.presentation&&!detail.changeSummary&&h('p',null,Array.isArray(detail.presentation)?detail.presentation.join('\n'):String(detail.presentation)),
      !actionDraft&&actionButtons(detail.actions));}
    function itemNode(item){const inspect=(item.actions??[]).find(action=>action.operation.startsWith('inspect_')),rest=(item.actions??[]).filter(action=>action!==inspect),selected=view.detail?.id===item.id;
      return h('div',{key:item.id,className:'ysu-directory-item ysu-directory-record'},inspect?h('button',{type:'button',className:'ysu-directory-row',disabled:busy,'aria-expanded':selected,onClick:()=>run(inspect)},h('span',{className:'ysu-directory-copy'},h('strong',null,item.title)),item.status&&h('small',{className:'ysu-directory-meta'},label(item.status)),h('span',{'aria-hidden':true},selected?'⌄':'›')):h('div',{className:'ysu-directory-item-title'},h('strong',null,item.title),item.status&&h('small',null,label(item.status))),
        lines(item.lines),selected&&detailNode(view.detail),!actionDraft&&actionButtons(rest));}
    function details(){const data=view,hasItems=Boolean(data?.items?.length),hasRows=hasItems||data?.goals?.length||data?.proposals?.length,actions=data?.actions??[];
      return h('div',{className:'ysu-directory-detail','aria-busy':busy},error&&h('p',{role:'alert'},error,' ',btn('重新读取',()=>{setActionDraft(null);void read(id);})),
        !data&&!error&&h('p',{role:'status'},'读取中…'),data&&h(React.Fragment,null,
          data.feedback&&h('p',{role:'status'},data.feedback),data.result&&h('p',{role:data.result.application==='failed'?'alert':'status'},label(data.result.application),data.result.restartReason?' · '+data.result.restartReason:'',data.result.reason?' · '+data.result.reason:''),lines(data.lines),!data.lines?.length&&!hasRows&&!data.detail&&h('p',null,empty[id]),
          ...(data.goals??[]).map(goal=>h('div',{key:goal.id,className:'ysu-directory-item ysu-directory-record'},h('strong',null,goal.title),h('p',null,label(goal.status),goal.step?' · '+({verify:'审核',dispatch:'执行'}[goal.step]??goal.step):''),goal.acceptance&&h('small',null,'验收：'+goal.acceptance),goal.reason&&h('p',null,goal.reason),h(GoalBudgetDetail,{React,budget:goal.budget,runId:goal.runId,objectiveId:goal.id,version:goal.version}),goal.action&&!actionDraft&&h('div',{className:'ysu-directory-actions'},btn(goal.action==='pause'?'暂停推进':'继续推进',()=>void read(id,{operation:goal.action,objectiveId:goal.id,version:goal.version}))))),
          ...(data.items??[]).map(itemNode),!data.items&&(data.proposals??[]).map(proposal=>h('div',{key:proposal.id},h('strong',null,proposal.title),h('p',null,'范围：'+proposal.scope.join('、')),h('small',null,'验收：'+proposal.validation.join('；')+'。回退：'+proposal.rollback.join('；')),h('div',{className:'ysu-directory-actions'},btn('核对此提案',()=>void read(id,{operation:'check_proposal',proposalId:proposal.id}))))),
          data.detail&&!data.items?.some(item=>item.id===data.detail.id)&&detailNode(data.detail),
          !actionDraft&&actionButtons(actions),id==='goals'&&(draft?editor():!actionDraft&&btn('创建目标',()=>setDraft({goal:'',acceptance:'',requestId:crypto.randomUUID()}))),
          data.toggle&&!actions.some(action=>action.operation==='set_paused')&&!actionDraft&&h('div',{className:'ysu-directory-actions'},btn(data.toggle.paused?'恢复提醒':'暂停提醒',()=>void read(id,{operation:'set_paused',revision:data.toggle.revision,value:!data.toggle.paused}))),
          id==='health'&&!actions.some(action=>action.operation==='check')&&!actionDraft&&h('div',{className:'ysu-directory-actions'},btn('检查网络连接',()=>void read(id,{operation:'check'}))),confirmation()));}
    return h(flat?'section':'details',{ref:section,'aria-label':flat?heading:undefined,className:flat?'yb-tool-list':undefined},!flat&&h('summary',null,heading),...bots.map(bot=>h('div',{className:'ysu-directory-item',key:bot.id},h('button',{type:'button',className:'ysu-directory-row','aria-expanded':id===bot.id,onClick:()=>select(bot.id)},h('span',{className:'ysu-directory-copy'},h('strong',null,bot.name)),h('small',{className:'ysu-directory-meta'},bot.hint),h('span',{'aria-hidden':true},id===bot.id?'⌄':'›')),id===bot.id&&details())));
  }
  // A view leases only its own reads. A hidden document or unmounted page revokes the
  // signal even if the transport ignores abort; late results cannot update the new view.
  function pollVisible(ms,read){
    let current=null,timer=null,flight=null,closed=false;
    function run(){
      const lease=current;
      if(closed||document.hidden||!lease)return;
      if(flight)return flight;
      flight=Promise.resolve().then(()=>!lease.signal.aborted&&read(lease.signal))
        .finally(()=>{if(current===lease)flight=null;});
      return flight;
    }
    function suspend(){
      clearInterval(timer);timer=null;current?.abort();current=null;flight=null;
    }
    function sync(){
      if(closed||document.hidden){suspend();return;}
      if(current)return;
      current=new AbortController();void run();timer=setInterval(run,ms);
    }
    document.addEventListener('visibilitychange',sync);sync();
    return {run,stop(){closed=true;document.removeEventListener('visibilitychange',sync);suspend();}};
  }

  function WorkerModelField({React,model,mode,configured,connectionChanged,readModels,onChange}){
    const h=React.createElement,statusId=React.useId(),flight=React.useRef(null);
    const canRead=Boolean(readModels);
    const [catalog,setCatalog]=React.useState({state:'idle',models:[]});
    const [manual,setManual]=React.useState(!configured&&mode==='api');
    React.useLayoutEffect(()=>{
      setCatalog({state:'idle',models:[]});
      return ()=>{flight.current?.abort();flight.current=null;};
    },[canRead]);

    async function refresh(){
      if(!readModels||flight.current)return;
      const request=new AbortController();
      flight.current=request;
      setCatalog(previous=>({...previous,state:'loading',reason:''}));
      try{
        const result=await readModels(request.signal);
        if(request.signal.aborted||flight.current!==request)return;
        const models=new Map();
        for(const row of Array.isArray(result?.models)?result.models:[]){
          if(typeof row?.id!=='string'||!row.id.trim()||row.id.length>160||/[\r\n\0]/u.test(row.id)||models.has(row.id))continue;
          models.set(row.id,typeof row.label==='string'&&row.label.trim()?row.label.slice(0,160):row.id);
        }
        const state=['ready','unsupported','unavailable'].includes(result?.state)?result.state:'unavailable';
        setCatalog({state,models:state==='ready'?[...models]:[],reason:typeof result?.reason==='string'?clientMessage(result.reason):''});
      }catch(e){
        if(!request.signal.aborted&&flight.current===request)setCatalog({state:'unavailable',models:[],reason:clientMessage(e)});
      }finally{
        if(flight.current===request)flight.current=null;
      }
    }

    const {state,models,reason}=catalog;
    const selected=model||'';
    const selection=manual?'manual':selected?'model:'+selected:'';
    const choices=models.some(([id])=>id===selected)?models:
      selected?[[selected,selected+'（当前设置）'],...models]:models;
    let status='';
    if(connectionChanged)status='保存连接后读取模型列表。';
    else if(state==='loading')status='正在读取可用模型…';
    else if(state==='ready')status=models.length?'已读取 '+models.length+' 个模型。':'渠道未返回模型，可手动填写模型 ID。';
    else if(state==='unsupported')status=(reason||'此连接未提供模型列表。')+' 可手动填写模型 ID。';
    else if(state==='unavailable')status=(reason||'暂时无法读取模型列表。')+' 可重试或手动填写模型 ID。';
    const field=(label,node)=>h('label',{className:'ysu-directory-field'},label,node);
    return h('div',null,
      field('模型',h('select',{value:selection,'aria-describedby':status?statusId:undefined,onChange:e=>{
        const choice=e.target.value;
        setManual(choice==='manual');
        if(choice!=='manual')onChange(choice?choice.slice('model:'.length):'');
      }},h('option',{value:''},mode==='api'?'稍后选择模型':'跟随本机客户端'),
      ...choices.map(([id,label])=>h('option',{key:id,value:'model:'+id},label)),h('option',{value:'manual'},'手动填写模型 ID'))),
      canRead&&h('div',{className:'ysu-directory-actions'},h('button',{type:'button',className:'ysu-directory-action',
        onClick:refresh,disabled:state==='loading'},state==='loading'?'读取中…':state==='idle'?'读取可用模型':'刷新模型列表')),
      status&&h('p',{id:statusId,role:'status',className:'ysu-directory-notice'},status),
      manual&&field('模型 ID',h('input',{maxLength:160,value:selected,
        placeholder:mode==='api'?'填写服务商提供的模型 ID':'留空沿用客户端模型',onChange:e=>onChange(e.target.value)})));
  }

  function TaskDirectory({React,sessionId,call,active=true,selectedRole=''}){
    const h=React.createElement;
    const [data,setData]=React.useState(null),[open,setOpen]=React.useState(false);
    const [moduleId,setModuleId]=React.useState(''),[channelId,setChannelId]=React.useState('');
    const [draft,setDraft]=React.useState(null),[busy,setBusy]=React.useState(false);
    const [error,setError]=React.useState(''),[notice,setNotice]=React.useState('');
    const version=React.useRef(0),pending=React.useRef(false),container=React.useRef(null);
    const nextFocus=React.useRef(''),draftOrigin=React.useRef('');
    const imageKey=React.useRef(null),modelListId=React.useId(),openedRole=React.useRef(false);
    React.useLayoutEffect(()=>{
      if(!nextFocus.current || !open)return;
      const nodes=container.current.querySelectorAll('[data-dir-key]');
      const target=Array.from(nodes).find(node=>node.dataset.dirKey===nextFocus.current);
      if(target){target.focus();nextFocus.current='';}
    },[moduleId,channelId,draft,open,data]);

    const read=async(refresh=false,signal)=>{
      if(pending.current||signal?.aborted)return;
      const n=++version.current;
      try{
        const value=await call(sessionId,'channels',{refresh},signal);
        if(!signal?.aborted&&n===version.current){setData(value);setError('');if(refresh)setNotice('状态已刷新。');}
      }catch(e){if(!signal?.aborted&&n===version.current)setError(clientMessage(e));}
    };
    React.useEffect(()=>{
      setData(null);setDraft(null);setModuleId('');setChannelId('');setError('');setNotice('');
      return ()=>{version.current++;};
    },[sessionId]);
    React.useEffect(()=>{
      if(draft||!active)return;
      return pollVisible(open?10000:30000,signal=>read(false,signal)).stop;
    },[sessionId,open,Boolean(draft),active]);

    async function save(payload,withModels=false){
      if(pending.current || (!draft && !['switch','use-worker','switch-worker'].includes(payload.action)))return;
      pending.current=true;setBusy(true);setError('');setNotice('');
      const generation=++version.current;
      try{
        const result=await call(sessionId,'channel-edit',{...payload,revision:draft?.revision??data.revision,requestId:draft?.requestId??crypto.randomUUID()});
        if(generation!==version.current)return;
        setData(result);setDraft(null);
        if(payload.action==='module'){
          const module=result.modules.find(m=>m.id===payload.id || m.name===payload.name.trim());
          if(module){setModuleId(module.id);setChannelId('');nextFocus.current='back';}
        }else if(['channel','worker','image-api'].includes(payload.action)){
          const group=result.modules.find(m=>m.id===(payload.action==='image-api'?'image':payload.moduleId));
          const saved=group?.channels.find(c=>c.id===payload.id || (c.name===payload.name.trim() && (payload.action!=='worker' || c.provider===payload.provider)));
          if(group){setModuleId(group.id);setChannelId(saved?.id||'');nextFocus.current=saved?'channel-'+saved.id:'back';}
          if(payload.action==='worker' && saved && draft?.returnRole){
            const r=draft.returnRole;setModuleId('agents');setChannelId('');
            setDraft({kind:'role',moduleId:'agents',role:r.role,label:r.label,workerIds:[...new Set([...r.workerIds,saved.id])],requestId:crypto.randomUUID(),revision:result.revision});
            setNotice('成员连接已保存，已追加到当前顺序；点击保存后分工生效。');return;
          }
          if(withModels && saved?.imageSettings){
            nextFocus.current='';
            if(imageKey.current)imageKey.current.value='';
            setDraft({kind:'image-api',id:saved.id,moduleId:group.id,name:saved.name,imageSettingsLocked:true,...saved.imageSettings,
              revision:result.revision,requestId:crypto.randomUUID()});
            setNotice('连接已保存，正在读取模型…');
            await readImageModels(saved.id,generation);
            return;
          }
        }else if(payload.action.startsWith('remove-')){
          setChannelId('');
          if(payload.action==='remove-module'){setModuleId('');nextFocus.current='new-module';}else nextFocus.current='back';
        }
        setNotice(payload.action.startsWith('remove-')?'已移除。':'设置已保存。');
      }catch(e){if(generation===version.current)setError(clientMessage(e));}
      finally{pending.current=false;setBusy(false);}
    }
    async function readImageModels(id,generation){
      try{
        const {models}=await call(sessionId,'image-models',{id});
        if(generation!==version.current)return;
        setDraft(current=>current?.id===id?{...current,models}:current);
        setNotice(models.length?'已读取 '+models.length+' 个模型，可选择或填写模型 ID。':'接口没有返回模型，可手动填写模型 ID。');
        nextFocus.current='image-model';
      }catch(e){
        if(generation===version.current){setNotice('');setError(clientMessage(e));}
      }
    }
    const start=(kind,value={},origin='')=>{
      ++version.current;if(origin)draftOrigin.current=origin;
      setError('');setNotice('');
      if(imageKey.current)imageKey.current.value='';
      setDraft({kind,name:'',purpose:'',binding:'',provider:'codex',mode:'local',auth:'key',model:'',executable:'',home:'',endpoint:'',backupIntent:false,...value,apiKey:'',
        revision:data.revision,requestId:crypto.randomUUID(),moduleId:kind==='worker'?'agents':(value.moduleId??(kind==='module'?value.id:'image'))});
    };
    React.useEffect(()=>{
      if(!selectedRole||!data?.editable||openedRole.current)return;
      const role=data.failover?.roles?.find(row=>row.id===selectedRole);
      if(!role)return;
      openedRole.current=true;
      start('role',{moduleId:'agents',role:role.id,label:role.label,workerIds:role.candidates.filter(x=>x.enabled!==false).map(x=>x.id)});
    },[data,selectedRole]);
    const change=(key,value)=>setDraft(x=>({...x,[key]:value,confirmRemove:key==='confirmRemove'&&value,requestId:crypto.randomUUID()}));
    const button=(label,fn,key,attrs={})=>h('button',{type:'button',className:'ysu-directory-action',disabled:busy,onClick:fn,'data-dir-key':key,...attrs},label);
    const field=(label,node)=>h('label',{className:'ysu-directory-field'},label,node);
    const actions=(...children)=>h('div',{className:'ysu-directory-actions'},...children);
    const modules=data?.modules||[],group=modules.find(m=>m.id===moduleId);
    const count=key=>modules.reduce((n,m)=>n+(m.counts[key]||0),0);
    const head=data?(count('total')?count('available')+' / '+count('total')+' 可用':'暂无渠道')+
      (count('unavailable')?' · '+count('unavailable')+' 不可用':''):error?'读取失败':'正在读取';
    const isWorker=draft?.kind==='worker',isImage=draft?.kind==='image-api';
    const savedWorker=isWorker&&draft.id?modules.find(m=>m.id==='agents')?.channels.find(ch=>ch.id===draft.id)?.settings:null;
    const sameWorkerConnection=savedWorker&&!draft.apiKey&&['provider','mode','endpoint','auth','home','executable']
      .every(key=>(savedWorker[key]??(key==='auth'?'key':''))===(draft[key]??''));
    const canReadWorkerModels=Boolean(active&&sameWorkerConnection);
    const cancel=()=>{nextFocus.current=draftOrigin.current;setDraft(draft?.returnRole?{kind:'role',moduleId:'agents',...draft.returnRole,revision:data.revision,requestId:crypto.randomUUID()}:null);setError('');};
    function navigate(id){
      nextFocus.current=id?'back':'module-'+moduleId;
      setModuleId(id);setChannelId('');setNotice('');setError('');
    }
    const form=draft?.kind==='role'?roleForm():draft&&h('form',{className:'ysu-directory-form',onSubmit:e=>{
      e.preventDefault();
      if(isImage){
        const payload={action:'image-api',name:draft.name,endpoint:draft.endpoint,model:draft.model??''};
        if(draft.id)payload.id=draft.id;
        if(imageKey.current?.value)payload.apiKey=imageKey.current.value;
        void save(payload,e.nativeEvent.submitter?.value==='models');
      }else{
        const {kind,requestId,revision,confirmRemove,backupIntent,returnRole,...value}=draft;void save({action:kind,...value});
      }
    }},h('fieldset',{disabled:busy},
      h('h3',null,draft.backupIntent&&!draft.id&&!draft.originalId?'添加备用渠道':(draft.id||draft.originalId?'编辑':'新增')+(draft.kind==='module'?'模块':'渠道')),
      draft.backupIntent&&!draft.id&&!draft.originalId&&h('p',{className:'ysu-directory-notice'},'主渠道异常时，系统会自动切换到这个渠道。保存后保留当前主渠道。'),
      draft.moduleId==='image' && (isImage || draft.kind==='channel') && !draft.imageSettingsLocked && !draft.binding && field('接入方式',h('select',{
        value:draft.kind,onChange:e=>start(e.target.value,{id:draft.id,moduleId:'image',name:draft.name,purpose:draft.purpose})},
        h('option',{value:'image-api'},'OpenAI 兼容生图接口'),h('option',{value:'channel'},'绑定已安装的扩展'))),
      isWorker&&field('提供方',h('select',{value:draft.provider,disabled:!!draft.id,onChange:e=>{
        const provider=e.target.value;if(provider==='extension'){start('channel',{moduleId:'agents'});return;}
        const meta=data.providers.find(x=>x.id===provider);setDraft(x=>({...x,provider,mode:meta.modes[0],endpoint:'',apiKey:'',requestId:crypto.randomUUID()}));}},
        ...data.providers.map(x=>h('option',{key:x.id,value:x.id},x.label)),!draft.id&&h('option',{value:'extension'},'已安装的扩展接口'))),
      field('名称',h('input',{autoFocus:true,required:true,maxLength:draft.kind==='module'?40:48,value:draft.name,onChange:e=>change('name',e.target.value)})),
      !isWorker&&!isImage&&field(draft.kind==='module'?'用途':'负责内容',h('input',{required:true,maxLength:250,value:draft.purpose,onChange:e=>change('purpose',e.target.value)})),
      isImage&&h(React.Fragment,null,
        field('接口地址',h('input',{type:'url',required:true,value:draft.endpoint??'',placeholder:'https://api.example.com/v1',
          onChange:e=>{const endpoint=e.target.value;setDraft(x=>({...x,endpoint,models:undefined,requestId:crypto.randomUUID()}));}})),
        field('API 密钥',h('input',{key:draft.id||'new-image-key',ref:imageKey,type:'password',autoComplete:'new-password',maxLength:2048,
          placeholder:draft.hasKey?'已保存，同一地址可留空':'填写此中转的密钥',
          onChange:()=>setDraft(x=>({...x,requestId:crypto.randomUUID()}))})),
        field('模型 ID',h('input',{'data-dir-key':'image-model',list:draft.models?.length?modelListId:undefined,value:draft.model??'',
          placeholder:'可先保存连接并读取模型',onChange:e=>change('model',e.target.value)})),
        !!draft.models?.length&&h('datalist',{id:modelListId},...draft.models.map(id=>h('option',{key:id,value:id})))),
      isWorker&&h(React.Fragment,null,
        field('连接方式',h('select',{value:draft.mode,onChange:e=>change('mode',e.target.value)},
          data.providers.find(x=>x.id===draft.provider)?.modes.includes('local')&&h('option',{value:'local'},'使用本机客户端配置'),h('option',{value:'api'},'自定义 API'))),
        draft.mode==='api'&&field(['codex','gpt'].includes(draft.provider)?'接口地址（Responses）':'接口地址（Anthropic Messages）',h('input',{type:'url',required:true,value:draft.endpoint,onChange:e=>change('endpoint',e.target.value),
          placeholder:['codex','gpt'].includes(draft.provider)?'Responses 接口根地址，通常以 /v1 结尾':'Anthropic Messages 服务根地址'})),
        draft.mode==='api'&&draft.provider==='claude'&&field('认证方式',h('select',{value:draft.auth||'key',onChange:e=>change('auth',e.target.value)},h('option',{value:'key'},'API Key'),h('option',{value:'bearer'},'Bearer Token'))),
        draft.mode==='api'&&field('API 密钥',h('input',{type:'password',autoComplete:'new-password',value:draft.apiKey,maxLength:2048,
          placeholder:draft.hasKey?'已保存；留空沿用同一地址的密钥':'输入该服务的密钥',onChange:e=>change('apiKey',e.target.value)})),
        h(WorkerModelField,{key:draft.provider+'-'+draft.mode,React,model:draft.model,mode:draft.mode,
          configured:Boolean(savedWorker),connectionChanged:Boolean(!savedWorker||!sameWorkerConnection),
          readModels:canReadWorkerModels?signal=>call(sessionId,'worker-models',{id:draft.id},signal):null,
          onChange:model=>change('model',model)}),
        h('details',null,h('summary',null,'本机路径'),
          draft.mode==='local'&&field('配置目录',h('input',{value:draft.home,placeholder:'留空沿用现有配置',onChange:e=>change('home',e.target.value)})),
        field('客户端程序',h('input',{value:draft.executable,placeholder:'自动查找，或填写完整 .exe 路径',onChange:e=>change('executable',e.target.value)})))),
      draft.kind==='channel'&&h(React.Fragment,null,
        field('所属模块',h('select',{value:draft.moduleId,onChange:e=>change('moduleId',e.target.value)},
          ...data.modules.filter(m=>m.id!=='extensions' || m.id===draft.moduleId).map(m=>h('option',{key:m.id,value:m.id},m.name)))),
        field('已安装的接口',h('select',{value:data.bindings.some(x=>x.id===draft.binding)?draft.binding:'',onChange:e=>change('binding',e.target.value)},
          h('option',{value:''},'待接入'),...data.bindings.map(x=>h('option',{key:x.id,value:x.id},x.name+' · '+x.id)))),
        !data.bindings.some(x=>x.id===draft.binding)&&field('扩展标识（可稍后填写）',h('input',{value:draft.binding||'',maxLength:81,placeholder:'例如 studio.images',onChange:e=>change('binding',e.target.value)}))),
      actions(h('button',{className:'ysu-directory-action',type:'submit',disabled:busy},busy?'处理中…':'保存'),
        isImage&&h('button',{className:'ysu-directory-action',type:'submit',value:'models',disabled:busy},'保存并读取模型'),button('取消',cancel),
        (draft.id||draft.originalId)&&button(draft.confirmRemove?'确认移除':('移除'+(draft.kind==='module'?'模块':'渠道')),
          ()=>draft.confirmRemove?void save({action:'remove-'+(isImage?'channel':draft.kind),id:draft.id||draft.originalId}):change('confirmRemove',true)))));
    const arrow=value=>h('span',{className:'ysu-directory-chevron','aria-hidden':true},value);
    function channelRow(ch){
      const expanded=channelId===ch.id;
      const editKey='edit-'+ch.id;
      const imageConnection=ch.imageSettings;
      const setupImage=group.id==='image' && ch.manual && !ch.binding;
      const edit=imageConnection||setupImage?()=>start('image-api',{
        id:ch.id,moduleId:'image',name:ch.name,purpose:ch.purpose,imageSettingsLocked:Boolean(imageConnection),
        ...(imageConnection && {endpoint:imageConnection.endpoint,model:imageConnection.model,hasKey:imageConnection.hasKey})
      },editKey):ch.settings?()=>start('worker',ch.settings,editKey):(ch.manual||ch.tool)?()=>start('channel',{
        id:ch.manual?ch.id:undefined,originalId:ch.id,name:ch.name,purpose:ch.purpose,moduleId:group.id,binding:ch.binding||''
      },editKey):null;
      const toggle=ch.settings?()=>save({action:'switch-worker',id:ch.id,value:!ch.enabled}):
        (ch.tool||imageConnection)&&ch.binding?()=>save({action:'switch',id:'ext.'+ch.binding,value:!ch.enabled}):null;
      const connection=imageConnection?[imageConnection.endpoint,imageConnection.model].filter(Boolean).join(' · '):
        ch.settings&&[ch.settings.mode==='api'?'自定义 API':'本机客户端',ch.settings.model].filter(Boolean).join(' · ');
      return h('div',{className:'ysu-directory-item',key:ch.id},
        h('button',{type:'button',className:'ysu-directory-row','data-dir-key':'channel-'+ch.id,'aria-expanded':expanded,disabled:busy,onClick:()=>{
          setChannelId(expanded?'':ch.id);setNotice('');
        }},
          h('span',{className:'ysu-directory-copy'},h('strong',null,ch.name),ch.purpose&&h('small',null,ch.purpose)),
          h('span',{className:'ysu-directory-meta','data-state':ch.state},[ch.roleLabel,ch.label].filter(Boolean).join(' · ')),arrow(expanded?'⌄':'›')),
        expanded&&h('div',{className:'ysu-directory-detail'},
          ch.reason&&h('p',null,ch.reason),ch.action&&h('p',null,ch.action),
          ch.roleNames?.length&&h('small',null,'承担角色　'+ch.roleNames.join('、')),
          ch.fallbackTo?.length&&h('small',null,'故障时切换到　'+ch.fallbackTo.join('、')),
          ch.autoFailover&&h('small',null,'自动切换条件　连接失败、响应超时、服务暂时异常'),
          connection&&h('small',null,connection),(ch.capabilities?.summary||ch.settings?.capabilities?.summary)&&h('small',null,ch.capabilities?.summary||ch.settings.capabilities.summary),
          ch.lastObservedAt&&h('small',null,'最近一次检查　'+new Date(ch.lastObservedAt).toLocaleString()),
          (edit||toggle)&&actions(edit&&button(imageConnection?(imageConnection.hasKey?'编辑连接':'填写密钥'):setupImage?'配置生图接口':ch.settings?'编辑连接':'编辑渠道',edit,editKey),
            toggle&&button(ch.enabled?'停用渠道':'启用渠道',toggle))));
    }
    const moduleList=data&&h('div',{className:'ysu-directory-list'},
      ...modules.map(m=>h('div',{className:'ysu-directory-item',key:m.id},
        h('button',{className:'ysu-directory-row',type:'button','data-dir-key':'module-'+m.id,onClick:()=>navigate(m.id)},
          h('span',{className:'ysu-directory-copy'},h('strong',null,m.name),(m.custom||m.id==='agents')&&m.purpose&&h('small',null,m.purpose)),
          h('span',{className:'ysu-directory-meta'},m.enabled===false?'已关闭 · '+m.counts.total+' 个渠道':m.counts.total?channelCounts(m.counts):'暂无渠道'),arrow('›')))),
      actions(button('新建渠道模块',()=>start('module',{},'new-module'),'new-module'),button('刷新渠道状态',()=>void read(true))));
    function roleForm(){
      const members=(modules.find(m=>m.id==='agents')?.channels??[]).filter(ch=>ch.provider);
      const choices=members.filter(ch=>ch.enabled!==false),ids=draft.workerIds;const fullExecutor=choices.some(ch=>ids.includes(ch.id)&&(ch.capabilities||ch.settings?.capabilities)?.executeCommands&&(ch.capabilities||ch.settings?.capabilities)?.executeRemovals);
      function replace(index,id){const next=ids.slice(),other=next.indexOf(id);if(!id)next.splice(index,1);
        else {if(other!==-1&&other!==index)next[other]=next[index];next[index]=id;}change('workerIds',next);}
      return h('form',{className:'ysu-directory-form',onSubmit:e=>{e.preventDefault();void save({action:'role',role:draft.role,workerIds:ids});}},
        h('fieldset',{disabled:busy},h('h3',null,draft.label+'渠道'),h('p',{className:'ysu-directory-notice'},draft.role==='execute'?'按主用、备用顺序选择能完成当前任务的成员。命令与删除操作需要具备对应能力的成员。':'主用不可用时，按备用顺序切换。'),h('p',{className:'ysu-directory-notice'},'变更用于尚未开始的工序；已经执行的工单仍绑定原成员。'),draft.role==='execute'&&!fullExecutor&&h('p',{className:'ysu-directory-notice'},'当前分工可用于文字或文件任务；含命令或删除操作的任务需要追加具备对应能力的备用成员。'),
          ...ids.map((id,i)=>h('label',{className:'ysu-directory-field',key:i},i?'备用 '+i:'主用',h('select',{value:id,required:true,onChange:e=>replace(i,e.target.value)},
            i>0&&h('option',{value:''},'移除这项备用'),...members.map(ch=>h('option',{key:ch.id,value:ch.id,disabled:ch.enabled===false},ch.name+(ch.enabled===false?'（已停用）':'')+(draft.role==='execute'&&(ch.capabilities||ch.settings?.capabilities)?.executeCommands===false?'（文件编写，不执行命令）':''))),!choices.some(ch=>ch.id===id)&&h('option',{value:id},'请选择已启用成员')))),
          h('p',{className:'ysu-directory-notice'},'已登记 '+members.length+' 位成员 · 当前 '+Math.max(0,ids.length-1)+' 位备用。可不设备用，也可按顺序加入所有已启用成员。'),
          button('新增成员并加入当前分工',()=>start('worker',{returnRole:{role:draft.role,label:draft.label,workerIds:ids.slice()}},'role-'+draft.role),'add-role-member'),
          choices.some(ch=>!ids.includes(ch.id))&&field(ids.length?'追加备用':'选择主用',h('select',{value:'',onChange:e=>replace(ids.length,e.target.value)},h('option',{value:''},'选择成员'),...choices.filter(ch=>!ids.includes(ch.id)).map(ch=>h('option',{key:ch.id,value:ch.id},ch.name)))),
          actions(h('button',{className:'ysu-directory-action',type:'submit',disabled:busy||!ids.length||ids.some(id=>!choices.some(ch=>ch.id===id))},'保存'),button('取消',cancel))));
    }
    const roleRows=(data?.failover?.roles??[]).map(role=>h('div',{className:'ysu-directory-item',key:role.id},
      h('button',{className:'ysu-directory-row',type:'button',disabled:!data.editable||busy,'data-dir-key':'role-'+role.id,onClick:()=>start('role',{moduleId:'agents',role:role.id,label:role.label,workerIds:role.candidates.filter(x=>x.enabled!==false).map(x=>x.id)},'role-'+role.id)},
        h('span',{className:'ysu-directory-copy'},h('strong',null,role.label),role.assignment?.summary&&h('small',null,role.assignment.summary)),h('span',{className:'ysu-directory-meta'},role.candidates.map(x=>x.name+(x.enabled===false?'（停用）':'')).join(' → ')||'未分配'),arrow('›'))));
    const groupDetails=group&&h('section',{className:'ysu-directory-group','aria-label':group.name},
      button('‹ 所有模块',()=>navigate(''),'back',{className:'ysu-directory-back'}),
      h('h3',null,group.name,group.enabled===false?' · 已关闭':''),
      group.id==='agents'&&h(React.Fragment,null,h('h3',null,'角色分工'),...roleRows,h('h3',null,'成员连接')),
      ...group.channels.map(channelRow),
      !group.channels.length&&h('p',null,'尚未添加渠道。'),
      actions(data.editable&&group.id==='agents'&&button('添加成员',()=>start('worker',{moduleId:group.id},'add'),'add'),
        group.id!=='extensions'&&group.id!=='agents'&&button(group.id==='image'?'添加接口':'添加渠道',()=>start(group.id==='image'?'image-api':'channel',{moduleId:group.id},'add'),'add'),
        group.custom&&button('编辑模块',()=>start('module',{id:group.id,name:group.name,purpose:group.purpose},'edit-module'),'edit-module'),
        group.id!=='agents'&&group.id!=='extensions'&&button(group.enabled?'停用模块':'启用模块',()=>save({action:'switch',id:group.id,value:!group.enabled}))));
    if(selectedRole){
      const role=data?.failover?.roles?.find(row=>row.id===selectedRole);
      return h('div',{className:'ysu-directory',ref:container},
        draft?form:data&&h('div',null,
          role?h(React.Fragment,null,
            h('p',null,role.candidates.map(x=>x.name+(x.enabled===false?'（停用）':'')).join(' → ')||'未分配'),
            data.editable?h(React.Fragment,null,
              button('编辑角色分工',()=>start('role',{moduleId:'agents',role:role.id,label:role.label,workerIds:role.candidates.filter(x=>x.enabled!==false).map(x=>x.id)})),
              h('small',null,'变更用于尚未开始的工序。')):h('small',null,'当前会话只能查看分工。')):
            h('p',null,'没有读取到该角色分工。')),
        !data&&!error&&h('p',{role:'status'},'正在读取角色配置…'),
        error&&h('div',{role:'alert'},error,' ',draft?button('取消编辑并刷新',()=>{cancel();void read(true);}):button('重新读取',()=>void read(true))),
        notice&&!error&&h('div',{className:'ysu-directory-notice',role:'status'},notice));
    }
    return h('section',{className:'ysu-directory',ref:container},
      h('button',{className:'ysu-directory-heading',type:'button','aria-expanded':open,onClick:()=>{
        setOpen(!open);if(!open&&!draft)void read();
      }},h('strong',null,'能力与渠道'),h('span',{className:'ysu-directory-meta'},head),arrow(open?'⌄':'›')),
      open&&h('div',{className:'ysu-directory-body'},draft?form:group?groupDetails:moduleList,
        !data&&!error&&h('p',{role:'status'},'正在读取模块和渠道…'),
        error&&h('div',{role:'alert'},error,' ',draft?button('取消编辑并刷新',()=>{cancel();void read(true);}):button('重新读取',()=>void read(true))),
        notice&&!error&&h('div',{className:'ysu-directory-notice',role:'status'},notice)));
  }

  function ago(sec) {
    if (sec === null || sec === undefined) return ''
    if (sec < 60) return '刚刚'
    const m = Math.round(sec / 60)
    if (m < 60) return m + ' 分钟前'
    const h = Math.floor(m / 60)
    if (h < 24) return h + ' 小时前'
    return Math.floor(h / 24) + ' 天前'
  }

function TaskStageReceipt({React,stage,native,deliveryFileList,hint=detail=>({title:detail})}) {
  const h=React.createElement;
  const {plan,evidence,review,report}=native;
  const preview=value=>h('span',{className:'ysu-task-summary',...hint(value,true)},taskLineSummary(value,68));
  const paragraph=value=>{
    if(!value)return null;
    const summary=taskLineSummary(value,68);
    if(summary===value)return h('p',null,preview(value));
    return h('details',null,h('summary',{...hint(value)},h('span',{className:'ysu-task-summary-inline'},summary)),h('p',{className:'ysu-long'},value));
  };
  const list=(label,items,format=value=>value,tag='ul')=>{
    if(!Array.isArray(items)||!items.length)return null;
    const lines=h(tag,null,items.map((item,index)=>{
      const value=format(item);
      return h('li',{key:index},typeof value==='string'?preview(value):value);
    }));
    if(items.length>3&&stage.key!=='review')return h('details',null,h('summary',null,label+' · '+items.length+' 项'),lines);
    return h(React.Fragment,null,h('h4',null,label),lines);
  };
  const commandResult=c=>Number.isInteger(c.exitCode)?'退出码 '+c.exitCode:c.status==='unobserved'?'没有匹配的运行记录':'未记录退出码';
  let body=stage.detail?paragraph(stage.detail):null;
  if(stage.key==='plan'&&plan) body=h(React.Fragment,null,list('规划步骤',plan.steps,undefined,'ol'),
    list('计划交付',plan.files),list('计划删除',plan.removeFiles),list('验收检查',plan.checks,c=>[c.label,c.argv?.join(' ')].filter(Boolean).join(' · ')));
  if(stage.key==='execute'&&evidence) body=h(React.Fragment,null,
    paragraph(evidence.text),deliveryFileList??list('交付文件',evidence.files,f=>f.path),list('删除记录',evidence.removed,f=>f.path+' · '+(f.beforeSha256?'已删除':'原已不存在')),
    list('运行命令',evidence.commands,c=>(c.command||'命令')+' · '+commandResult(c)),
    list('验收检查',evidence.checks,c=>c.output?h('details',null,
      h('summary',{...hint(c.label+' · '+commandResult(c))},h('span',{className:'ysu-task-summary-inline'},
        taskLineSummary(c.label+' · '+commandResult(c),68))),
      h('pre',{className:'ysu-long'},c.output.text+(c.output.truncated?'\n（输出已截短）':''))):c.label+' · '+commandResult(c)),
    list('已清理的空目录',evidence.removedDirs,d=>d.path),list('待清理的目录',evidence.remainingDirs),
    list('待核实',evidence.incomplete),list('缺少的文件',evidence.missing),list('尚未删除',evidence.remaining),
    list('调用渠道',evidence.channels?.receipts,r=>[r.name,r.summary].filter(Boolean).join(' · ')));
  if(stage.key==='review'&&review) body=h(React.Fragment,null,paragraph(review.summary),list('整改清单',review.issues,undefined,'ol'));
  if(stage.key==='report'&&report) body=paragraph(report.at?'DeepSeek 已在主聊天汇报 · '+new Date(report.at).toLocaleString():'DeepSeek 已在主聊天汇报。');
  return h('div',{className:'ysu-evidence','aria-label':stage.label+'详情'},body||paragraph('尚未收到'+stage.label+'的回执。'));
}

function TaskStub({React,stages,action}) {
  const h=React.createElement;
  const active=stages.findIndex(s=>['current','blocked','paused','returned'].includes(s.state));
  const pending=stages.findIndex(s=>s.state!=='complete');
  const index=active>=0?active:pending>=0?pending:stages.length-1;
  const phase=stages[index];
  const label=phase?.sealLabel||({plan:'规划',execute:'执行',review:'独立复核',report:'交回'})[phase?.key];
  if(!label&&!action)return null;
  const digits=n=>String(n).padStart(2,'0');
  return h('span',{className:'yb-ticket','aria-hidden':true,'data-yunshu-seal':label?phase.key:undefined},
    label&&h('span',{className:'yb-ticket-progress'},digits(index+1)+' / '+digits(stages.length)),
    h('span',{className:'yb-ticket-label'},action||label));
}
function TicketNumber({React,value}) {
  if(typeof value!=='string'||!value)return null;
  const h=React.createElement;
  return h('span',{className:'yb-ticket-number',title:value},value.length>25?'…'+value.slice(-16):value);
}

function PocketChoice({React,choice,detail=false,returnToChat}) {
  const h=React.createElement;
  const options=detail&&Array.isArray(choice.options)?choice.options.filter(v=>typeof v==='string'):null;
  return h('div',{className:'yb-pocket-choice'},
    h('div',null,h('p',null,choice.question||'请在原主聊天查看这次选择。'),
      options?.length>0&&h('ol',{'aria-label':'工单列出的选项'},options.map((v,i)=>h('li',{key:i},v)))),
    typeof returnToChat==='function'&&h('button',{type:'button',className:'yb-return-chat',onClick:returnToChat},'回原聊做选择'));
}

function TaskWriterHandoff({React,sessionId,runId,call,busy,refresh,readback}){
  const h=React.createElement,[display,setDisplay]=React.useState(null),[armed,setArmed]=React.useState(false);
  const epoch=React.useRef(null),sending=React.useRef(null),confirmButton=React.useRef(null),entryButton=React.useRef(null);
  const candidate=v=>v?.runId===runId&&typeof v.toMemberId==='string'&&/^[a-zA-Z0-9_-]{1,80}$/u.test(v.toMemberId)&&
    typeof v.toMemberName==='string'&&v.toMemberName.trim()&&Number.isSafeInteger(v.generation)&&v.generation>0;
  const receiptText={pending:'接任处理中', 'readback-ready':'已接任 · 原回执可核对',held:'接任已登记 · 原回执待核对'};
  const reasonText={
    'original-ticket-not-ready':'原工单状态已变化。','original-ticket-changed':'原工单版本已变化，请重新核对。',
    'writer-handoff-basis-changed':'工单或备用成员已变化，请重新核对。',
    'named-backup-not-matched':'备用成员已变化，请重新核对。',
    'original-workspace-version-changed':'项目文件已变化，请重新核对。',
    'original-writer-busy':'原工单已有执行在途。','writer-handoff-already-applied':'接任已登记，请核对原回执。',
    'writer-handoff-explicit-local-connection-required':'备用成员的本机连接不可用。',
    'token-usage-unknown':'原执行用量待核对，未接任。','token-budget-reached':'本单执行预算已用完。',
    'run-limit-reached':'本单执行次数已用完。',
  };
  async function observe(current,{show=false,error='',allowReady=true}={}){
    try{
      const value=await call(sessionId,'list-writer-handoff',{runId},current.read.signal);
      if(epoch.current!==current)return;
      if(candidate(value)&&value.eligible===false&&value.reason==='writer-handoff-already-applied'&&Object.hasOwn(receiptText,value.writerStatus)){
        setDisplay({kind:'receipt',value});
      }else if(allowReady&&candidate(value)&&value.eligible===true&&/^[a-f0-9]{64}$/u.test(value.basis??'')){
        setDisplay({kind:'ready',value,error});
      }else{
        setDisplay(show?{kind:'check',error:error||reasonText[value?.reason]||'本次接任结果待核对。'}:null);
      }
    }catch(e){
      if(epoch.current===current)setDisplay(show?{kind:'check',error:error||clientMessage(e)}:null);
    }
  }
  React.useEffect(()=>{
    const current={read:new AbortController()};
    epoch.current=current;
    setDisplay(null);setArmed(false);
    void observe(current);
    return ()=>{if(epoch.current===current)epoch.current=null;current.read.abort();};
  },[sessionId,runId,call]);
  React.useLayoutEffect(()=>{if(armed)confirmButton.current?.focus({preventScroll:true});},[armed]);
  async function submit(){
    const current=epoch.current,row=display?.kind==='ready'?display.value:null;
    if(busy||!armed||!row||!current||sending.current)return;
    sending.current=current;setArmed(false);setDisplay({kind:'sending',value:row});
    const payload={runId,memberId:row.toMemberId,basis:row.basis};
    let error='',allowReady=true,applySent=false;
    try{
      const confirmed=await call(sessionId,'confirm-writer-handoff',payload);
      if(epoch.current!==current)return;
      if(confirmed?.runId!==runId||confirmed.confirmed!==true||confirmed.basis!==row.basis||confirmed.toMemberId!==row.toMemberId){
        error=reasonText[confirmed?.reason]||'未核实本次接任确认。';
      }else{
        // Closing this detail before confirmation returns must not launch it.
        // Once the apply is sent, the original ticket (not the pane) owns it.
        applySent=true;allowReady=false;
        const applied=await call(sessionId,'apply-writer-handoff',payload);
        if(applied?.runId===runId&&applied.applied===false&&applied.reason!=='writer-handoff-already-applied'){
          allowReady=true;error=reasonText[applied.reason]||'接任未启动，请重新核对。';
        }
      }
    }catch(e){error=clientMessage(e);}
    finally{
      if(epoch.current===current)await observe(current,{show:true,error,allowReady});
      if(sending.current===current)sending.current=null;
      if(applySent)void refresh?.();
    }
  }
  const reread=()=>{
    const current=epoch.current;
    if(!current||sending.current)return;
    sending.current=current;
    void observe(current,{show:true,allowReady:false}).finally(()=>{if(sending.current===current)sending.current=null;void refresh?.();});
  };
  if(!display)return null;
  const {kind,value,error}=display;
  const button=(label,onClick,props={})=>h('button',{type:'button',onClick,disabled:busy||kind==='sending',...props},label);
  return h('section',{className:'yb-handoff','aria-label':'执行接任','data-writer-handoff':kind,'aria-busy':kind==='sending'},
    value&&h('div',{className:'yb-role-copy'},h('small',null,'备用成员'),h('strong',null,value.toMemberName)),
    kind==='ready'&&(armed?h('div',{className:'ysu-controls'},button('确认接任',()=>void submit(),{ref:confirmButton}),
        button('取消',()=>{setArmed(false);requestAnimationFrame(()=>entryButton.current?.focus({preventScroll:true}));})):
      h('div',{className:'ysu-controls'},button('接任',()=>setArmed(true),{ref:entryButton}))),
    kind==='sending'&&h('p',{role:'status'},'接任处理中…'),
    kind==='receipt'&&h('p',{role:'status'},receiptText[value.writerStatus]),
    kind==='receipt'&&value.writerStatus==='readback-ready'&&readback&&
      h('div',{className:'ysu-controls'},button('核对原写入回执',readback)),
    error&&h('p',{role:'alert'},error),
    (kind==='check'||kind==='receipt'&&value.writerStatus!=='readback-ready')&&h('div',{className:'ysu-controls'},button('重新读取',reread)));
}

function TaskExecution({React,native:v,view,openRole,stale=false,handoff}){
  const h=React.createElement;
  const receipts={plan:v.plan,execute:v.evidence,review:v.review};
  const stageLabels={plan:'规划',execute:'执行',review:'独立审核'};
  const brief=value=>typeof value==='string'&&Array.from(value.trim().replace(/\s+/gu,' ')).slice(0,115).join('');
  const active=stale?undefined:v.roleActivity;
  const roles=view.stages.filter(stage=>Object.hasOwn(stageLabels,stage.key)).flatMap(stage=>{
    const {key}=stage, receipt=receipts[key];
    const receiptName=receipt?.workerName||({codex:'Codex',claude:'Claude'})[receipt?.provider]||receipt?.provider;
    const isActive=active?.role===key;
    const name=isActive?active.name:receiptName||v.roleNames?.[key];
    if(!name||name==='未分配')return [];
    // A host-confirmed fault belongs to the configured member, never the historical receipt's member.
    const fault=!stale&&!receiptName&&Object.hasOwn(v.roleFaults??{},key)&&v.roleFaults[key]===true;
    const knownStage=stage.state==='complete'||stage.state==='returned'||stage.state==='waiting'&&v.stage&&v.stage!==key;
    const state=isActive?'active':fault?'fault':active!==undefined&&knownStage?'idle':'unknown';
    return [{key,name,state}];
  });
  const entries=[
    v.report&&['DeepSeek 汇报','已在原主聊天汇报。',v.report.at],
    v.review&&['独立审核',v.review.decision==='approved'?'审核通过。':v.review.decision==='changes_requested'||v.phase==='changes_requested'?'退回整改。':'',
      null,brief(v.review.summary)],
    v.evidence&&['执行',brief(v.evidence.text)||'已有执行回执。'],
    v.plan&&['规划',brief(v.plan.summary)||'已交回规划。']
  ].filter(Boolean);
  return h('div',{className:'yb-folio-body yb-execution-grid'},
    h('section',{'aria-label':'协作角色'},h('h4',null,'协作角色'),roles.length?
      h('ul',null,roles.map(({key,name,state})=>h('li',{key},
        h(openRole?'button':'div',{'data-role-id':key,'data-role-state':state,
          ...(openRole?{type:'button',onClick:()=>openRole(key)}:{})},
          h('span',{className:'yb-role-copy'},h('strong',null,name),h('small',null,stageLabels[key])),
          h('span',{className:'yb-role-state'},{active:'执行中',fault:'故障',idle:'本单空闲',unknown:'状态待核对'}[state]))))):
      h('p',null,'尚无已分配角色。'),handoff),
    h('section',{'aria-label':'执行记录'},h('h4',null,'执行记录'),entries.length?
      h('ul',null,entries.map(([label,result,time,detail])=>h('li',{className:'yb-event',key:label},
        h('strong',null,label),time&&h('time',{dateTime:time},new Date(time).toLocaleString()),
        (result||detail)&&h('p',null,[result,detail].filter(Boolean).join(' '))))):
      h('p',null,'尚无执行回执。')));
}

function deliveryTextFiles(sessionId,task) {
  const v=task.native;
  const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value);
  if(typeof sessionId!=='string'||!/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}$/u.test(sessionId)||
    typeof task.id!=='string'||!/^r-ui-[a-f0-9-]{36}$/u.test(task.id)||!digest(task.previewBinding)||
    !['approved','reported'].includes(v?.phase)||v.leaseHold||v.commandHeld||v.revisionStale||!Array.isArray(v.evidence?.files))return null;
  const counts=new Map();
  for(const file of v.evidence.files)if(typeof file?.path==='string'){
    const key=file.path.toLowerCase();counts.set(key,(counts.get(key)??0)+1);
  }
  const eligible=new Map();
  for(const file of v.evidence.files){
    const path=file?.path;
    if(typeof path!=='string'||!path||path.length>500||/[\\:<>"|?*\u0000-\u001f\u007f]/u.test(path)||
      !/\.(?:txt|md|json)$/iu.test(path)||path.split('/').some(p=>!p||p.startsWith('.')||p.endsWith('.')||p.endsWith(' '))||
      counts.get(path.toLowerCase())!==1||!digest(file.sha256))continue;
    eligible.set(path,file.sha256);
  }
  return eligible.size?eligible:null;
}

function DeliveryTextFileList({React,sessionId,runId,previewBinding,files,eligible,call}) {
  const h=React.createElement, [read,setRead]=React.useState(null), flight=React.useRef(null), textId=React.useId();
  const cancel=()=>{const pending=flight.current;flight.current=null;pending?.abort();};
  // The keyed list owns this request. Unmount also covers closing the card or changing session/version.
  React.useLayoutEffect(()=>cancel,[]);
  async function open(path) {
    const sha256=eligible.get(path);
    if(!sha256)return;
    if(read?.path===path&&read.phase!=='unavailable'){cancel();setRead(null);return;}
    cancel();
    const controller=new AbortController(),requestId=crypto.randomUUID();
    const live=()=>flight.current===controller&&!controller.signal.aborted;
    flight.current=controller;setRead({path,phase:'loading'});
    try {
      const value=await call(sessionId,'read-chat-delivery-file',{runId,path,expectedPreview:previewBinding,requestId},controller.signal);
      if(!live())return;
      const limit=256*1024;
      const matched=value?.runId===runId&&value.path===path&&value.previewBinding===previewBinding&&value.requestId===requestId&&
        value.sha256===sha256&&typeof value.text==='string'&&value.text.length<=limit&&new TextEncoder().encode(value.text).byteLength<=limit;
      setRead(matched?{path,phase:'ready',text:value.text}:{path,phase:'unavailable'});
    }catch{if(live())setRead({path,phase:'unavailable'});}
    finally{if(live())flight.current=null;}
  }
  const list=h('ul',null,files.map((file,index)=>{
    const path=file?.path,expanded=read?.path===path&&read.phase!=='unavailable';
    return h('li',{key:index},eligible.has(path)?h('button',{type:'button','aria-expanded':expanded,
      'aria-controls':expanded?textId:undefined,onClick:()=>open(path)},(expanded?'收起 ':'预览 ')+path):path);
  }));
  const body=h(React.Fragment,null,list,read&&h('div',{id:textId},
    read.phase==='ready'?h('pre',{className:'ysu-delivery-text',tabIndex:0,'aria-label':'文件预览：'+read.path},read.text):
      h('p',{role:'status'},read.phase==='loading'?'正在读取 '+read.path+'…':'未能核对 '+read.path+' 的当前版本。')));
  return files.length>3?h('details',{onToggle:event=>{
    if(!event.currentTarget.open){cancel();setRead(null);}
  }},h('summary',null,'交付文件 · '+files.length+' 项'),body):
    h(React.Fragment,null,h('h4',null,'交付文件'),body);
}

function useTaskHoverDetails(React) {
  const h=React.createElement;
  const tip=React.useRef(null), timeout=React.useRef(null);
  const native=typeof HTMLElement!=='undefined'&&typeof HTMLElement.prototype.showPopover==='function';
  const cancel=()=>clearTimeout(timeout.current);
  const close=()=>{
    cancel();
    const node=tip.current;
    if(node?.matches(':popover-open'))node.hidePopover();
  };
  const leave=()=>{cancel();timeout.current=setTimeout(close,135);};
  React.useLayoutEffect(()=>{
    if(!native)return;
    const onScroll=event=>{if(event.target!==tip.current)close();};
    window.addEventListener('scroll',onScroll,true);
    window.addEventListener('resize',close);
    return ()=>{close();window.removeEventListener('scroll',onScroll,true);window.removeEventListener('resize',close);};
  },[native]);
  const hint=(detail,focusable=false)=>{
    if(!detail)return {};
    if(!native)return {title:detail};
    const show=event=>{
      const node=tip.current;
      if(!node?.isConnected)return;
      cancel();
      node.textContent=detail;
      if(!node.matches(':popover-open'))node.showPopover();
      const trigger=event.currentTarget.getBoundingClientRect();
      const {width,height}=node.getBoundingClientRect();
      const {clientWidth,clientHeight}=node.ownerDocument.documentElement;
      node.style.left=Math.max(8,Math.min(trigger.left,clientWidth-width-8))+'px';
      const bottom=trigger.bottom+4;
      const top=bottom+height<=clientHeight-8?bottom:trigger.top-height-4;
      node.style.top=Math.max(8,Math.min(top,clientHeight-height-8))+'px';
    };
    return {onMouseEnter:show,onMouseLeave:leave,onFocus:show,onBlur:leave,
      onKeyDown:event=>{if(event.key==='Escape')close();},
      'aria-description':detail,...(focusable?{tabIndex:0}:{})};
  };
  const tooltip=native?h('div',{ref:tip,className:'ysu-task-hint',popover:'manual',role:'tooltip',
    'aria-hidden':true,onMouseEnter:cancel,onMouseLeave:leave}):null;
  return {hint,tooltip,close};
}

function TaskFocusCard({React,task,tasks,chooseTask,act,cancelRead,busy,read,revision,setRevision,waiting,returnToChat,readOnly=false,sessionId,call,refresh,
  roleDirectory,registerTaskBack,staleRoles=false,initialPane='progress',onPaneChange}) {
  const h=React.createElement, v=task.native??{}, view=taskCardView(task,tasks);
  const {hint,tooltip,close:closeHint}=useTaskHoverDetails(React);
  const long=v.longPlan&&longPlanView(v.longPlan,v.phase);
  const planWait=readOnly&&(view.schedule?.progressHold||(long?.label==='在途待核对'?long.label:null));
  const visibleStages=planWait?view.stages.map(item=>
    item.state==='current'?{...item,state:'blocked',stateLabel:planWait}:item):view.stages;
  const [pane,setPane]=React.useState(initialPane),[roleConfig,setRoleConfig]=React.useState('');
  const detailHeading=React.useRef(null),executionRoot=React.useRef(null),detailOrigin=React.useRef(null);
  const [expandedStage,setExpandedStage]=React.useState('');
  const [documentView,setDocumentView]=React.useState('');
  const [criterionIndex,setCriterionIndex]=React.useState(0);
  const textFiles=!readOnly&&documentView==='delivery'&&typeof call==='function'?deliveryTextFiles(sessionId,task):null;
  const roleAllowed=Boolean(roleDirectory&&!readOnly&&!view.schedule&&!v.audition&&!v.commandHeld&&!v.revisionStale&&v.workflow);
  const shownRole=roleAllowed&&roleConfig;
  const execution=pane==='execution';
  const communications=pane==='communications';
  const rememberPane=id=>{
    setPane(id);onPaneChange?.(id);
  };
  const setTaskPane=id=>{
    closeHint();
    cancelRead();setShowOriginal(false);setDocumentView('');setExpandedStage('');rememberPane(id);
  };
  const subpage=shownRole?'角色配置':!readOnly&&registerTaskBack&&expandedStage?'阶段详情':
    !readOnly&&registerTaskBack&&documentView==='requirements'?'验收标准':'';
  const leaveDetail=React.useCallback(()=>{
    setRoleConfig('');setExpandedStage('');setDocumentView('');
  },[]);
  React.useLayoutEffect(()=>{
    if(subpage){
      detailHeading.current?.focus({preventScroll:true});
      return registerTaskBack?.(leaveDetail,subpage);
    }
    if(detailOrigin.current){
      const {selector,scroller,scrollTop}=detailOrigin.current;
      if(scroller?.isConnected)scroller.scrollTop=scrollTop;
      const target=executionRoot.current?.querySelector(selector)||executionRoot.current?.querySelector('.yb-folio-tabs button');
      target?.focus({preventScroll:true});
      detailOrigin.current=null;
    }
  },[subpage,registerTaskBack,leaveDetail]);
  const rememberDetail=selector=>{
    const scroller=executionRoot.current?.closest('.ysd-pbody');
    detailOrigin.current={selector,scroller,scrollTop:scroller?.scrollTop??0};
  };
  const openRole=key=>{cancelRead();rememberDetail('[data-role-id="'+key+'"]');setRoleConfig(key);};
  const [showOriginal,setShowOriginal]=React.useState(false);
  const impactId=React.useId();
  const slot=view.narrationSlot;
  const impact=slot?.preview===true;
  const finalStatus=v.finalQuality?.status;
  const ownerStep=roleDirectory&&!slot&&!view.schedule&&visibleStages.length&&
    (finalStatus||['awaiting_final_owner','final_owner_rejected'].includes(v.phase))
    ?{key:'owner',label:'本人验收',state:finalStatus==='accepted'?'complete':
      finalStatus==='rejected'||v.phase==='final_owner_rejected'?'returned':v.phase==='awaiting_final_owner'?'current':'waiting',
      stateLabel:finalStatus==='accepted'?'已认可':finalStatus==='rejected'||v.phase==='final_owner_rejected'?'已退回':
        v.phase==='awaiting_final_owner'?'待本人验收':'待核对',
      detail:finalStatus==='accepted'?'原工单已记录本人验收。':'验收以原主聊天确认的成品版本为准。'}:null;
  const stageRows=ownerStep?[...visibleStages.filter(s=>s.key!=='report'),ownerStep]:visibleStages;
  const stage=stageRows.find(s=>s.key===expandedStage);
  const stageName=s=>({plan:'规划',execute:'执行',review:'独立审核',report:'DeepSeek 汇报'})[s.key]||s.label;
  const button=(label,onClick,disabled=false)=>h('button',{type:'button',onClick,disabled:busy||disabled},label);
  const nav=(label,id)=>tasks.some(row=>row.id===id)&&button(label,()=>chooseTask(id));
  const linkedChild=v.childId||tasks.find(row=>row.id!==task.id&&row.native?.parentId===task.id)?.id;
  const childId=slot?null:linkedChild;
  const parentReview=view.parent?.native?.review;
  const priorSummary=parentReview?.summary||v.corrections?.[0], priorIssues=parentReview?.issues??v.corrections?.slice(1)??[];
  const states={current:'进行中',complete:'已交回',waiting:'等待',paused:'暂停',returned:'退回整改',blocked:'受阻'};
  const routeLabel=readOnly||view.schedule||v.leaseHold||v.nativeReadback==='held'?'':v.nativeReadback==='checkable'&&v.canRetry?'核对原写入回执':({ready:'交给 DeepSeek 派单',approved:'请 DeepSeek 汇报',changes_requested:'请 DeepSeek 建整改单'})[v.phase]||(v.canRetry?'接续工单':'');
  const handoff=!readOnly&&!view.schedule&&!v.longPlan&&!slot&&!staleRoles&&v.workflow&&!v.parentId&&!childId&&
    v.stage==='execute'&&v.plan?.files?.length>0&&['interrupted','blocked'].includes(v.phase)&&typeof call==='function'&&
    h(TaskWriterHandoff,{React,sessionId,runId:task.id,call,busy,refresh,
      readback:()=>act('reconcile-writer-handoff')});
  const canPause=!readOnly&&!view.schedule&&v.workflow&&!childId&&!['reported','paused','stale','changes_requested'].includes(v.phase);
  const canPreview=v.workflow?!v.audition&&v.phase!=='paused'&&(v.plan||v.evidence||v.review):['review','done'].includes(v.phase);
  const fact=(label,content)=>h('div',{className:'ysu-fact'},h('span',null,label),content);
  const brief=(value,max=56)=>h('span',{className:'ysu-task-summary',...hint(value,true)},taskLineSummary(value,max));
  const showStage=key=>{
    closeHint();
    rememberPane('progress');cancelRead();setShowOriginal(false);
    if(registerTaskBack&&!readOnly)rememberDetail('[data-stage-key="'+key+'"]');
    setExpandedStage(prev=>prev===key?'':key);setDocumentView('');
  };
  const showCriterion=index=>{
    closeHint();
    cancelRead();setShowOriginal(false);setExpandedStage('');setCriterionIndex(index);
    if(registerTaskBack&&!readOnly)rememberDetail('[data-criterion-index="'+index+'"]');
    setDocumentView('requirements');
  };
  const inspect=(id,label,hint)=>h('button',{type:'button','aria-expanded':documentView===id,
    onClick:()=>{cancelRead();setShowOriginal(false);setDocumentView(previous=>previous===id?'':id);setExpandedStage('');}},label,hint&&h('small',null,hint));
  const acceptance = typeof v.acceptance==='string'?v.acceptance.trim():'';
  const numbered = [...acceptance.matchAll(/(?:^|[\s；;。])([1-9]\d?)[.、）)](?!\d)\s*/gu)];
  const criteriaCount = numbered.length>1 && numbered.every((m,i)=>Number(m[1])===i+1)?numbered.length:0;
  const criteria=criteriaCount?numbered.map((m,i)=>acceptance.slice(m.index+m[0].length,numbered[i+1]?.index).trim()):[acceptance];
  const requirements=criteriaCount?h(React.Fragment,null,
    acceptance.slice(0,numbered[0].index).trim()&&h('p',null,acceptance.slice(0,numbered[0].index).trim()),
    h('ol',{className:'ysu-criteria'},criteria.map((line,i)=>h('li',{key:i},line)))):
    h('p',{className:'ysu-long'},acceptance||'这张工单没有记录验收标准。');
  const deliverySummary = [Array.isArray(v.evidence?.files) && v.evidence.files.length+' 个文件',
    Array.isArray(v.evidence?.commands) && v.evidence.commands.length+' 条命令'].filter(Boolean).join(' · ');
  const requirementsSection=h('section',{className:'ysu-doc-body','aria-label':'验收要求详情'},
    subpage==='验收标准'&&criteria[criterionIndex]?(criteriaCount>1&&h('details',null,h('summary',null,'全部验收条目'),requirements)):
      h(React.Fragment,null,h('h4',null,'验收标准'),requirements),
      h('h4',null,'交付方式'),h('p',null,v.target||'聊天答复'),
      h('details',null,h('summary',null,'完整任务目标'),h('p',{className:'ysu-long'},task.goal)),
      h('div',{className:'ysu-controls'},
        !readOnly&&!view.schedule&&!slot&&v.workflow&&v.phase==='ready'&&button('修改任务目标',()=>setRevision({id:task.id,text:task.goal})),
        canPause&&button('停止此单',()=>act('pause'))),
      revision?.id===task.id&&h('form',{onSubmit:e=>{e.preventDefault();if(revision.text.trim())void act('revise',{goal:revision.text});}},
        h('label',null,'新任务目标',h('textarea',{rows:3,value:revision.text,maxLength:2000,onChange:e=>setRevision({id:task.id,text:e.target.value})})),
        h('div',{className:'ysu-controls'},h('button',{type:'submit',disabled:busy||!revision.text.trim()},'保存修改'),button('取消',()=>setRevision(null)))));
  if(shownRole){
    return h('section',{className:'yb-role-config','aria-label':'角色配置'},
      h('h3',{tabIndex:-1,ref:detailHeading,'data-role-heading':true},({plan:'规划',execute:'执行',review:'独立审核'})[shownRole]+'分工'),
      !registerTaskBack&&button('返回执行',leaveDetail),
      h(TaskDirectory,{React,...roleDirectory,selectedRole:shownRole}));
  }
  if(subpage==='阶段详情'&&stage){
    return h('section',{className:'yb-detail-sheet ysu-focus','aria-label':'阶段详情'},
      h('h3',{tabIndex:-1,ref:detailHeading},stageName(stage)),
      h('p',{className:'yb-detail-status'},stage.stateLabel||states[stage.state]),
      h(TaskStageReceipt,{React,stage,native:v,hint}),tooltip);
  }
  if(subpage==='验收标准'){
    return h('div',{className:'yb-detail-sheet ysu-focus'},
      h('h3',{tabIndex:-1,ref:detailHeading},criteria[criterionIndex]||'验收标准'),
      requirementsSection,tooltip);
  }
  return h('article',{className:'ysu-focus','aria-label':'当前任务'},
    h('section',{className:'yb-folio','aria-label':'推进与验收',ref:executionRoot},
      h('div',{className:'yb-folio-tabs',role:'group','aria-label':'工单内容'},
        h('button',{type:'button','aria-pressed':!execution&&!communications,onClick:()=>setTaskPane('progress')},'进度'),
        h('button',{type:'button','aria-pressed':execution,onClick:()=>setTaskPane('execution')},'执行'),
        h('button',{type:'button','aria-pressed':communications,onClick:()=>setTaskPane('communications')},'通讯')),
      execution?(v.commandHeld||v.revisionStale
        ?h('div',{className:'yb-folio-body'},h('p',{role:'status'},'当前版本的执行记录待核对。'))
        :h(TaskExecution,{React,native:v,view,openRole:roleAllowed?openRole:undefined,stale:staleRoles,handoff})):
      communications?h('div',{className:'yb-folio-body'},
        h('section',{className:'yb-communication-note','aria-label':'通讯'},'这张工单没有可查看的通讯记录。')):
      h('div',{className:'yb-folio-body'},
        h('header',{className:'yb-folder-title'},
           h('h2',{className:'ysu-task-summary',...hint(task.goal,true)},view.title),
          h('span',{'data-tone':readOnly&&view.schedule?.progressHold?(planWait==='在途待核对'?'attention':'neutral'):view.tone,role:'status'},
            readOnly&&long?long.label:readOnly&&view.schedule?.progressHold?view.schedule.label:view.statusLabel),
          view.schedule?.time&&h('time',{dateTime:view.schedule.time.iso},view.schedule.time.text),
          h('span',{className:'yb-detail-id'},h(TicketNumber,{React,value:task.id}))),
        h('div',{className:'yb-progress-grid'},
          h('section',{className:'yb-paper-memo','aria-label':'验收标准'},
            h('h3',null,'验收标准'),
            acceptance?h('ul',{className:'yb-criteria-list'},criteria.map((line,index)=>
               h('li',{key:index},h('button',{type:'button',...hint(line),'data-criterion-index':index,'aria-expanded':documentView==='requirements'&&criterionIndex===index,
                onClick:()=>showCriterion(index)},
                 h('span',{'aria-hidden':true},'○'),h('span',{className:'ysu-task-summary'},taskLineSummary(line,38)))))):
              h('button',{type:'button',className:'yb-criterion','data-criterion-index':0,'aria-expanded':documentView==='requirements',
                onClick:()=>showCriterion(0)},
                h('span',{'aria-hidden':true},'○'),h('span',null,'验收要求'))),
          h('section',{className:'yb-paper-steps','aria-label':slot?'本版旁白进度':'工序'},
            view.stages.length>0?h('ol',{className:'ysu-track','aria-label':slot?'本版旁白进度':'任务阶段'},stageRows.map(s=>
              h('li',{key:s.key},h('button',{type:'button','data-step':s.state,'data-stage-key':s.key,'aria-expanded':s.key===expandedStage,
                 'aria-label':s.label+' · '+(s.stateLabel||states[s.state])+'，查看阶段详情',...hint(s.detail||s.label),onClick:()=>showStage(s.key)},
                h('span',{className:'ysu-step-name'},roleDirectory?stageName(s):s.label),
                h('span',{className:'ysu-step-state'},s.stateLabel||states[s.state]))))):
              h('p',null,'暂无工序回执。'))),
         stage&&h('div',{className:'yb-paper-steps yb-folio-detail'},h(TaskStageReceipt,{React,stage,native:v,hint})))),
    !execution&&!communications&&h(React.Fragment,null,
    view.schedule?.time&&fact('执行时限',h('time',{dateTime:view.schedule.deadline.iso},view.schedule.deadline.text)),
    readOnly&&view.schedule?.kind==='recurring'&&fact('周期规则',view.schedule.ruleText),
    readOnly&&view.schedule?.kind==='recurring'&&view.schedule.nextPeriodText&&fact('下一期',view.schedule.nextPeriodText+(view.schedule.deferred?'（下期暂缓）':'')),
    readOnly&&view.schedule?.kind==='recurring'&&view.schedule.latestPeriodText&&fact('上期回执',view.schedule.latestPeriodText+' · '+(view.schedule.latestStatus||'待核对')),
    readOnly&&view.schedule?.recentPeriods?.length>0&&h('details',{'aria-label':'期次回执'},
      h('summary',null,'期次回执 · 最近 '+view.schedule.recentPeriods.length+' 期'),
      h('ol',null,view.schedule.recentPeriods.map(period=>h('li',{key:period.periodKey},
        h('time',{dateTime:period.time.iso},period.time.text),' · ',period.statusLabel)))),
    readOnly&&view.schedule?.claimReceipt&&fact('领取回执',view.schedule.claimReceipt),
    readOnly&&long&&h('section',{'aria-label':'长期目标'},
      fact('总目标',brief(v.longPlan.goal||task.goal)),
      fact('当前步骤',brief(long.summary)),
      fact('下一步',brief(long.next))),
    waiting&&v.choice&&(!slot||v.choice.status==='waiting')&&h(PocketChoice,{React,choice:v.choice,detail:true,returnToChat}),
     view.reason&&(!['planning','executing','reviewing'].includes(v.phase)||v.leaseHold||v.nativeReadback)&&fact(impact?'等待事项':v.phase==='blocked'?'卡住原因':v.workflow?'当前情况':'历史记录',brief(view.reason)),
    v.phase==='changes_requested'&&!childId&&v.review?.issues?.length>0&&fact('本轮审核',
      button(v.review.issues.length+' 项整改意见',()=>showStage('review'))),
    !readOnly&&!slot&&(priorSummary||priorIssues.length>0)?fact('上轮审核',h('details',null,h('summary',null,'审核退回整改'+(priorIssues.length?' · '+priorIssues.length+' 项意见':'')),
      priorSummary&&h('p',{className:'ysu-long'},priorSummary),
      priorIssues.length>0&&h('ol',null,priorIssues.map((item,index)=>h('li',{key:index},item))),
      nav('查看上轮工单',view.parent?.id||v.parentId))):
      !readOnly&&!slot&&(view.parent||v.parentId)&&fact('上轮工单',nav('查看原工单',view.parent?.id||v.parentId)||'原工单未载入'),
    !readOnly&&slot&&(v.parentId||linkedChild)&&fact('历史关联',h('div',null,
      v.parentId&&(nav('查看此前的原工单',v.parentId)||'此前原工单未载入'),
      linkedChild&&(nav('查看此前的整改单',linkedChild)||'此前整改单未载入'))),
    !readOnly&&childId&&fact('后续进展',nav('查看整改单',childId)||'已建立整改单，详情尚未载入'),
    !slot&&v.workflow&&!childId&&routeLabel&&h('div',{className:'ysu-controls'},
      button(routeLabel,()=>act(v.writerHandoffApplied?'reconcile-writer-handoff':'notify'))),

      (impact||v.evidence||canPreview)&&h('div',{className:'yb-folio-action'},
        impact?h('button',{type:'button','aria-controls':impactId,'aria-expanded':documentView==='impact',disabled:busy&&documentView!=='impact',
          onClick:()=>{
            if(documentView==='impact'){cancelRead();setDocumentView('');return;}
            setDocumentView('impact');setExpandedStage('');return act('preview');
          }},documentView==='impact'?'收起返工范围':'查看返工范围'):
        !slot&&inspect('delivery','交付记录',deliverySummary))),
    impact&&documentView==='impact'&&h('section',{id:impactId,className:'ysu-doc-body','aria-label':'旁白返工范围','aria-busy':busy},
      read&&!read.unavailable?h('p',{className:'ysu-long'},read.text):busy?h('p',{role:'status'},'正在读取返工范围…'):
      h('div',null,h('p',{role:'status'},'这一版的返工范围未核实。'),button('重新读取',()=>act('preview')))),
    documentView==='requirements'&&requirementsSection,
    !slot&&documentView==='delivery'&&h('section',{className:'ysu-doc-body','aria-label':'交付记录详情'},
         v.evidence?h(TaskStageReceipt,{React,stage:{key:'execute',label:view.stages.find(s=>s.key==='execute')?.label??'执行'},native:v,hint,
        deliveryFileList:textFiles&&h(DeliveryTextFileList,{key:JSON.stringify([sessionId,task.id,task.previewBinding,[...textFiles]]),React,
          sessionId,runId:task.id,previewBinding:task.previewBinding,files:v.evidence.files,eligible:textFiles,call})}):
        h('p',null,v.workflow?(v.revisionStale?'这一版暂无交付。':'尚无执行回执。'):canPreview?'这张历史工单保存了交付回执。':'这张历史工单没有交付记录。'),
      canPreview&&h('div',null,h('button',{type:'button',disabled:busy&&!showOriginal,onClick:()=>{
        setShowOriginal(!showOriginal);if(showOriginal)cancelRead();else return act('preview');
      }},showOriginal?'收起原始回执':'查看原始回执'),showOriginal&&(read?.id===task.id?(read.unavailable?h('div',null,h('p',{role:'status'},'未取得当前版本的预览。'),button('重新读取',()=>act('preview'))):h('pre',null,read.text||'此版没有可显示的回执正文。')):
         busy?h('p',{role:'status'},'正在读取…'):button('重新读取',()=>act('preview'))))),tooltip);
}

function clipTaskText(value, limit, more = false) {
  const chars = Array.from(value);
  return more || chars.length > limit ? chars.slice(0, limit - 1).join('').trimEnd() + '…' : value;
}

function taskLineSummary(value, limit) {
  const source = String(value ?? '').trim();
  const concise = source.replace(/^\s*(?:[-•*]\s+|\d+[、.)）]\s+)/u, '')
    .replace(/^工作区(?:中|内)(?:应当|应|必须)?(?:存在|有)(?:一个|一份|一条)?\s*/u, '');
  const lines = concise.split(/\r?\n|(?<=[。！？；])[ \t]*/u).map(line=>line.trim()).filter(Boolean);
  const lead = (lines[0] ?? '').replace(/\s+/gu, ' ');
  return clipTaskText(lead, limit, lines.length > 1);
}

function taskGoalContent(goal, projectRoot) {
  const text = String(goal ?? '').trim();
  const prefix = /^在?(?:项目根目录|项目根|工作区根目录|工作区|工作目录|项目目录|项目路径)[：:\s]+/u.exec(text);
  if (!prefix) return text;
  const after = text.slice(prefix[0].length);
  const path = typeof projectRoot === 'string' ? projectRoot.replace(/\\/gu, '/').replace(/\/$/u, '') : '';
  const atPath = path && after.slice(0,path.length).replace(/\\/gu, '/').toLowerCase() === path.toLowerCase() &&
    /^(?:[\/\\下内中\s，,。；;：:]|$)/u.test(after.slice(path.length));
  if (atPath) return after.slice(path.length).replace(/^[\/\\\s]*[下内中]?[\s，,。；;：:]*/u, '').trim();
  return after.replace(/^(?:[A-Z]:[\\/]|\\\\|\/)[^\r\n，,；;。]+?(?:[，,；;。\r\n]+|[下内中](?=\s*(?:制作|生成|完成|交付|修改|修复|核对|整理|实现|构建|创建)))/iu, '').trim();
}

function taskCardBrief(goal, projectRoot) {
  const comparable = value => value.replace(/^(?:本轮|本次|此次)(?:的?目标[是为]?)?/u, '').replace(/[\p{P}\s]/gu, '');
  const heading = /^(?:任务标题|工单标题|任务名称|标题|本轮目标|本次目标|任务目标|交付目标|目标)[：:]\s*/u;
  const scope = /^(?:本轮|此次|本次|只需|仅需)/u;
  const metadata = /^(?:工作区(?:路径)?|工作目录|项目路径|验收标准|验收项|工序|步骤|交付文件|范围)(?:[\s：:]|$)|^(?:[A-Z]:[\\/]|\\\\|\/)/iu;
  let title = '', objective = '', goalHeading = false;
  for (const sentence of taskGoalContent(goal, projectRoot).split(/[\n。！？；]|[.](?=\s|$)/u)) {
    let line = sentence.trim().replace(/^#{1,6}\s+/u, '').replace(/\s+/gu, ' ');
    if (!line) continue;
    const named = heading.exec(line);
    if (named) line = line.slice(named[0].length).trim();
    if (!line) {
      goalHeading = Boolean(named && named[0].includes('目标'));
      continue;
    }
    if (metadata.test(line)) {
      // Imported goals sometimes put an explicit scope after the workspace path.
      const embedded = /^(?:工作区|工作目录|项目路径|[A-Z]:[\\/]).*?[，,]\s*((?:本轮|本次|此次).+)$/iu.exec(line);
      line = embedded?.[1] || '';
      if (!line) { goalHeading = false; continue; }
    }
    if (!title) title = line;
    else if ((goalHeading || named?.[0].includes('目标') || scope.test(line)) &&
      comparable(line) && !comparable(title).includes(comparable(line))) {
      objective = line;
      break;
    }
    goalHeading = false;
  }
  return {title: clipTaskText(title || '未命名任务', 38), objective: clipTaskText(objective, 56)};
}

function taskFamilies(tasks) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const children = new Map();
  for (const task of tasks) {
    const parent = byId.get(task.native?.parentId);
    if (parent && parent !== task && (!parent.native?.childId || parent.native.childId === task.id)) {
      children.set(parent.id, task);
    }
  }
  // A partial historical record can preserve only the parent's outgoing link.
  for (const parent of tasks) {
    const child = byId.get(parent.native?.childId);
    if (child && child !== parent && (!child.native?.parentId || child.native.parentId === parent.id)) {
      children.set(parent.id, child);
    }
  }
  const withParent = new Set(children.values());
  const families = new Map();
  for (const root of tasks) {
    if (withParent.has(root)) continue;
    const members = [];
    for (let item = root; item && !families.has(item); item = children.get(item.id)) {
      members.push(item);
      families.set(item, members);
    }
  }
  // Leave unlinked or cyclic records accessible as individual tickets.
  for (const task of tasks) if (!families.has(task)) families.set(task, [task]);
  return Array.from(new Set(tasks.map(task => families.get(task))), members => ({
    // Keep the old child accessible, but it cannot supersede an in-place narration revision.
    root: members[0], latest: members.find(row=>row.native?.workflow&&row.native.audition)??members[members.length - 1], members,
  }));
}

const taskStages = [
  {key: 'plan', label: '规划'},
  {key: 'execute', label: '执行'},
  {key: 'review', label: '独立审核'},
  {key: 'report', label: 'DeepSeek 汇报'},
];
const taskPhaseNames = {
  ready: '待 DeepSeek 派单', planning: '正在规划', executing: '正在执行',
  awaiting_final_owner: '待本人成品验收', final_owner_rejected: '成品已退回，待修改',
  awaiting_user: '待在原聊天决定', decision_declined: '用户未选择继续',
  reviewing: '正在审核', changes_requested: '审核退回', approved: '审核通过，待汇报',
  reported: 'DeepSeek 已汇报', paused: '已暂停', blocked: '工单受阻', interrupted: '上次运行中断', stale: '目标已修订',
};
const earlyListeningLabels=Object.freeze({
   no_short_sample:'待生成试听短样',awaiting_trusted_listener:'待独立听审（尚无可信听者）',
   listening_in_progress:'正在独立听审',listening_outcome_unknown:'听审结果待核对',
   listening_positive:'本版样音观察通过 · 尚未放行',listening_negative:'本版样音需调整',
   listening_unverified:'听审记录待核对',
 });
 const earlyListeningLabel=key=>typeof key==='string'&&Object.hasOwn(earlyListeningLabels,key)?earlyListeningLabels[key]:null;
 const legacyTaskPhaseNames = {
  ready: '历史待派单', queued: '历史排队记录', running: '历史执行记录', stopped: '历史回合已停止',
  answered: '历史答复', stale: '目标已修订', review: '历史交付', done: '历史验收记录', paused: '已暂停',
};

// A slot revision is not a second run of plan -> execute -> report. Project only
// what the host established; asset reuse is an explicit lineage read, not a card metric.
function narrationCardView(v,brief){
  const a=v.audition,paused=v.phase==='paused';
  // A planning choice stays on the original contract. It is not the audition verdict.
  const choiceLane=v.phase==='awaiting_user'&&['waiting','chosen','expired'].includes(v.choice?.status)||
    v.phase==='decision_declined'&&v.choice?.status==='declined';
  const bound=a?.status==='registered_unreviewed'&&Number.isSafeInteger(a.generation)&&a.generation>=2&&
    [a.revision,a.sha256].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x))&&
    (v.phase==='blocked'||paused||choiceLane);
  const reason=paused?(v.reason?clientMessage(v.reason):'此工单已暂停。'):
    bound?'第 '+a.generation+' 版旁白已登记，尚无独立听审结论。':'旁白登记与工单版本尚未核对。';
  const stages=!bound?[]:[
    {key:'narration-registered',label:'第 '+a.generation+' 版旁白',state:'complete',stateLabel:'已登记',sealLabel:'旁白登记',
      detail:'登记只确认了这版旁白的身份，不代表听感通过。'},
    {key:'narration-listen',label:'独立听审',state:paused?'paused':'blocked',stateLabel:paused?'已暂停':'待听审',sealLabel:'听审',
      detail:'尚无针对本版音轨的独立听审结论。样音偏好和旧版审核不能代替它。'},
    {key:'narration-mix',label:'换轨合成',state:'waiting',stateLabel:'待听审后',sealLabel:'合成',
      detail:'未登记使用本版旁白的新成片。旧片只作历史记录。计划沿用原画面，等新版成片的视频轨与原片核对一致，再确认实际沿用。'},
  ];
  const choiceLabel=choiceLane?({waiting:'待原聊选择',chosen:'已选择，待接续',expired:'选择已到期，可回原聊重问',declined:'原聊已暂缓选择'}[v.choice.status]):null;
  return {...brief,statusLabel:paused?'已暂停':choiceLabel||(bound?'旁白待听审':'旁白版本待核对'),tone:paused?'neutral':'attention',
    reason,stages,parent:null,narrationSlot:{preview:bound&&!paused}};
}
const scheduleOptions={year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',timeZoneName:'short',hourCycle:'h23'};
const scheduleClock=new Intl.DateTimeFormat('zh-CN',scheduleOptions);
const scheduleClocks=[
  scheduleClock,
  new Intl.DateTimeFormat('zh-CN',{...scheduleOptions,second:'2-digit'}),
  new Intl.DateTimeFormat('zh-CN',{...scheduleOptions,second:'2-digit',fractionalSecondDigits:3}),
];
function onceScheduleView(schedule){
  if(schedule?.kind!=='once')return null;
  if(schedule.status==='held')return {label:'定时 · 状态待核对',holdStage:true};
  const {notBefore,expiresAt,status,outcome,operationStatus}=schedule;
  if(!Number.isSafeInteger(notBefore)||!Number.isSafeInteger(expiresAt)||notBefore<=0||
    expiresAt<=notBefore||expiresAt>8640000000000000)return {label:'定时 · 状态待核对',holdStage:true};
  // Use the necessary precision for both ends; never render a real window as zero-length.
  const clock=scheduleClocks[notBefore%1000||expiresAt%1000?2:notBefore%60000||expiresAt%60000?1:0];
  const format=ms=>({iso:new Date(ms).toISOString(),text:clock.format(ms)});
  const states={draft:'待原聊启用',waiting_schedule:'等待到时',paused_by_user:'已暂停',
    cancelled:outcome==='expired'?'已过期，未运行':'已取消，未运行',succeeded:'工作区已验收',
    failed_terminal:'未完成'};
  const claimed=outcome==='claimed';
  const waits={waiting_external:'等待外部条件',waiting_capacity:'等待资源',waiting_budget:'等待预算',
    blocked_no_progress:'已暂停自动推进',paused_by_user:states.paused_by_user};
  // The schedule is already claimed even if work cannot continue. Unknown results take precedence.
  const unknown=['unknown','usage_unknown'].includes(operationStatus);
  const progressHold=unknown?'在途待核对':claimed&&Object.hasOwn(waits,status)?waits[status]:null;
  const label=progressHold??states[status]??(status==='active'?'已领取':null);
  const claimReceipt=claimed&&progressHold?'已领取':status==='paused_by_user'&&outcome==='armed'?'未领取':null;
  return {label:label?'定时 · '+label:null,time:format(notBefore),deadline:format(expiresAt),
    claimReceipt,progressHold,holdStage:!unknown&&['draft','waiting_schedule','cancelled','paused_by_user'].includes(status)&&!claimed};
}

const recurringWeekdays=['','周一','周二','周三','周四','周五','周六','周日'];
function recurringRuleText(rule){
  if(!rule||typeof rule!=='object')return '周期规则待核对';
  const zone=typeof rule.timezone==='string'&&rule.timezone?` · ${rule.timezone}`:'';
  const window=Number.isSafeInteger(rule.windowMs)&&rule.windowMs>0?` · 窗口 ${formatPlanDuration(rule.windowMs)}`:'';
  if(rule.kind==='interval'&&Number.isSafeInteger(rule.intervalMs))
    return `固定间隔 · 每 ${formatPlanDuration(rule.intervalMs)}${zone}${window}`;
  if(rule.kind==='daily'&&typeof rule.time==='string')return `每日 · ${rule.time}${zone}${window}`;
  if(rule.kind==='weekly'&&typeof rule.time==='string'&&Number.isInteger(rule.weekday))
    return `每${recurringWeekdays[rule.weekday]||'周'} · ${rule.time}${zone}${window}`;
  return '周期规则待核对';
}
function formatPlanDuration(ms){
  if(!Number.isSafeInteger(ms)||ms<=0)return '未知时长';
  if(ms%1000)return `${ms} 毫秒`;
  const seconds=ms/1000;
  if(seconds%86400===0)return `${seconds/86400} 天`;
  if(seconds%3600===0)return `${seconds/3600} 小时`;
  if(seconds%60===0)return `${seconds/60} 分钟`;
  return `${seconds} 秒`;
}
function recurringPeriodView(period,timezone){
  if(!period||!Number.isSafeInteger(period.notBefore)||!Number.isSafeInteger(period.expiresAt)||
     period.notBefore<=0||period.expiresAt<=period.notBefore||period.expiresAt>8640000000000000)return null;
  const precision=period.notBefore%1000||period.expiresAt%1000?{second:'2-digit',fractionalSecondDigits:3}:
    period.notBefore%60000||period.expiresAt%60000?{second:'2-digit'}:{};
  let clock;
  try{clock=new Intl.DateTimeFormat('zh-CN',{...scheduleOptions,...precision,timeZone:timezone});}
  catch{return null;}
  const format=ms=>({iso:new Date(ms).toISOString(),text:clock.format(ms)});
  return {...period,time:format(period.notBefore),deadline:format(period.expiresAt)};
}
function recurringScheduleView(schedule){
  if(schedule?.kind!=='recurring')return null;
  const {status,outcome,operationStatus,rule}=schedule;
  const current=recurringPeriodView(schedule.currentPeriod,rule?.timezone);
  const next=recurringPeriodView(schedule.nextPeriod,rule?.timezone);
  const latest=recurringPeriodView(schedule.latestPeriod,rule?.timezone);
  const receiptLabels={succeeded:'已完成',expired:'已过期',merged:'已合并'};
  const recentPeriods=Array.isArray(schedule.recentPeriods)?schedule.recentPeriods
    .map(period=>recurringPeriodView(period,rule?.timezone)).filter(Boolean)
    .sort((a,b)=>b.notBefore-a.notBefore)
    .map(period=>({...period,statusLabel:receiptLabels[period.status]||'待核对'})):[];
  const unknown=['unknown','usage_unknown'].includes(operationStatus);
  const waits={waiting_external:'等待外部条件',waiting_capacity:'等待资源',waiting_budget:'等待预算',
    blocked_no_progress:'已暂停自动推进',paused_by_user:'已暂停'};
  const terminal={cancelled:'已取消',expired:'本期已过期',ended:'已结束',succeeded:'工作区已验收',
    failed_terminal:'未完成'};
  let progressHold=unknown?'在途待核对':null;
  if(!progressHold&&status==='paused_by_user')progressHold='已暂停';
  if(!progressHold&&outcome==='claimed'&&Object.hasOwn(waits,status))progressHold=waits[status];
  if(!progressHold&&schedule.deferred)progressHold='上期在途等待';
  const stateLabel=progressHold||terminal[outcome]||terminal[status]||
    (status==='draft'?'待原聊启用':status==='waiting_schedule'?'等待到时':
      status==='active'?'已领取':'状态待核对');
  const holdStage=!unknown&&['draft','waiting_schedule','paused_by_user'].includes(status)&&outcome!=='claimed';
  const time=current?.time||next?.time||null;
  const deadline=current?.deadline||next?.deadline||null;
  const latestStatus=latest?.status==='succeeded'?'已完成':latest?.status==='expired'?'已过期':
    latest?.status==='merged'?'已合并':latest?'待核对':null;
  return {kind:'recurring',kindLabel:'周期计划',label:'周期 · '+stateLabel,
    time,deadline,ruleText:recurringRuleText(rule),currentPeriod:current,nextPeriod:next,
    latestPeriod:latest,latestStatus,recentPeriods,progressHold,holdStage,
    deferred:Boolean(schedule.deferred),nextPeriodText:next?.time?.text||null,
    latestPeriodText:latest?.time?.text||null,group:holdStage&&status==='draft'?'attention':
      holdStage&&status==='waiting_schedule'?'upcoming':
      progressHold&&['已暂停','已暂停自动推进'].includes(progressHold)?'other':
      progressHold||status==='active'?'working':'other',sortAt:time?Date.parse(time.iso):Infinity};
}
function scheduleView(schedule){return recurringScheduleView(schedule)||onceScheduleView(schedule);}

function longPlanView(plan,phase){
  if(plan.kind!=='long')return null;
  const scoped={
    draft:['attention','待原聊启用','仅登记，未执行','回原聊确认同一工单。'],
    ready:['working','准备推进','尚未派发新工序','按原单核对当前步骤。'],
    active:['working','推进中',
      plan.operationKind==='verify'?'核验本版工作区产物':({planning:'规划下一步',executing:'执行当前工序',reviewing:'独立审核当前产物'})[phase]||'按原单推进',
      plan.operationKind==='verify'?'等待当前版本的核验结论。':'等待当前步骤的回执。'],
    waiting_external:['working','等待条件','当前工序等待外部条件','原条件满足后再接续。'],
    waiting_capacity:['working','等待资源','正在等待可用资源','资源就绪后再接续。'],
    waiting_usage_reconciliation:['working','在途待核对','还没有可核实的结算结果','先核对原回执，不重复发起。'],
    waiting_budget:['other','预算待核对','可用预算尚不满足当前工序','先核对原单预算。'],
    blocked_no_progress:['other','已暂停自动推进','尚无可验证的新进展','待有新的有效依据再接续。'],
    paused_by_user:['other','已暂停','已暂停后续推进','回原聊办理接续。'],
    succeeded:['other','工作区已验收','原单工作区验收已通过','无后续自动工序。'],
    cancelled:['other','已取消','原目标已取消','无后续自动工序。'],
    failed_terminal:['other','未完成','原目标未完成','在原单查看结果。'],
  };
  const [group,label,summary,next]=['unknown','usage_unknown'].includes(plan.operationStatus)?
    scoped.waiting_usage_reconciliation:Object.hasOwn(scoped,plan.status)?scoped[plan.status]:
      ['other','状态待核对','没有可核对的状态','保留原单，不推断结果。'];
  return {group,label,summary,next};
}

function taskPlanGroups(tasks){
  const groups={attention:[],working:[],upcoming:[],other:[]};
  for(const task of tasks){
    const schedule=task.native?.schedule;
    const card=scheduleView(schedule);
    if(!card){
      const long=task.native?.longPlan&&longPlanView(task.native.longPlan,task.native.phase);
      if(long)groups[long.group].push({task,label:long.label,summary:long.summary,next:long.next,kind:'长期任务'});
      continue;
    }
    const label=card.label?.includes('·')?card.label.slice(card.label.indexOf('·')+1).trim():'状态待核对';
    const group=card.group||((card.time&&label==='待原聊启用'?'attention':card.time&&label==='等待到时'?'upcoming':
      (label==='已领取'||label==='在途待核对'||card.progressHold&&!['blocked_no_progress','paused_by_user'].includes(schedule.status))?'working':'other'));
    groups[group].push({task,card,label,kind:card.kindLabel||'单次定时',sortAt:card.sortAt??(card.time?schedule.notBefore:Infinity)});
  }
  groups.upcoming.sort((a,b)=>a.sortAt-b.sortAt);
  return groups;
}

function taskCardView(task, tasks) {
  const v = task.native || {};
  const phase = v.phase || task.status;
  const brief = taskCardBrief(task.goal,v.projectRoot);
  const schedule=scheduleView(v.schedule);
  if(schedule?.holdStage)return {...brief,statusLabel:schedule.label,tone:'neutral',reason:'',stages:[],parent:null,schedule};
  if (!v.workflow) return {
    ...brief, statusLabel: legacyTaskPhaseNames[phase] || '历史工单', tone: 'neutral',
    reason: v.reason || '', stages: [], parent: null,
  };
  if(v.audition)return narrationCardView(v,brief);
  const parent = tasks.find(item => item.id === v.parentId) ||
    tasks.find(item => !v.parentId && item.native?.childId === task.id) || null;
  const runningStage = {planning: 'plan', executing: 'execute', reviewing: 'review'}[phase];
  const currentStage = runningStage || v.stage;
  const halted = ['blocked', 'interrupted', 'paused'].includes(phase);
  const receipts = {plan: v.plan, execute: v.evidence, review: v.review, report: v.report};
  const stages = taskStages.map(({key, label}) => {
    let state = receipts[key] ? 'complete' : 'waiting';
    if (key === runningStage) state = 'current';
    if (halted && key === currentStage && (phase === 'blocked' || !receipts[key])) {
      state = phase === 'paused' ? 'paused' : 'blocked';
    }
    if (key === 'review' && phase === 'changes_requested') state = 'returned';
    const actor=receipts[key]?.workerName??({codex:'Codex',claude:'Claude'}[receipts[key]?.provider]||receipts[key]?.provider)??v.roleNames?.[key];
    return {key,label:actor?actor+' '+label:label,state};
  });
  let statusLabel = taskPhaseNames[phase] || '状态待确认';
  if (phase === 'awaiting_final_owner' && v.closeoutPending === true) statusLabel = '已认可，待结案';
  if (phase === 'awaiting_user' && v.choice?.status === 'expired') statusLabel = '选择已到期，可回原聊重问';
  if (phase === 'awaiting_user' && v.choice?.status === 'chosen') statusLabel = '已选择，待接续';
  if (phase === 'approved' && v.installationComplete === false) statusLabel = '审核通过，待核验安装';
  if(runningStage)statusLabel=stages.find(s=>s.key===runningStage).label+'中';
  if (phase === 'blocked') {
    const stage = {plan: '规划', execute: '执行', review: '审核'}[currentStage];
    if (stage) statusLabel = ((v.parentId || parent) ? '整改' : '') + stage + '受阻';
  }
  if(phase==='blocked'&&currentStage==='execute'&&v.earlyNarrationReview==='pending')
    statusLabel=earlyListeningLabel(v.earlyListening)||statusLabel;
  if(phase!=='paused'&&v.nativeReadback)statusLabel=v.nativeReadback==='held'?'原写入待核对':'原写入回执待核验';
  if(phase!=='paused'&&v.leaseHold)statusLabel=v.leaseHold==='occupied'?'等待原执行者交回':'写权待核对';
  let reason = v.reason ? clientMessage(v.reason) : '';
  if (!v.leaseHold && phase === 'blocked' && currentStage === 'plan' && !v.evidence && reason && !/Codex|GPT/iu.test(reason)) {
    reason = reason.replace(/[。；，\s]+$/u, '') + '。本轮尚未进入执行阶段。';
  }
  let tone = 'neutral';
  if (runningStage) tone = 'active';
  else if ((v.closeoutPending !== true || v.leaseHold) &&
    ['blocked', 'interrupted', 'stale', 'changes_requested', 'awaiting_user', 'awaiting_final_owner', 'final_owner_rejected'].includes(phase)) tone = 'attention';
  else if (['approved', 'reported'].includes(phase) && v.review?.decision === 'approved' && v.evidence) tone = 'success';
  return {...brief,statusLabel:schedule?.label && (phase==='ready'||!runningStage)?schedule.label:statusLabel,
    tone,reason,stages,parent,...(schedule?{schedule}:{})};
}

function petTargetView(target,sessionId,data) {
  if(!target || target.sessionId!==sessionId) return null;
  if(data?.chatPlan?.state==='clarifying' && target.ticketId==='draft-'+data.chatPlan.id) return 'draft';
  if(data?.tasks?.some(task=>task.id===target.ticketId)) return 'ticket';
  return 'missing';
}

function PlanChatLink({React,label,returnToChat,busy}){
  const h=React.createElement,[unavailable,setUnavailable]=React.useState(false);
  return h(React.Fragment,null,
    h('button',{type:'button',className:'yt-link',disabled:busy,onClick:()=>setUnavailable(returnToChat()===false)},label),
    unavailable&&h('p',{role:'alert',className:'sr-notice'},'暂时找不到原聊天输入框。'));
}

function SessionTaskBoard({React,sessionId,data,call,refresh,onScope,petTarget,onPetTargetDisplayed,initialTicket,waitingTicket,returnToChat,fullBoard,boardError,registerTaskBack,registerTaskHeader,taskSubview}) {
  const h=React.createElement;
  const targetKind=petTargetView(petTarget,sessionId,data);
  const targetTicket=targetKind && !petTarget.ticketId.startsWith('draft-')?petTarget.ticketId:'';
  const [following,setFollowing]=React.useState(Boolean(targetKind));
  const [selected,select]=React.useState(targetTicket||initialTicket||'');
  const [historyId,setHistoryId]=React.useState(targetTicket || initialTicket || '');
  const [listOpen,setListOpen]=React.useState(false);
  const [plansOpen,setPlansOpen]=React.useState(false);
  const [planTicket,setPlanTicket]=React.useState('');
  const [otherPlansOpen,setOtherPlansOpen]=React.useState(false);
  const planNav=React.useRef({fromList:false,focus:null}),listOrigin=React.useRef(null),ordinaryPane=React.useRef(null);
  const planRoot=React.useRef(null);
  const [creating,setCreating]=React.useState(false);
  const [form,setForm]=React.useState({goal:'',acceptance:'',target:''});
  const [read,setRead]=React.useState(null);
  const [revision,setRevision]=React.useState(null);
  const [writeBusy,setBusy]=React.useState(false);
  const [pendingRead,setPendingRead]=React.useState(null),readFlight=React.useRef(null),selection=React.useRef(null);
  const [error,setError]=React.useState('');
  const [notice,setNotice]=React.useState('');
  const lock=React.useRef(false),request=React.useRef(null);
  const [hiddenDraft,setHiddenDraft]=React.useState((targetTicket||initialTicket)?data.chatPlan?.id:null);
  const edited=React.useRef({}),editVersion=React.useRef(null);
  const plan=data.chatPlan;
  const draft=plan?.state==='clarifying'&&!creating&&hiddenDraft!==plan.id?plan:null;
  const tasks=data.tasks||[],families=taskFamilies(tasks);
  const currentFamily=families.find(group=>group.members.some(row=>row.id===(selected||plan?.runId)))||families[0];
  const currentTask=currentFamily?.members.find(row=>row.id===historyId)||currentFamily?.latest;
  // Inspecting a plan is a read-only route, not a new selection in the ordinary task desk.
  const t=planTicket?tasks.find(row=>row.id===planTicket):currentTask,v=t?.native;
  const address=JSON.stringify([sessionId,t?.id,t?.previewBinding??null,v?.projectRoot??null,v?.audition?.revision??null,v?.audition?.generation??null,v?.phase==='paused']);
  // A -> B -> A is a new viewing epoch even if the immutable version of A didn't change.
  if(selection.current?.address!==address)selection.current={address,epoch:(selection.current?.epoch??0)+1};
  const previewKey=JSON.stringify([address,selection.current.epoch]);
  const busy=writeBusy||Boolean(pendingRead&&pendingRead.scope===previewKey);
  function cancelRead(){readFlight.current=null;setPendingRead(null);setRead(null);}
  React.useEffect(()=>{
    if(following && (targetKind==='ticket' && !draft && t?.id===targetTicket || targetKind==='draft' && draft)) {
      onPetTargetDisplayed?.();
      setFollowing(false);
    }
  },[following,targetKind,t?.id,targetTicket,draft,onPetTargetDisplayed]);
  const needsFull=listOpen||plansOpen||Boolean(planTicket);
  const scopedTicket=planTicket||selected;
  React.useEffect(()=>{onScope(needsFull,scopedTicket);},[onScope,needsFull,scopedTicket]);
  const nearestScroller=()=>{
    let scroller=planRoot.current?.parentElement;
    while(scroller&&!/auto|scroll/u.test(getComputedStyle(scroller).overflowY))scroller=scroller.parentElement;
    return scroller??planRoot.current?.ownerDocument.scrollingElement;
  };
  const restoreFocus=node=>{
    const target=planNav.current.restore;
    if(target?.scroller?.isConnected){
      const scroller=target.scroller;
      scroller.scrollTop=target.top;
      // If an observed plan changed groups, restore its identity before its old pixel position.
      if(node.dataset.planId&&scroller!==node.ownerDocument.scrollingElement){
        const row=node.getBoundingClientRect(),bounds=scroller.getBoundingClientRect();
        if(row.top<bounds.top)scroller.scrollTop+=row.top-bounds.top;
        else if(row.bottom>bounds.bottom)scroller.scrollTop+=row.bottom-bounds.bottom;
      }
    }
    planNav.current.restore=null;
    planNav.current.focus=null;
    node.focus({preventScroll:true});
  };
  React.useLayoutEffect(()=>{
    if(!planNav.current.focus)return;
    const focus=planNav.current.focus, root=planRoot.current;
    const entrySelector=focus==='entry'?'[data-plan-entry]':focus==='all-entry'?'[data-all-entry]':'';
    const destination=entrySelector?(root?.querySelector(entrySelector)||root?.closest('.ysd-panel')?.querySelector(entrySelector)):
      focus==='detail'?root?.querySelector('[data-plan-detail-focus]'):
      focus==='all-heading'?root?.querySelector('[data-all-heading]'):
      [...(root?.querySelectorAll('[data-plan-id]')||[])].find(node=>node.dataset.planId===focus)||
      root?.querySelector('[data-plan-heading]');
    if(!destination)return;
    if(destination.dataset.planId&&destination.closest('details:not([open])')){
      setOtherPlansOpen(true);
      return;
    }
    if(['heading','all-heading','detail'].includes(focus)){
      const scroller=nearestScroller();
      if(scroller)scroller.scrollTop=0;
    }
    restoreFocus(destination);
  },[plansOpen,planTicket,listOpen,fullBoard,otherPlansOpen]);
  function chooseTask(id,historical=true) {
    if(id!==currentTask?.id)ordinaryPane.current=null;
    select(id);setHistoryId(historical?id:'');setListOpen(false);cancelRead();setRevision(null);setError('');setNotice('');
    if(plan?.state==='clarifying')setHiddenDraft(plan.id);
  }
  function chooseRelated(id,historical){
    if(planTicket)return;
    chooseTask(id,historical);
  }
  const displayed={...form};
  if(draft)for(const key of Object.keys(form)){if(!edited.current[key])displayed[key]=draft[key]??'';}
  const text=(key,value)=>h('label',{style:{display:'grid',gap:'4px',marginBottom:'8px'}},key,value);
  const button=(label,click,disabled=false)=>h('button',{type:'button',onClick:click,disabled:busy||disabled},label);
  async function act(action,extra={}){
    if(planTicket&&action!=='preview')return;
    if(lock.current||readFlight.current?.scope===previewKey)return;
    if(action==='preview'){
      const expected=t?.previewBinding,runId=t?.id,epoch=selection.current,kind=v?.audition?'narration-impact':v?.workflow?'role-receipt':'historical-receipt';
      if(!/^[a-f0-9]{64}$/u.test(expected??'')){setRead({scope:previewKey,id:runId,unavailable:true});return;}
      const requestId=crypto.randomUUID(),flight={scope:previewKey,requestId};readFlight.current=flight;setPendingRead(flight);setRead(null);
      const live=()=>selection.current===epoch&&readFlight.current===flight;
      try{
        const value=await call(sessionId,'session-task',{action,runId,requestId,expectedPreview:expected});
        if(!live())return;
        const ok=value?.kind===kind&&value.runId===runId&&value.requestId===requestId&&value.previewBinding===expected&&value.artifact==null&&typeof value.text==='string'&&
          (!v.audition||value.revision===v.audition.revision&&value.generation===v.audition.generation);
        // Only text is in this protocol. A file/URL from an older host is never promoted to a player.
        setRead({scope:previewKey,id:runId,...(ok?{text:value.text}:{unavailable:true})});
      }catch{if(live())setRead({scope:previewKey,id:runId,unavailable:true});}
      finally{if(readFlight.current===flight){readFlight.current=null;setPendingRead(null);}}
      return;
    }
    lock.current=true;setBusy(true);setError('');setNotice('');
    const signature=JSON.stringify([sessionId,action,t?.id,extra]);
    if(request.current?.signature!==signature)request.current={signature,id:crypto.randomUUID()};
    const requestId=request.current.id;
    const handoffReadback=action==='reconcile-writer-handoff',origin=selection.current;
    try{
      const value=handoffReadback?await call(sessionId,action,{runId:t?.id}):
        await call(sessionId,'session-task',{action,runId:t?.id,requestId,...extra});
      if(handoffReadback){
        if(value?.runId!==t?.id||value.recorded!==true)throw Error('原写入回执仍待核对。');
        if(selection.current===origin)setNotice('已核对原写入回执，等待独立审核。');
      }
      if(action==='create'){chooseTask(value.id,false);setCreating(false);edited.current={};editVersion.current=null;setForm({goal:'',acceptance:'',target:''});}
      if(action==='revise')setRevision(null);
      if(action==='notify'&&value.queued)setNotice('派单请求已送到本会话的 DeepSeek。');
      if(action!=='preview')setRead(null);
      await refresh?.();request.current=null;
    }catch(e){
      if(!handoffReadback||selection.current===origin)setError(clientMessage(e));
    }finally{lock.current=false;setBusy(false);}
  }
  React.useEffect(()=>{
    if(plansOpen||planTicket||!['planning','executing','reviewing'].includes(v?.phase))return;
    const timer=setInterval(()=>{if(!lock.current)void refresh?.()},1200);
    return ()=>clearInterval(timer);
  },[t?.id,v?.phase,refresh,plansOpen,planTicket]);
  const update=(key,value)=>{
    if(draft&&!editVersion.current)editVersion.current={draftId:draft.id,draftRevision:draft.revision};
    edited.current[key]=true;setForm(prev=>({...prev,[key]:value}));
  };
  const resetInput=()=>{edited.current={};editVersion.current=null;setForm({goal:'',acceptance:'',target:''});};
  const newTask=()=>{resetInput();setListOpen(false);setCreating(true);setRead(null);setError('');setNotice('');};
  const navButton=(label,fn)=>h('button',{type:'button',className:'yt-link',disabled:busy,onClick:fn},label);
  const scrollMark=()=>{const scroller=nearestScroller();return {scroller,top:scroller?.scrollTop??0};};
  const enterAll=()=>{
    listOrigin.current=scrollMark();planNav.current.focus='all-heading';planNav.current.restore=null;setListOpen(true);
  };
  const leaveAll=()=>{
    planNav.current.focus='all-entry';planNav.current.restore=listOrigin.current;setListOpen(false);
  };
  const allEntry=()=>h('button',{type:'button',className:'yt-link','data-all-entry':true,disabled:busy,
    ref:node=>{if(node&&planNav.current.focus==='all-entry')restoreFocus(node);},onClick:enterAll},'全部任务');
  const plansEntry=()=>h('button',{type:'button',className:'yt-link','data-plan-entry':true,disabled:busy,
    ref:node=>{if(node&&planNav.current.focus==='entry')restoreFocus(node);},onClick:()=>{
      planNav.current={fromList:listOpen,entryScroll:scrollMark(),focus:'heading'};setPlansOpen(true);
    }},'计划');
  const headerLinks=Boolean(registerTaskHeader&&t&&!listOpen&&!plansOpen&&!planTicket&&!taskSubview&&!(following&&targetKind==='missing'));
  React.useLayoutEffect(()=>{
    if(!headerLinks)return;
    return registerTaskHeader(h('div',{className:'dock-task-links'},plansEntry(),allEntry()));
  },[registerTaskHeader,headerLinks,busy,listOpen]);
  const leavePlans=()=>{
    planNav.current.focus='entry';planNav.current.restore=planNav.current.entryScroll;
    setPlansOpen(false);setListOpen(planNav.current.fromList);setPlanTicket('');
  };
  const openPlanDetail=id=>{
    planNav.current.listScroll=scrollMark();planNav.current.focus='detail';planNav.current.restore=null;
    cancelRead();setRevision(null);setError('');setNotice('');
    setPlansOpen(false);setListOpen(false);setPlanTicket(id);
  };
  const backToPlans=()=>{
    planNav.current.focus=planTicket;planNav.current.restore=planNav.current.listScroll;
    cancelRead();setPlansOpen(true);setPlanTicket('');
  };
  const localRoute=plansOpen?'plans':planTicket?'detail':listOpen&&t?'all':'';
  const planSource=v?.schedule??v?.longPlan;
  const planChatLabel=planSource&&typeof returnToChat==='function'&&!['unknown','usage_unknown'].includes(planSource.operationStatus)?
    planSource.status==='draft'?'回原聊确认':
      (['long','recurring'].includes(planSource.kind)&&planSource.status==='paused_by_user' ||
       ['once','recurring'].includes(planSource.kind)&&planSource.status==='waiting_schedule'&&planSource.outcome==='armed')?'回原聊':'':'';
  React.useLayoutEffect(()=>{
    if(!registerTaskBack||!localRoute)return;
    if(localRoute==='plans')return registerTaskBack(leavePlans,'计划');
    if(localRoute==='detail')return registerTaskBack(backToPlans,'计划详情');
    return registerTaskBack(leaveAll,'全部任务');
  },[registerTaskBack,localRoute,planTicket]);
  const planIcon=name=>h('svg',{viewBox:'0 0 20 20',fill:'none',stroke:'currentColor',strokeWidth:1.35,
    strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true,focusable:false},h('path',{d:{
      clock:'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm0 3.5v4l2.6 1.5',
      once:'M12 16.5H4.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1V9M3.5 8h12M6.5 3v3m6-3v3m2 5.3a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8Zm0 1.5v2l1 .6',
      long:'M10 3 3 7l7 4 7-4-7-4ZM3 10l7 4 7-4M3 13l7 4 7-4',
    }[name]}));
  const renderPlanItems=(rows,group)=>h('ul',{className:'yt-plan-list'},...rows.map(({task,card,label,summary,next,kind})=>{
    const tone=group==='attention'||label.includes('核对')||label.includes('在途')?'attention':
      ['推进中','已领取','工作区已验收'].includes(label)?'active':'neutral';
    return h('li',{key:task.id},h('button',{type:'button',className:'yt-list-item yt-plan-row','data-plan-id':task.id,
      'data-group':group,'data-state-tone':tone,disabled:busy,onClick:()=>openPlanDetail(task.id)},
      h('span',{className:'yt-plan-icon'},planIcon(card?.kind==='recurring'?'clock':card?'once':'long')),
      h('span',{className:'yt-plan-copy'},h('span',{className:'yt-plan-titleline'},
        h('strong',{className:'ysu-task-summary',title:task.goal},taskCardBrief(task.goal,task.native?.projectRoot).title),h('span',{className:'yt-plan-type'},kind)),
        card?.kind==='recurring'?h('span',{className:'yt-plan-meta'},card.ruleText,
          card.nextPeriodText?' · 下一期：'+card.nextPeriodText:'',card.deferred?' · 下期暂缓':''):
        card?.time?h('time',{className:'yt-plan-meta',dateTime:card.time.iso},card.time.text):
          summary?h('span',{className:'yt-plan-meta'},summary,' · 下一步：',next):null),
      h('span',{className:'yt-plan-state'},label)));
  }));
  const plansPage=()=>{
    const unavailable=boardError||data.engineDir===null||data.planReadUnavailable===true;
    const groups=fullBoard&&!unavailable?taskPlanGroups(tasks):null;
    const entries=groups?Object.values(groups).flat():[];
    const paths=new Set(entries.map(({task})=>task.native?.projectRoot||null));
    const solePath=paths.size===1?[...paths][0]:null;
    const scopeLabel=solePath?.split(/[\\/]/u).filter(Boolean).at(-1)||'当前会话';
    const zone=scheduleClock.resolvedOptions().timeZone;
    return h('section',{className:'yt-plans','aria-label':'任务计划',...(registerTaskBack?{tabIndex:-1,'data-plan-heading':true}:{})},
      h('header',{className:'yt-plan-head'},
        h('div',{className:'yt-plan-heading'},!registerTaskBack&&h('h2',{tabIndex:-1,'data-plan-heading':true},'计划'),h('span',{className:'yt-plan-scope'},scopeLabel)),
        h('div',{className:'yt-plan-head-right'},
          entries.some(({card})=>card?.time)&&h('span',{className:'yt-plan-clock'},planIcon('clock'),
            entries.some(({card})=>card?.kind==='recurring')?'时间含时区':zone==='Asia/Shanghai'?'北京时间':'本地时区'),
          !registerTaskBack&&navButton(planNav.current.fromList?'返回全部任务':'返回当前任务',leavePlans))),
      unavailable?h('p',{className:'yt-plan-empty',role:'alert'},'暂时无法读取计划。'):
      !groups?h('p',{className:'yt-plan-empty',role:'status'},'正在读取计划…'):
      !entries.length?h('p',{className:'yt-plan-empty',role:'status'},'本会话暂无计划。'):
      h(React.Fragment,null,...[['attention','需要你处理'],['working','正在推进'],['upcoming','接下来']].map(([key,label])=>
        groups[key].length>0&&h('section',{className:'yt-plan-group',key,'aria-label':label},h('h3',null,label),renderPlanItems(groups[key],key))),
        groups.other.length>0&&h('details',{className:'yt-plan-other',open:otherPlansOpen,onToggle:event=>setOtherPlansOpen(event.currentTarget.open)},
          h('summary',null,'其他计划'),renderPlanItems(groups.other,'other'))));
  };
  const input=(key,rows,max,placeholder)=>h('textarea',{'aria-label':key==='goal'?'任务目标':'验收标准',rows,maxLength:max,value:displayed[key],placeholder,
    onChange:e=>update(key,e.target.value),style:{width:'100%',boxSizing:'border-box'}});
  if(following && targetKind==='missing')return h('section',{className:'sr-board',role:'status'},
    '这条提醒对应的任务或澄清草案已不在当前列表。',navButton('查看本会话任务',()=>setFollowing(false)));
  return h('div',{className:'sr-board','data-yunshu-session-tasks':'1',ref:planRoot},
    plansOpen ? plansPage() :
    listOpen && t ? h('section',{'aria-label':'本会话全部任务',tabIndex:-1,'data-all-heading':true},
      h('div',{className:'yt-list-head'},!registerTaskBack&&h('strong',null,'全部任务'),h('div',{className:'yt-nav-actions'},plansEntry(),!registerTaskBack&&navButton('返回当前任务',leaveAll))),
      h('ul',{className:'yt-list'},...families.map(group=>{
        const card=taskCardView(group.latest,tasks);
        return h('li',{key:group.root.id},h('button',{type:'button',className:'yt-list-item','data-current':group===currentFamily,
          disabled:busy,onClick:()=>chooseTask(group.latest.id,false)},
          h('span',{className:'yt-list-name',title:group.latest.goal},card.title),h('span',{className:'yt-list-state'},card.statusLabel)));
      })),
      ) :
    planTicket&&(boardError||!t||!v?.schedule&&!v?.longPlan)?h('section',{'aria-label':'计划详情',tabIndex:-1,'data-plan-detail-focus':true},
      !registerTaskBack&&navButton('返回计划',backToPlans),h('p',{role:'status'},'暂时无法读取这条计划。')):
    !t?h('div',{className:'sr-section'},h('strong',null,'暂无工单'),plansEntry()):
     h('div',planTicket?{tabIndex:-1,'data-plan-detail-focus':true}:null,
       (planTicket?planChatLabel||!registerTaskBack:!taskSubview&&!headerLinks)&&h('div',{className:'yt-nav'},
        planTicket?h('div',{className:'yt-nav-actions'},
           !registerTaskBack&&navButton('返回计划',backToPlans),
           planChatLabel&&h(PlanChatLink,{key:planTicket,React,label:planChatLabel,returnToChat,busy})):
           h('div',{className:'yt-nav-actions'},plansEntry(),allEntry())),
       h(TaskFocusCard,{key:previewKey,React,task:t,tasks,chooseTask:chooseRelated,act,cancelRead,busy,sessionId,call,refresh,
         read:read?.scope===previewKey?read:null,revision,setRevision,waiting:t.id===waitingTicket,returnToChat,readOnly:Boolean(planTicket),
         roleDirectory:{sessionId,call},registerTaskBack,staleRoles:Boolean(boardError),
         initialPane:!planTicket&&ordinaryPane.current?.ticket===t.id?ordinaryPane.current.pane:'progress',
         onPaneChange:!planTicket?pane=>{ordinaryPane.current={ticket:t.id,pane};}:undefined})),
    notice && h('p',{role:'status'},notice),error && h('p',{role:'alert',className:'sr-notice'},error));
}

function StarTaskBoard({ React, sessionId, data, call, refresh, renderActivity }) {
  const h = React.createElement
  const [selected, select] = React.useState('')
  const [draft, setDraft] = React.useState(null)
  const [notice, setNotice] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const sending = React.useRef(false)
  const tasks = data?.tasks || []
  const task = tasks.find(item => item.id === selected) || tasks[0]
  const steps = task?.assignments || []
  const control = task?.continuation
  const canEdit = control?.canEdit === true
  const returned = steps.filter(step => step.state === 'done').length
  const recent = (data?.actions || []).filter(row => row.runId === task?.id).slice(0, 8)
  const labels = { 'edit-goal': '修改目标', 'edit-step': '修改步骤', continue: '继续推进' }
  const roles = { explorer: '探索', builder: '执行', guardian: '复核' }
  const role = part => roles[part] || part || '待分派'
  const button = (label, action, attrs = {}) => h('button', { type: 'button', onClick: action, ...attrs }, label)
  const time = value => value ? new Date(value).toLocaleString('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false }) : ''
  function resultText(row) {
    if (row.status === 'failed') return row.error || '处理失败，请查看任务状态'
    if (row.status === 'processing') return '正在处理'
    if (row.status === 'queued') return row.error || '已排队，等待处理'
    if (row.status !== 'processed') return '状态未知'
    const result = row.result || {}
    if (result.kind === 'dispatch' || result.kind === 'revise+dispatch') return '已派给' + role(result.part) + '，等待交回'
    if (result.deferred === 'pending-dispatch') return '步骤已修订，在途派单保留原指令'
    if (result.deferred && result.reason) return '步骤已修订。' + result.reason
    return row.action === 'edit-goal' ? '目标已修订' : '步骤已修订'
  }
  function edit(action, step) {
    select(task.id)
    setNotice(null)
    setDraft({ action, runId: task.id, stepId: step?.message,
      value: action === 'edit-goal' ? task.goal : step.nextInstruction || step.sentObjective || step.ask })
  }
  async function submit(action) {
    if (sending.current || !task || (action === 'continue' ? !control?.canContinue : !canEdit)) return
    sending.current = true
    setBusy(true)
    const runId = task.id
    select(runId)
    const payload = { action, runId, requestId: crypto.randomUUID() }
    if (action === 'edit-goal') payload.goal = draft.value.trim()
    if (action === 'edit-step') Object.assign(payload, { stepId: draft.stepId, stepText: draft.value.trim() })
    try {
      const receipt = await call(sessionId, 'task-action', payload)
      if (!receipt?.accepted) throw new Error(receipt?.error || '任务操作未被接受')
      setNotice({ runId, kind: receipt.status, text: resultText({ ...receipt, action }) })
      if (receipt.status !== 'failed') setDraft(null)
      await refresh?.()
    } catch (error) {
      setNotice({ runId, kind:'failed', text: error.message || String(error) })
    } finally {
      sending.current = false
      setBusy(false)
    }
  }
  if (!task) return h('div', {className:'sr-board-empty'}, data ? '还没有任务记录' : '正在读取任务…')
  const stateId = 'sr-task-state-' + sessionId + '-' + task.id
  const next = control?.reason || '等待读取原任务记录。'
  const form = draft?.runId === task.id && h('form', { className: 'sr-editor', onSubmit: e => { e.preventDefault(); if (draft.value.trim()) void submit(draft.action) } },
    h('label', null, draft.action === 'edit-goal' ? '新任务目标' : '新步骤内容',
      h('textarea', { autoFocus: true, value: draft.value, maxLength: draft.action === 'edit-goal' ? 2000 : 1200,
        onChange: e => setDraft({ ...draft, value: e.target.value }) })),
    h('div', {className:'sr-actions'}, h('button', { type:'submit', className:'sr-primary', disabled: busy || !canEdit || !draft.value.trim() }, '保存修改'),
      button('取消', () => setDraft(null), { disabled:busy })))
  return h('div', {className:'sr-board'},
    tasks.length > 1 && h('label', {className:'sr-picker'}, '查看任务',
      h('select', { value: task.id, disabled: busy, onChange: e => { select(e.target.value); setDraft(null); setNotice(null) } },
        ...tasks.map(t => h('option', { key:t.id, value:t.id }, t.goal)))),
    h('section', {className:'sr-board-head'},
      h('div', { className:'sr-meta' }, h('span', {id:stateId, 'aria-live':'polite'}, next), h('span', null, time(task.updatedAt))),
      h('h2', { className:'sr-goal' }, task.goal),
      h('div', {className:'sr-actions'}, button('继续推进项目', () => submit('continue'), { className:'sr-primary', disabled: !control?.canContinue || busy || !!draft, 'aria-describedby':stateId }),
        button('修改任务目标', () => edit('edit-goal'), {disabled: !canEdit || busy})),
      form,
      notice?.runId === task.id && h('p', { role: notice.kind === 'failed' ? 'alert' : 'status', className:'sr-notice', 'data-status':notice.kind }, notice.text)),
    h('section', {className:'sr-section'}, h('div', {className:'sr-section-head'}, h('h3', null, '任务步骤'), h('span', null, returned + ' / ' + steps.length + ' 已交回')),
      steps.length ? h('ol', {className:'sr-steps'}, ...steps.map(s => h('li', { key:s.message, 'data-state':s.state },
        h('div', {className:'sr-step-top'}, h('strong', null, role(s.who)), h('span', null, s.stateText),
          !s.external && s.sentObjective && button('修改步骤', () => edit('edit-step', s), {disabled:!canEdit || busy})),
        h('p', null, s.nextInstruction || s.ask),
        s.got && h('blockquote', null, s.got),
        s.sentObjective && h('details', null, h('summary', null, '实际派单'), h('p', null, s.sentObjective),
          s.sentContext && h('p', null, s.sentContext), h('small', null, s.message)),
        s.codingActivity && h('details', null, h('summary', null, s.codingActivity.label || '编码记录'), renderActivity(s.codingActivity)))))
        : h('p', { className:'sr-muted' }, '等待第一张派单')),
    recent.length > 0 && h('section', {className:'sr-section'}, h('h3', null, '最近操作'),
      h('ol', {className:'sr-history'}, ...recent.map(a => h('li', {key:a.id, 'data-status':a.status},
        h('div', null, h('strong', null, labels[a.action]), h('time', null, time(a.processedAt || a.at))),
        h('p', null, resultText(a)))))))
}


  function BoardPanel(props) {
    const { React, sessionId, call, onClose, embedded = false, petTarget, onPetTargetDisplayed } = props
    const h = React.createElement
    const refreshBoard = React.useRef(null), refreshHealth = React.useRef(null)
    const [checking,setChecking] = React.useState(false)
    const [page,setPage]=React.useState(petTarget?'tasks':'home')
    const [deskPane,setDeskPane]=React.useState('')
    const [initialTicket,setInitialTicket]=React.useState('')
    const [ops,setOps]=React.useState(null)
    const headingRef=React.useRef(null),focusAfterNav=React.useRef(false),ticketDescription=React.useId()
    const names={home:'工作概览',tasks:'任务台',health:'系统自检与自愈',settings:'能力配置'}
    const taskBack=React.useRef(null),[taskSubview,setTaskSubview]=React.useState('');
    const registerTaskBack=React.useCallback((close,title)=>{
      taskBack.current=close;setTaskSubview(title);
      return ()=>{if(taskBack.current===close){taskBack.current=null;setTaskSubview('');}};
    },[]);
    const title=page==='tasks'&&taskSubview||names[page];
    const go=(id,ticket='')=>{focusAfterNav.current=true;setInitialTicket(ticket);setDeskPane('');setPage(id)};
    React.useLayoutEffect(()=>{
      if(page==='home' || !props.registerBack) return
      return props.registerBack(()=>taskBack.current?taskBack.current():go('home'),title)
    },[page,title,props.registerBack]);
    React.useLayoutEffect(()=>{
      if(!focusAfterNav.current)return
      focusAfterNav.current=false
      headingRef.current?.focus({preventScroll:true})
    },[page])
    React.useEffect(()=>{setPage(petTarget?'tasks':'home')},[sessionId,petTarget?.nonce])
    React.useEffect(()=>{
      if(page!=='health'||deskPane!=='repairs')return;
      setOps(null);
      return pollVisible(15000,async signal=>{
        try{
          const m=await call(sessionId,'bot-detail',{id:'maintenance'},signal)
          if(!Array.isArray(m?.items))throw Error('缺少维护记录')
          if(!signal.aborted)setOps({items:m.items,at:Date.now()})
        }catch{if(!signal.aborted)setOps({unavailable:true})}
      }).stop
    },[sessionId,call,page,deskPane])

    const scope = React.useRef({list:false, id:''})
    const onScope = React.useCallback((list,id) => {
      const previous = scope.current
      scope.current = {list,id}
      if (list && !previous.list) void refreshBoard.current?.()
    }, [])
    const [data, setData] = React.useState(null)
    const [fullBoard,setFullBoard] = React.useState(false)
    const [health, setHealth] = React.useState(null)
    const [err, setErr] = React.useState('')
    const [healthErr, setHealthErr] = React.useState('')
    const [showDone, setShowDone] = React.useState(false)
    const [showArch, setShowArch] = React.useState(false)
    const [openLines, setOpenLines] = React.useState({})
    const toggleLine = id => setOpenLines(v => {
      const current = v[id] === undefined
        ? Boolean(((data && data.lines && data.lines.lines) || []).find(l => l.id === id)?.needsYou)
        : v[id]
      return { ...v, [id]: !current }
    })

    const boardPage=page==='home'||page==='tasks';
    React.useEffect(() => {
      if(!boardPage)return;
      let nativeSession=false;
      scope.current={list:false,id:petTarget?.sessionId===sessionId?petTarget.ticketId:''};
      const poll=pollVisible(4000,async signal=>{
        try {
          let full=nativeSession&&scope.current.list;
          let v=await call(sessionId,'board',{limit:full?Number.MAX_SAFE_INTEGER:8},signal);
          if(signal.aborted)return;
          nativeSession=Boolean(v?.nativeTasks);
          if(nativeSession&&!full&&v.tasks?.length>=8){
            const ids=new Set(v.tasks.map(task=>task.id)), missing=id=>Boolean(id)&&!ids.has(id);
            if(scope.current.list||missing(scope.current.id||v.chatPlan?.runId)||
               v.tasks.some(task=>missing(task.native?.parentId)||missing(task.native?.childId))){
              v=await call(sessionId,'board',{limit:Number.MAX_SAFE_INTEGER},signal);
              full=true;
            }
          }
          if(!Array.isArray(v?.tasks))throw Error('工单视图不完整。');
          if(!signal.aborted){setData(v);setFullBoard(full);setErr('')}
        }catch(e){if(!signal.aborted)setErr(clientMessage(e))}
      });
      refreshBoard.current=poll.run;
      return ()=>{refreshBoard.current=null;poll.stop()};
    },[sessionId,petTarget,call,boardPage])

    React.useEffect(()=>{
      if(page!=='health'||deskPane==='repairs')return;
      setHealth(null);setHealthErr('');
      const poll=pollVisible(15000,async signal=>{
        setChecking(true);
        try{
          const v=await call(sessionId,'health',{},signal);
          if(!Array.isArray(v?.checks)||!Array.isArray(v?.problems))throw Error('检查结果不完整。');
          if(!signal.aborted){setHealth(v);setHealthErr('')}
        }catch(e){if(!signal.aborted)setHealthErr(clientMessage(e))}
        finally{if(!signal.aborted)setChecking(false)}
      });
      refreshHealth.current=poll.run;
      return ()=>{refreshHealth.current=null;poll.stop()};
    },[page,deskPane,sessionId,call])

    const bg = data?.background || { tasks: [], summary: {} }
    const bs = bg.summary || {}
    const s = data?.summary || {}
    const tasks = data?.tasks || []
    const problems = health?.problems || []
    const checks = health?.checks || []

    const bar = data && h('div', null,
      h('div', { className: 'ysu-bar' },
        h('span', null, '在做 ', h('b', null, s.working ?? 0)),
        h('span', null, '待跟进 ', h('b', null, s.attention ?? 0)),
        h('span', null, '已交回 ', h('b', null, s.done ?? 0))),
      (bs.total > 0 || bs.archived > 0) && h('div', { className: 'ysu-bar' },
        h('span', null, '后台：运行 ', h('b', null, bs.running ?? 0)),
        h('span', null, '失败 ', h('b', null, bs.failed ?? 0)),
        h('span', null, '完成 ', h('b', null, bs.done ?? 0)),
        h('span', null, '归档 ', h('b', null, bs.archived ?? 0))))


    const lineData = data?.lines || {}
    const lines = lineData.lines || []
    const expanded = id => {
      const v = openLines[id]
      if (v !== undefined) return v
      const line = lines.find(l => l.id === id)
      return Boolean(line && line.needsYou)
    }

    const entryRow = e => h('div', { className: 'ysu-row', key: e.id, 'data-lv': e.level },
      h('span', { className: 'ysu-who', 'data-r': e.source === 'run' ? 'builder' : 'codex' }, e.source === 'run' ? '联合体' : 'codex'),
      h('span', { className: 'ysu-ask' },
        h('div', null, e.title),
        e.summary ? h('div', { className: 'ysu-got' }, '↳ ' + e.summary) : null,
        e.resolved ? h('div', { className: 'ysu-step' }, '已处理：' + e.resolved.by + (e.resolved.note ? ' · ' + e.resolved.note : '')) : null
      ),
      h('span', { className: 'ysu-idle' },
        e.idleMinutes === null || e.idleMinutes === undefined ? ''
          : (e.idleMinutes < 1 ? '刚刚' : e.idleMinutes + ' 分钟前')),
      h('span', {
        className: 'ysu-st',
        'data-s': e.state === 'done' ? 'done' : (e.state === 'failed' || e.stalled ? 'stalled' : (e.state === 'running' ? 'running' : 'late')),
      }, e.stateText)
    )

    const lineCard = l => h('div', { className: 'ysu-card', key: l.id, 'data-lv': l.level },
      h('button', { type: 'button', className: 'ysu-goal ysu-toggle', 'aria-expanded': expanded(l.id), onClick: () => toggleLine(l.id) },
        (expanded(l.id) ? '▾ ' : '▸ ') + l.title
        + (l.counts && l.counts.open ? ' · ' + l.counts.open + ' 在办' : '')
        + (l.counts && l.counts.settled ? ' · ' + l.counts.settled + ' 已完成' : '')
      ),
      h('div', { className: 'ysu-meta' },
        l.groupedBy + (l.hidden ? ' · 另有 ' + l.hidden + ' 条' : '')),
      ...(expanded(l.id) ? (l.entries || []).map(entryRow) : [])
    )

    const problemCard = (p, i) => h('div', { className: 'ysu-prob', key: p.key || i, 'data-lv': p.level },
      h('div', { className: 'ysu-prob-what' },
        h('span', { className: 'ysu-own' }, '谁修：' + (p.owner || '云舒')),
        p.level === 'high' ? h('span', { className: 'ysu-own', style: { background: 'rgba(154,74,78,.28)' } }, '大') : null,
        p.what
      ),
      p.memoryHint ? h('div', { className: 'ysu-step' }, '记忆线索：' + p.memoryHint) : null,
      p.fix ? h('div', { className: 'ysu-prob-fix' }, p.fix) : null
    )

    const needsYouLines = lines.filter(l => l.needsYou)
    const fixingLines = lines.filter(l => !l.needsYou && l.state === 'open')
    const settledLines = lines.filter(l => l.state !== 'open')

    const needsYouNodes = needsYouLines.length
      ? h('div', null,
          h('div', { className: 'ysu-sec' }, '要你拍板 · ' + needsYouLines.length),
          ...needsYouLines.map(lineCard)
        )
      : null

    const fixingNodes = fixingLines.length
      ? h('div', null,
          h('div', { className: 'ysu-sec' }, '我们在修' + (bg.ledger?.stale ? ' · 台账停更，卡住判定暂停' : '')),
          ...fixingLines.map(lineCard)
        )
      : null

    const settledNodes = settledLines.length
      ? h('div', null,
          h('button', { type: 'button', className: 'ysu-sec ysu-toggle', 'aria-expanded': showDone, onClick: () => setShowDone(v => !v) },
            (showDone ? '▾ ' : '▸ ') + '已完成 ' + settledLines.length + ' 条线'),
          showDone ? h('div', null, ...settledLines.map(lineCard)) : null
        )
      : null

    const archiveNodes = (bg.archivedCount || 0) > 0
      ? h('div', null,
          h('button', { type: 'button', className: 'ysu-sec ysu-toggle', 'aria-expanded': showArch, onClick: () => setShowArch(v => !v) },
            (showArch ? '▾ ' : '▸ ') + '已归档 ' + bg.archivedCount + ' 条（死会话/已处理）'),
          showArch && bg.archived && bg.archived.length
            ? h('div', null, ...bg.archived.map(t => entryRow({
                id: t.id, source: 'background', title: t.title, state: t.state,
                stateText: t.stateText, summary: t.error || t.result || t.step || '',
                idleMinutes: t.idleMinutes, level: t.level, stalled: t.stalled, resolved: t.resolved,
              })))
            : null)
      : null

    const activityNode = activity => !activity ? null : h('section', {
      className: 'ysu-activity', 'data-state': activity.state, 'data-tone': activity.tone,
      'aria-label': '编码纠偏状态'
    },
      h('div', { className: 'ysu-activity-title' }, activity.label),
      h('dl', null,
        h('dt', null, '依据'), h('dd', null, activity.basis),
        h('dt', null, '下一步'), h('dd', null, activity.next)),
      activity.attemptId && h('small', null, '当前实现：' + activity.attemptId),
      activity.updatedAt && h('small', null, '记录更新时间：' + activity.updatedAt),
      activity.reason && h('small', null, '读取状态：' + activity.reason),
      (activity.rows || []).length > 0 && h('details', null,
        h('summary', null, '纠偏记录（按原票据顺序）'),
        activity.hiddenRows > 0 && h('small', null, '另有 ' + activity.hiddenRows + ' 条较早记录未展示'),
        h('ol', null, ...(activity.rows || []).map(row => h('li', { key: row.id },
          h('div', null, row.label + ' · ' + row.result),
          h('small', null, row.id + ' · ' + row.source),
          (row.startedAt || row.endedAt) && h('small', null, row.startedAt && '开始：' + row.startedAt,
            row.endedAt && ' · 结束：' + row.endedAt),
          row.kind !== 'prepared' && h('small', null,
            '实际请求数：' + (row.requestCount ?? '未知') + ' · tokens：' + (row.totalTokens ?? '未知')
            + ' · 费用（USD）：' + (row.costUsd ?? '未知')),
          row.appliedFiles?.length > 0 && h('small', null, '已应用：' + row.appliedFiles.join('、')
            + (row.hiddenAppliedFiles ? '（另有 ' + row.hiddenAppliedFiles + ' 个）' : '')),
          row.reason && h('small', null, '原因代码：' + row.reason)
        ))))
    )

    const legacyRank=row=>{
      const n=row.native
      if(!n?.workflow)return Infinity
      if(n.phase==='awaiting_final_owner')return n.closeoutPending===true?5:0;
      if(n.phase==='final_owner_rejected')return 1;
      if(n.phase==='awaiting_user')return n.choice?.status==='waiting'?0:n.choice?.status==='chosen'?2:Infinity
      if(n.phase==='changes_requested')return n.childId?Infinity:1
      return ({blocked:1,interrupted:1,approved:2,executing:3,planning:3,reviewing:3,ready:4})[n.phase]??Infinity
    }
    // A present overview (including an explicit null selection) is authoritative.
    // Only older hosts without this field use the legacy ordering of returned rows.
    const hasOverview=data!=null&&Object.hasOwn(data,'overview')
    const focusTask=hasOverview
      ? tasks.find(row=>row.id && row.id===data.overview?.currentTaskId)
      : [...tasks].filter(row=>Number.isFinite(legacyRank(row))).sort((a,b)=>legacyRank(a)-legacyRank(b))[0]
    const nativeFocus=focusTask?.native
    const waiting=Boolean(!err && nativeFocus?.workflow && nativeFocus.phase==='awaiting_user' && nativeFocus.choice?.status==='waiting')
    const runNodes = data && (petTarget && !data.nativeTasks
      ? h('p',{role:'status'},'此会话尚未载入提醒对应的云舒任务台。')
      : h(data.nativeTasks ? SessionTaskBoard : StarTaskBoard, { key:sessionId, React, sessionId, data, call, petTarget, onPetTargetDisplayed, initialTicket,renderActivity:activityNode,
      waitingTicket:waiting?focusTask.id:null, returnToChat:props.returnToChat, refresh: () => refreshBoard.current?.(), onScope, fullBoard, boardError:err, taskSubview, registerTaskHeader:props.registerTaskHeader, registerTaskBack:props.registerBack?registerTaskBack:undefined }))
    const passed=checks.filter(c=>c.ok===true), attention=checks.filter(c=>c.ok!==true)
    const otherProblems=problems.filter(p=>!attention.some(c=>c.id===p.key))
    const issues=attention.length+otherProblems.length
    const healthSummary=healthErr?'更新失败':!health?'正在读取':issues?issues+' 项需检查':
      passed.length?passed.length+' 项通过':'尚无检查结果'
    const checkNodes=h('section',{className:'yb-health-checks','aria-label':'检查结果'},
      h('header',{className:'yb-health-top'},
        h('strong',{className:'yb-health-title','data-alert':Boolean(issues||healthErr),'data-tone':passed.length&&!issues&&!healthErr?'okay':'neutral'},healthSummary),
        h('button',{type:'button',disabled:checking,onClick:()=>refreshHealth.current?.()},checking?'检查中…':'重新检查')),
      h('div',{className:'ysu-maint-body'},
        healthErr && h('p',{role:'alert'},(health?'上次记录保留。':'')+clientMessage(healthErr)),
        ...attention.map(c=>h('div',{key:c.id,className:'ysu-evidence'},h('h4',null,c.label),
          h('p',null,c.detail),c.fix&&h('details',null,h('summary',null,'处理方法'),h('p',null,c.fix)))),
        ...otherProblems.map(problemCard),
        passed.length>0&&h('details',{className:'yb-passed'},h('summary',null,'已通过 · '+passed.length+' 项'),
          ...passed.map(c=>h('p',{className:'ysu-check',key:c.id},h('strong',null,c.label),h('span',null,c.detail))))))

    const alerts = h(React.Fragment, null,
      err && h('div', { className: 'ysu-alert', role: 'alert' },
        (data ? '任务更新失败，以下保留上次结果：' : '任务读取失败：') + clientMessage(err)));

    const empty = (!data?.nativeTasks && !err && !lines.length && !tasks.length && !(bg.done && bg.done.length))
      ? h('div', { className: 'ysu-empty' },
          data ? '还没有任务。派一个活就会出现在这里。' : '正在读…')
      : null

    const rows=ops?.items??[],runs=rows.filter(i=>i.kind==='execution')
    const running=runs.filter(i=>i.status==='running'),bad=runs.filter(i=>i.status==='failed')
    const recent=runs.slice().sort((a,b)=>String(b.finishedAt||b.startedAt||'').localeCompare(String(a.finishedAt||a.startedAt||'')))[0]
    const repairs=!ops?'读取维护记录中':ops.unavailable?'维护记录未能读取':running.length?'正在修复 '+running.length+' 项':bad.length?'最近记录含 '+bad.length+' 次修复失败':recent?'最近修复：'+({succeeded:'验收通过',rolled_back:'已回退'}[recent.status]??recent.status):'暂无修复执行记录'
    const iconPaths={tasks:'M3 4h10v9H3z M5 7h6 M5 10h4',health:'M1 8h3l2-5 3 10 2-5h4',settings:'M2 5h4m3 0h5M2 11h7m3 0h2 M6 3v4 M10 9v4',
      next:'m6 4 4 4-4 4',back:'m10 4-4 4 4 4'}
    const icon=id=>h('svg',{viewBox:'0 0 16 16',fill:'none',stroke:'currentColor',strokeWidth:1.35,strokeLinecap:'round',
      strokeLinejoin:'round','aria-hidden':true},h('path',{d:iconPaths[id]}))
    const openPage=(id,status,attention=false)=>h('button',{type:'button',className:'yb-entry',
      'data-primary':id==='tasks',onClick:()=>go(id)},
      h('span',{className:'yb-entry-icon'},icon(id)),
      h('span',{className:'yb-label'},names[id]),
      h('span',{className:'yb-meta','data-alert':Boolean(status&&attention)},status||null),
      h('span',{className:'yb-chevron'},icon('next')))
    const tools=(heading,bots)=>h(BotTools,{key:sessionId+heading,React,sessionId,call,heading,bots,flat:true})
    const switcher=(name,items)=>h('nav',{className:'ys-module-switch yb-module-switch','aria-label':name},
      ...items.map(([id,label],index)=>h('button',{key:id,type:'button','aria-pressed':(deskPane||items[0][0])===id,onClick:()=>setDeskPane(index===0?'':id)},label)));
    const counts=[['执行中',s.working],['待跟进',s.attention],['已交回',s.done]]
    const emptySnapshot=data?.nativeTasks===true && Array.isArray(data.tasks) && tasks.length===0 &&
      counts.every(([,n])=>n===0) && (s.runs===undefined || s.runs===0) && !data.chatPlan &&
      (!hasOverview || data.overview?.currentTaskId===null)
    const quietEmpty=emptySnapshot && !err
    const focusView=focusTask?taskCardView(focusTask,tasks):null
    const focusTitle=focusView?.title
    const reviewSummary=nativeFocus?.phase==='changes_requested'&&nativeFocus.review?.summary
    const changeSummary=(typeof reviewSummary==='string'?clientMessage(reviewSummary):'')||focusView?.reason||focusView?.objective
    const focusBrief=changeSummary?.trim().split(/(?<=[。！？])\s*|[\r\n]+/u)[0]
    const focusBadge=nativeFocus?.phase==='awaiting_user'
      ? ({waiting:err?'上次记录：等待决定':'等你决定',expired:'选择已到期',chosen:'已选择，待接续'}[nativeFocus.choice?.status] || '待核对选择状态')
      : nativeFocus?.workflow && ['planning','executing','reviewing'].includes(nativeFocus.phase)
        ? '云舒 · '+focusView.statusLabel : focusView?.statusLabel
    const taskHint=err?'读取失败':!data?'读取中':quietEmpty||focusTitle?''
      :hasOverview&&data.overview?.currentTaskId!==null?'当前工单待核对'
      :data.chatPlan?.state==='clarifying'?'待澄清'
      :s.attention?s.attention+' 张待跟进':s.working?s.working+' 张执行中':s.done?s.done+' 张已交回'
      :tasks.length?'查看记录':data.nativeTasks?'查看工单':data.engineDir===null?'引擎未就绪':'暂无待办'
    const pageHeading=props.registerBack
      ?h('h2',{ref:headingRef,tabIndex:-1,className:'yb-head--embedded'},title)
      :h('header',{className:'yb-head'},
        page!=='home'&&h('button',{type:'button',className:'yb-back','aria-label':'返回 Bot 概览',onClick:()=>go('home')},icon('back'),'概览'),
        h('h2',{ref:headingRef,tabIndex:-1},names[page]));
    const content=page==='home'?h(React.Fragment,null,pageHeading,
      quietEmpty&&h('div',{className:'yb-pocket-empty'},
        h('p',null,'还没有工单。在原主聊天说说要做什么。'),
        typeof props.returnToChat==='function'&&h('button',{type:'button',className:'yb-return-chat',onClick:props.returnToChat},'回到主聊天')),
      focusTitle&&h('button',{type:'button',className:'yb-focus-link yb-docket','aria-label':'查看工单：'+focusTitle,'aria-describedby':ticketDescription+(focusBrief?' '+ticketDescription+'-objective':''),onClick:()=>go('tasks',focusTask.id)},
        h('span',{className:'yb-docket-copy'},
          h('span',{className:'ysu-phase','data-tone':focusView.tone,id:ticketDescription},focusBadge),
          h('strong',{className:'yb-docket-title'},focusTitle),
          focusBrief&&h('span',{className:'yb-docket-sub yb-docket-brief',id:ticketDescription+'-objective',title:focusBrief},focusBrief),
          focusView.schedule?.time&&h('time',{className:'yb-docket-sub',dateTime:focusView.schedule.time.iso},focusView.schedule.time.text)),
        h(TaskStub,{React,stages:focusView.stages,action:'查看工单'})),
      waiting&&h(PocketChoice,{React,choice:nativeFocus.choice,returnToChat:props.returnToChat}),
      h('nav',{className:'yb-stack yb-pocket-nav','aria-label':'云舒 Bot 页面'},
        (!props.registerBack||!focusTitle||err)&&openPage('tasks',taskHint,Boolean(err||(!focusTitle&&s.attention))),
        h('details',{className:'yb-pocket-tools'},h('summary',null,'工具与设置'),
          openPage('health',''),openPage('settings',''))),
      alerts)
      :h(React.Fragment,null,pageHeading,
        page==='tasks'?h(React.Fragment,null,alerts,runNodes,
           data&&!emptySnapshot&&(!data.nativeTasks||!props.registerTaskHeader)&&h('dl',{className:'yb-ledger','aria-label':'本会话工单概况'},
            ...counts.map(([label,count])=>h('div',{key:label,'data-alert':label==='待跟进'&&count>0},
              h('dt',null,label),h('dd',null,count??'—')))),
          needsYouNodes,fixingNodes,settledNodes,archiveNodes,empty)
        :page==='health'?h(React.Fragment,null,
          switcher('系统自检分区',[['checks','检查结果'],['repairs','修复日志']]),
          h('div',{className:'yb-module-pane',hidden:deskPane==='repairs'},checkNodes),
          h('div',{className:'yb-module-pane',hidden:deskPane!=='repairs'},
            h('div',{className:'yb-state'},h('strong',null,repairs)),
            tools('修复记录',[{id:'maintenance',name:'故障与修复记录'},{id:'health',name:'网络诊断'}])))
        :h(React.Fragment,null,
          switcher('能力配置分区',[['channels','成员与渠道'],['extensions','技能与插件']]),
          h('div',{className:'yb-module-pane',hidden:deskPane==='extensions'},h(TaskDirectory,{key:sessionId,React,sessionId,call,active:deskPane!=='extensions'})),
          h('div',{className:'yb-module-pane',hidden:deskPane!=='extensions'},tools('扩展管理',[{id:'skills',name:'工作区技能'},{id:'plugins',name:'已装插件'}]))))
    return h('div',{className:'ysu-panel yb-shell',onClickCapture:revealBoardDisclosure,onClick:e=>e.stopPropagation()},
      h('section',{className:'yb-page',key:page,'aria-label':names[page]},content))
  }

  function labelOf(who) {
    const map = { builder: '动手', explorer: '探路', guardian: '把关', external: '外部程序', self: '自己', codex: 'codex' }
    return map[who] || who || '未知'
  }

  /* ───────── Remote 描述：必须在浏览器侧本地构造 ─────────
   * 踩过的坑（评审 B 实测）：浏览器里 `require('@yunshu/dsh-united')` 不会抛错，
   * 而是命中「本模块自己已注册的 factory」，拿回来的是 {inject, apply}，
   * 于是 `.remoteInfo` 是 undefined → $mount(undefined) → TypeError → 整个面板静默不挂。
   * 网关真正要的只有这些字段（client.browser.js: validateContribution / prepareInvocation），
   * 不需要 Zod 校验器，所以这里手写一份即可。wire 名必须和 index.mjs 的 parameter() 一致。
   */
  function makeRemoteInfo(zod) {
    const codec = (type, jsonSchema, schema) => ({
      mode: 'strict',
      typeSymbol: '@yunshu/yunshuUnited#' + type,
      create: () => schema || zod.any(),
      jsonSchema,
    })
    const param = (name, wire, jsonSchema, typeSymbol, schema) => ({
      name,
      wire,
      source: 'json',
      codec: Object.assign(codec(name, jsonSchema, schema), typeSymbol ? { typeSymbol } : {}),
    })
    return {
      package: '@yunshu/dsh-united',
      descriptors: [{
        id: '@yunshu/dsh-united#' + NAMESPACE + '/request',
        namespace: NAMESPACE,
        method: 'request',
        service: NAMESPACE,
        description: '联合体任务台操作',
        invocation: { kind: 'direct' },
        parameters: [
          param('agent', 'agentId', { type: 'string' }, '@deepseek-ai/dsh-session/types#SessionId'),
          param('action', 'action', { type: 'string' }),
          param('payload', 'payload', {}),
        ],
        cancellation: { parameter: 'signal' },
        result: codec('result', {}),
        sourceLocation: { file: 'packages/yunshu-united-plugin/client.js', line: 1, column: 1 },
      }],
    }
  }

  async function mount(ctx, info, React) {
    const disposeRemote = await ctx.remote.$mount(info)
    let ui
    try {
      ui = ctx.inject(['remote.' + NAMESPACE, 'slots'], inner => {
        const style = document.createElement('style')
        style.textContent = CSS
        document.head.append(style)

        const call = async (sessionId, action, payload, signal) => {
          const res = await inner.remote[NAMESPACE].request(sessionId, action, payload || {}, signal)
          // 网关返回的是信封 {ok,value} / {ok:false,error}，面板要的是 value
          if (!res || res.ok !== true) {
            const error = new Error((res && res.error && res.error.message) || '远程调用失败')
            error.code = res && res.error && res.error.code
            throw error
          }
          return res.value
        }

        // Offer a receipt repair at the original human turn, never as a second chat.
        // turnOutline is only a display filter: the RPC re-reads both the original event and ledger.
        const TicketMediaPlayer = makeYunshuTicketMediaPlayer(React);
        function OriginalTicketMedia({sessionId,requestId}) {
          const h=React.createElement,[source,setSource]=React.useState(null);
          // Metadata only, and only on the active matching turn. No media fetch until an explicit click.
          React.useEffect(()=>{
            let closed=false,timer=null,flight=null;
            const probe=async()=>{
              if(closed||document.hidden||flight)return;
              const ac=new AbortController();flight=ac;
              const deadline=setTimeout(()=>ac.abort(),4500);
              try{
                const row=await call(sessionId,'locate-chat-media',{requestId},ac.signal);
                if(!closed&&flight===ac)setSource(!ac.signal.aborted&&row?.binding?.sessionId===sessionId?row:null);
              }catch{if(!closed&&flight===ac)setSource(null);}
              finally{
                clearTimeout(deadline);
                if(flight===ac){flight=null;if(!closed&&!document.hidden)timer=setTimeout(probe,6000);}
              }
            };
            const visibility=()=>{
              clearTimeout(timer);
              if(document.hidden){flight?.abort();flight=null;setSource(null);}
              else void probe();
            };
            document.addEventListener('visibilitychange',visibility);void probe();
            return ()=>{closed=true;document.removeEventListener('visibilitychange',visibility);clearTimeout(timer);flight?.abort();};
          },[sessionId,requestId]);
          if(!source||source.binding.sessionId!==sessionId)return null;
          const readMedia=(b,{signal})=>call(sessionId,'read-chat-media',
            {requestId,ticketId:b.ticketId,mediaBinding:b.revision},signal);
          return h('div',{'data-yunshu-chat-media':'1',style:{marginBlock:'6px',fontSize:'13px'}},
            h('span',null,source.phase==='changes_requested'?'退回样片 · 未通过验收':'本版样片 · 预览不会签收'),
            h(TicketMediaPlayer,{binding:source.binding,readMedia}));
        }
        function ChoiceReceiptTail({sessionId,turn,useProjection}) {
          const turns=useProjection('turnOutline');
          const last=Array.isArray(turns)?turns.at(-1):null;
          const settled=turn?.status==='closed' && last?.turn===turn.turn;
          const manuscript=settled && /^云舒定稿 ([a-f0-9]{12})$/u.exec(last.prompt??'');
          if(manuscript && sessionId)return React.createElement(ManuscriptReceipt,{
            key:sessionId+':manuscript:'+last.seq+':'+manuscript[1],sessionId,code:manuscript[1]});
          const opinion=settled && /^云舒成品 ([a-f0-9]{32}) (满意|退回)$/u.exec(last.prompt??'');
          if(opinion && sessionId)return React.createElement(FinalOpinionReceipt,{
            key:sessionId+':final:'+last.seq,sessionId,requestId:opinion[1],accepted:opinion[2]==='满意'});
          const match=settled &&
            /^云舒选择 ([a-f0-9]{32}) [012]$/u.exec(last.prompt??'');
          return match && sessionId ? React.createElement(React.Fragment,{key:sessionId+':'+last.seq},
            React.createElement(ChoiceReceiptButton,{sessionId,requestId:match[1]}),
            React.createElement(OriginalTicketMedia,{key:sessionId+':media:'+match[1],sessionId,requestId:match[1]})) : null;
        }
        // The tail is an affordance on the user's own completed chat turn, not the verifier.
        // The RPC never receives a vote; its server independently checks the original user event.
        function FinalOpinionReceipt({sessionId,requestId,accepted}) {
          const h=React.createElement, [ticket,setTicket]=React.useState(null), [notice,setNotice]=React.useState('');
          const [busy,setBusy]=React.useState(false), [pending,setPending]=React.useState(false);
          const inFlight=React.useRef(false), mounted=React.useRef(false);
          const pendingNotice='已记录认可，待核对结案。', unknownNotice='成品意见尚未核实，无需重发。';
          React.useEffect(()=>{
            mounted.current=true;const ac=new AbortController();
            call(sessionId,'locate-chat-receipt',{kind:'final',requestId},ac.signal).then(row=>{
              if(ac.signal.aborted||row?.kind!=='final'||row.requestId!==requestId||typeof row.runId!=='string'||!row.runId)return;
              if(accepted&&row.closeoutPending===true){setPending(true);setNotice(pendingNotice);}
              setTicket(row.runId);
            }).catch(()=>{});
            return ()=>{mounted.current=false;ac.abort();};
          },[sessionId,requestId]);
          const apply=async()=>{
            if(!ticket||inFlight.current)return;
            // Guard clicks synchronously. Unlock only when the same request is
            // still unresolved, so a lost reply never needs a new chat message.
            inFlight.current=true;setBusy(true);
            let settled=false;
            try{
              const v=await call(sessionId,'reconcile-final-quality',{runId:ticket,requestId});
              if(!mounted.current)return;
              const q=v?.finalQuality;
              const matches=v?.runId===ticket&&q?.requestId===requestId&&q.status===(accepted?'accepted':'rejected');
              if(matches&&accepted&&(v.closeoutPending===true||v.phase==='awaiting_final_owner')){
                setPending(true);setNotice(pendingNotice);return;
              }
              settled=matches&&(accepted?['approved','reported'].includes(v.phase):v.phase==='final_owner_rejected');
              if(settled){
                setTicket(null);
                setNotice(accepted?'已记录：你认可这版成品。':'已记录：这版成品需要修改。');
              }else setNotice(pending?pendingNotice:unknownNotice);
            }catch{if(mounted.current)setNotice(pending?pendingNotice:unknownNotice);}
            finally{if(!settled)inFlight.current=false;if(mounted.current)setBusy(false);}
          };
          if(!ticket&&!notice)return null;
          return h('div',{'data-yunshu-final-receipt':'1',style:{marginBlock:'6px',fontSize:'13px'}},
            ...(notice?[h('span',{role:'status'},notice)]:[]),
            ...(ticket?[h('button',{type:'button',disabled:busy,onClick:apply,style:{font:'inherit',color:'inherit',padding:'5px 12px',border:'1px solid currentColor',borderRadius:'8px',background:'transparent',cursor:busy?'wait':'pointer',...(notice?{marginInlineStart:'8px'}:{})}},
              busy?'正在核对这版成品…':pending?'核对结案':notice?'重新核对':'记录我刚发的成品意见')]:[]));
        }
        function recoveryNotice(e,beforeWrite) {
          // Only display curated categories; do not echo RPC diagnostics containing paths or credentials.
          if(!beforeWrite)return '尚未确认选择回执。请查看原工单状态，不要重发。';
          const message=String(e?.message??'');
          if(/桌面所有者|真实用户回复|原主聊天|原聊输入来源/.test(message))
            return '未能验证原对话的操作者，选择没有提交。不必再发消息。';
          if(/修订|原票|当前请求|工单版本|项目决定|已暂停|排队输入|当前回合|最新回复|最近一条|已到期/.test(message))
            return '原工单或对话状态已变化，本次没有提交选择。';
          return beforeWrite?'暂时无法核对原工单，未提交选择。':'尚未确认选择回执。请查看原工单状态，不要重发。';
        }
        function ChoiceReceiptButton({sessionId,requestId}) {
          const h=React.createElement,[ticket,setTicket]=React.useState(null),[notice,setNotice]=React.useState('');
          const used=React.useRef(false),mounted=React.useRef(false),[busy,setBusy]=React.useState(false);
          React.useEffect(()=>{
            mounted.current=true;const ac=new AbortController();
            call(sessionId,'locate-chat-receipt',{kind:'choice',requestId},ac.signal).then(async row=>{
              if(ac.signal.aborted||row?.kind!=='choice'||row.requestId!==requestId||typeof row.runId!=='string'||!row.runId)return;
              const runId=row.runId;
              // Verify the current native RPC principal, real session event and original ticket before
              // offering the action. This inspection neither answers the ticket nor starts a worker.
              try {
                const check=await call(sessionId,'inspect-chat-choice',{runId,requestId},ac.signal);
                if(ac.signal.aborted)return;
                if(check?.eligible===true && check.runId===runId && check.requestId===requestId)setTicket(runId);
                else setNotice(recoveryNotice(null,true));
              } catch(e){if(!ac.signal.aborted)setNotice(recoveryNotice(e,true));}
            }).catch(()=>{}); // No known matching ticket -> no recovery affordance.
            return ()=>{mounted.current=false;ac.abort();};
          },[sessionId,requestId]);
          const apply=async()=>{
            if(!ticket||used.current)return;
            used.current=true;setBusy(true);setNotice('');
            try {
              const v=await call(sessionId,'reconcile-chat-choice',{runId:ticket,requestId});
              if(!mounted.current)return;
              const c=v?.choice;
              if(v?.runId!==ticket || c?.id!==requestId || !['chosen','declined'].includes(c.status)){
                setNotice('尚未确认选择回执。请查看原工单状态，不要重发。');
              }else if(c.status==='declined'){
                setNotice('已记录：暂不选择。');
              }else{
                setNotice('选择已记入原工单。制作进度以工单回执为准。');
              }
            }catch(e){
              if(mounted.current)setNotice(recoveryNotice(e,false));
            }finally{if(mounted.current)setBusy(false);}
          };
          if(!ticket&&!notice)return null;
          return h('div',{'data-yunshu-choice-receipt':'1',style:{marginBlock:'6px',fontSize:'13px'}},
            notice?h('span',{role:'status'},notice):h('button',{type:'button',disabled:busy,onClick:apply,
              style:{font:'inherit',padding:'5px 12px',border:'1px solid currentColor',borderRadius:'8px',background:'transparent',color:'inherit',cursor:busy?'wait':'pointer'}},
              busy?'正在核对原工单…':'继续处理我已发送的选择'));
        }
        // One outstanding write marker per original session. Remounting a tail after an unknown
        // transport outcome may read the ledger, but is not a reason to repeat the write.
        const lastManuscriptWrite=new Map(),sampleClaims=new Set(),sampleTicketFlights=new Map();
        function ManuscriptReceipt({sessionId,code}) {
          const h=React.createElement,[view,setView]=React.useState(null),life=React.useRef(null);
          const exact=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
          const valid=r=>r&&r.code===code&&typeof r.runId==='string'&&
            /^r-ui-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(r.runId)&&
            ['awaiting_manuscript_confirmation','already_frozen','manuscript_proposal_expired','manuscript_proposal_superseded'].includes(r.status)&&
            typeof r.fileName==='string'&&r.fileName.length<=220&&/\.txt$/iu.test(r.fileName)&&
            r.fileName.split('/').every(s=>s&&!s.startsWith('.')&&!/[ .]$|[\\:*?"<>|~\u0000-\u001f]/u.test(s));
          const current=c=>c&&c===life.current&&!c.ac.signal.aborted;
          const show=(c,stage)=>{if(current(c))setView({sessionId,code,row:c.row,stage});};
          const playbackKeys=['sessionId','ticketId','revision','artifactId','sha256','mime'];
          function playbackOf(b,row){
            if(!exact(b,playbackKeys)||b.sessionId!==sessionId||b.ticketId!==row.runId||b.mime!=='audio/wav'||
               typeof b.revision!=='string'||!/^[a-f0-9]{32}$/u.test(b.revision)||
               typeof b.artifactId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(b.artifactId)||
               typeof b.sha256!=='string'||!/^[a-f0-9]{64}$/u.test(b.sha256))return null;
            return Object.freeze(Object.fromEntries(playbackKeys.map(k=>[k,b[k]])));
          }
          function bound(c,r){
            if(!valid(r)||(c.row&&(r.runId!==c.row.runId||r.fileName!==c.row.fileName)))return null;
            const row={runId:r.runId,fileName:r.fileName,status:r.status};
            if(!Object.hasOwn(r,'sample'))return row;
            if(row.status!=='already_frozen')return null;
            const p=r.sample;
            if((p?.status==='can_generate'||p?.status==='short_sample_can_reconcile')&&exact(p,['status','bindingId'])&&typeof p.bindingId==='string'&&/^[a-f0-9]{32}$/u.test(p.bindingId))
              row.sample={status:p.status,bindingId:p.bindingId};
            else if(p?.status==='awaiting_independent_listening'&&exact(p,['status','durationMs',...['playback','listening'].filter(k=>Object.hasOwn(p,k))])&&
                    Number.isInteger(p.durationMs)&&p.durationMs>=1&&p.durationMs<=12000){
              row.sample={status:p.status,durationMs:p.durationMs};
              // Duration is a ledger fact independent of the optional capability to read its bytes.
              if(earlyListeningLabel(p.listening)&&p.listening!=='no_short_sample')row.sample.listening=p.listening;
               const b=playbackOf(p.playback,row);if(b)row.sample.playback=b;
            }
            else if((p?.status==='short_sample_outcome_unknown'||p?.status==='awaiting_local_sample_renderer')&&exact(p,['status']))
              row.sample={status:p.status};
            else return null;
            return row;
          }
          // A local marker is only a veto on another click, never evidence of success. An actual
          // reload can only display a finished sample if the host reads back the current production.
          const mark=(id,repair)=> (repair?'yunshu:sample-reconcile:v1:':'yunshu:sample-click:v1:')+id;
          function claimed(id,repair=false){
            const k=mark(id,repair);if(sampleClaims.has(k))return true;
            try{return window.sessionStorage?.getItem(k)==='1';}catch{return true;}
          }
          function claim(id,repair){
            if(claimed(id,repair))return false;
            const k=mark(id,repair);sampleClaims.add(k);
            try{const s=window.sessionStorage;if(s){s.setItem(k,'1');if(s.getItem(k)!=='1')return false;}}catch{return false;}
            return true;
          }
          function stage(c){
            const r=c.row,p=r?.sample;
            if(r?.status==='already_frozen'){
              if(p?.status==='awaiting_independent_listening')return 'known';
              if(p?.status==='short_sample_outcome_unknown'||(p?.status==='can_generate'&&(claimed(p.bindingId)||claimed(p.bindingId,true)))||
                 (p?.status==='short_sample_can_reconcile'&&claimed(p.bindingId,true))||
                 (c.lastSample&&(!p||p.status==='awaiting_local_sample_renderer')))return 'sample-unknown';
            }
            return r?.status==='awaiting_manuscript_confirmation'&&c.issued?'unknown':'known';
          }
          async function request(c,mode='read'){
            if(!current(c)||c.busy)return;
            const make=mode==='sample',repair=mode==='repair',sampleWrite=make||repair,register=mode==='register';
            let args={code},flightKey=null;
            if(register){
              if(c.issued||lastManuscriptWrite.get(sessionId)===code||c.row?.status!=='awaiting_manuscript_confirmation')return;
              c.issued=true;lastManuscriptWrite.set(sessionId,code);
            }
            if(sampleWrite){
              const p=c.row?.sample;
              if(c.row?.status!=='already_frozen'||p?.status!==(repair?'short_sample_can_reconcile':'can_generate'))return;
              flightKey=sessionId+'|'+c.row.runId;
              // Both effects share one ticket flight, but a previous generation attempt is NOT a
              // reconciliation attempt. The host rechecks the physical artifacts before appending.
              if(sampleTicketFlights.has(flightKey)||(!repair&&claimed(p.bindingId,true))||!claim(p.bindingId,repair)){show(c,'sample-unknown');return;}
              sampleTicketFlights.set(flightKey,c);c.lastSample=p.bindingId;args={code,bindingId:p.bindingId};
            }
            c.busy=true;
            if(c.row)show(c,make?'generating':repair?'reconciling':register?'sending':'reading');
            const flight=new AbortController();c.flight=flight;
            let stopWait,timer;
            const stopped=new Promise((_,reject)=>{stopWait=reject;});
            // Once the host has recorded a production intent, UI timeout/unmount must not cancel it.
            // Release our observer only; the host enforces the job's own scope, lease and cancellation.
            const stop=()=>{clearTimeout(timer);stopWait(new Error('MANUSCRIPT_UI_WAIT_ENDED'));if(!sampleWrite)flight.abort();};
            c.ac.signal.addEventListener('abort',stop,{once:true});timer=setTimeout(stop,6000);
            try{
              const action=make?'generate-manuscript-short-sample':repair?'reconcile-manuscript-short-sample':register?'reconcile-manuscript-receipt':'locate-manuscript-receipt';
              const result=await Promise.race([stopped,call(sessionId,action,args,flight.signal)]);
              if(!current(c)||flight.signal.aborted||c.flight!==flight)return;
              const row=bound(c,result);
              if(!row||(register||sampleWrite)&&row.status!=='already_frozen'){
                if(c.row)show(c,sampleWrite||c.lastSample?'sample-unknown':'unknown');
                return;
              }
              // A successful transport response is not a rendering receipt.
              if(sampleWrite&&row.sample?.status!=='awaiting_independent_listening'){
                if(row.sample?.status==='awaiting_local_sample_renderer'||row.sample?.status==='short_sample_outcome_unknown')c.row=row;
                show(c,'sample-unknown');return;
              }
              c.row=row;show(c,stage(c));
            }catch{if(current(c)&&c.flight===flight&&c.row)show(c,sampleWrite||c.lastSample?'sample-unknown':'unknown');}
            finally{
              clearTimeout(timer);c.ac.signal.removeEventListener('abort',stop);
              if(c.flight===flight){c.flight=null;c.busy=false;}
              if(flightKey&&sampleTicketFlights.get(flightKey)===c)sampleTicketFlights.delete(flightKey);
            }
          }
          React.useEffect(()=>{
            const c={ac:new AbortController(),busy:false,issued:lastManuscriptWrite.get(sessionId)===code,lastSample:null,row:null,flight:null};
            life.current=c;setView(null);void request(c);
            return ()=>{if(life.current===c)life.current=null;c.ac.abort();};
          },[sessionId,code]);
          const c=life.current;
          if(!view?.row||view.sessionId!==sessionId||view.code!==code||!c)return null;
          const {row,stage:phase}=view,p=row.sample;
          const unknown=phase==='unknown'||phase==='sample-unknown';
          const message=phase==='sample-unknown'?(p?.status==='awaiting_local_sample_renderer'?'本地短样生成器未就绪 · 短样结果尚未确认。':'定稿已登记 · 短样结果尚未确认。'):phase==='unknown'?'登记结果尚未确认。':phase==='reading'?'正在核对原工单…':
            phase==='sending'?'正在登记…':phase==='generating'?'正在生成试听短样…':phase==='reconciling'?'正在核对已有短样…':
            row.status==='already_frozen'&&p?.status==='short_sample_can_reconcile'?'定稿已登记 · 已有短样待核对':
            row.status==='already_frozen'&&p?.status==='awaiting_independent_listening'?'试听短样 '+p.durationMs+' 毫秒 · '+(earlyListeningLabel(p.listening)||'待独立听审'):
            row.status==='already_frozen'&&p?.status==='awaiting_local_sample_renderer'?'定稿已登记 · 本地短样生成器未就绪':({
              awaiting_manuscript_confirmation:'待登记',already_frozen:'定稿已登记 · 短样待生成',
              manuscript_proposal_expired:'提案已过期',manuscript_proposal_superseded:'提案已被替换',
            })[row.status];
          const button=(label,onClick)=>h('button',{type:'button',onClick,
            style:{font:'inherit',padding:'3px 9px',border:'1px solid currentColor',borderRadius:'7px',background:'transparent',color:'inherit',cursor:'pointer'}},label);
          return h('div',{'data-yunshu-manuscript-receipt':'1',
            style:{marginBlock:'6px',display:'flex',flexWrap:'wrap',alignItems:'center',gap:'6px',fontSize:'13px'}},
            h('span',{style:{overflowWrap:'anywhere'}},row.fileName),h('span',{role:'status'},message),
            unknown?button('重新核对',()=>request(c)):phase==='known'&&row.status==='awaiting_manuscript_confirmation'&&!c.issued?
            button('登记这份定稿',()=>request(c,'register')):phase==='known'&&row.status==='already_frozen'&&p?.status==='can_generate'?
            button('生成试听短样',()=>request(c,'sample')):phase==='known'&&row.status==='already_frozen'&&p?.status==='short_sample_can_reconcile'?
            button('核对已生成短样',()=>request(c,'repair')):null,
            phase==='known'&&p?.status==='awaiting_independent_listening'&&p.playback?
            h('div',{'data-yunshu-manuscript-audio':'1'},h(TicketMediaPlayer,{binding:p.playback,readMedia:(b,{signal})=>{
              // No URL, filename or content authority crosses this boundary. The host rechecks the original event.
              if(!current(c)||signal.aborted||c.row!==row||!playbackKeys.every(k=>b[k]===p.playback[k]))throw new Error('STALE_SAMPLE_RECEIPT');
              return call(sessionId,'read-manuscript-short-sample',{code,bindingId:b.revision},signal);
            }})):null);
        }
        inner.slots.inject('conversation.chat.turnTail',()=>inner.slots.register({
          name:'conversation.chat.turnTail',id:'@yunshu/dsh-united/choice-receipt'
        },ChoiceReceiptTail));

        const Root = props => {
          const h = React.createElement
          // embedded：装进 dock 抽屉时只画面板、不画按钮（输入框左侧不再多一个入口）
          const embedded = props.embedded === true
          const [open, setOpen] = React.useState(embedded)
          const [healthState, setHealthState] = React.useState('idle')
          const [label, setLabel] = React.useState('')

          // 未成功读到体检结果时保留灰灯，不能把未知状态显示成正常。
          React.useEffect(() => {
            setHealthState('idle')
            setLabel('')
            if (embedded || !props.sessionId) return
            let aborted = false
            const tick = async () => {
              try {
                const v = await call(props.sessionId, 'health', {})
                if (aborted) return
                if (!Array.isArray(v?.problems)) throw new Error('health payload missing problems')
                const n = v.problems.length
                setHealthState(n === 0 ? 'ok' : v.problems.some(p => p.level === 'high') ? 'late' : 'warn')
                setLabel(n > 0 ? '任务·' + n + ' 待修' : '任务')
              } catch {
                if (!aborted) { setHealthState('idle'); setLabel('任务·状态未知') }
              }
            }
            tick()
            const t = setInterval(tick, 10000)
            return () => { aborted = true; clearInterval(t) }
          }, [props.sessionId, embedded])

          return h('div', { className: embedded ? 'ysu-wrap ysu-embedded' : 'ysu-wrap' },
            open ? h(BoardPanel, { key:props.sessionId, React, returnToChat:props.returnToChat, sessionId: props.sessionId, call, embedded, registerBack:props.registerBack, registerTaskHeader:props.registerTaskHeader, petTarget:props.petTarget, onPetTargetDisplayed:props.onPetTargetDisplayed, onClose: () => setOpen(false) }) : null,
            !embedded && h('button', {
              type: 'button',
              className: 'ysu-chip',
              'data-health': healthState,
              title: label || '任务台',
              disabled: !props.sessionId,
              'aria-expanded': open,
              onClick: () => setOpen(v => !v),
            },
              h('span', { className: 'ysu-chip-dot', 'data-s': healthState, 'aria-hidden': true }),
              h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': true },
                h('path', {
                  d: 'M4 6.5h16M4 12h16M4 17.5h10',
                  fill: 'none', stroke: 'currentColor', strokeWidth: 1.6,
                  strokeLinecap: 'round',
                })),
              h('span', null, label || '任务')
            )
          )
        }

        // Queue this panel until dock is ready; do not restore the independent button.
        const dockEntry = {
          group: 'panel', id: 'united-board', label: '云舒 Bot',
          status: () => 'unknown', describe: () => '',
          render: dockProps => React.createElement(Root, { sessionId: dockProps.sessionId, embedded: true, returnToChat:dockProps.returnToChat, registerBack:dockProps.registerBack, registerTaskHeader:dockProps.registerTaskHeader, petTarget:dockProps.petTarget, onPetTargetDisplayed:dockProps.onPetTargetDisplayed }),
        }
        if (window.__yunshuDock?.register) {
          const dockOff = window.__yunshuDock.register(dockEntry)
          if (dockOff) inner.effect(() => () => { try { dockOff() } catch {} })
        } else {
          const queue = window.__yunshuDockQueue = window.__yunshuDockQueue || []
          let closed = false, attached = false, detach = null
          // Non-enumerable: a legacy dock can still register this plain entry; a new dock
          // hands the registration back to its owner without copying the hook into its registry.
          Object.defineProperty(dockEntry, Symbol.for('@yunshu/dsh-dock/attach-queued'), {
            value(register) {
              if (closed || attached) return
              attached = true
              const off = register(dockEntry)
              if (closed) off() // A subscriber may dispose this scope while register() notifies.
              else detach = off
            },
          })
          inner.effect(() => () => {
            if (closed) return
            closed = true
            const i = queue.indexOf(dockEntry)
            if (i !== -1) queue.splice(i, 1)
            const off = detach; detach = null
            off?.() // Dock's identity check preserves a newer owner of the same key.
          })
          if (!closed) queue.push(dockEntry)
        }

        inner.effect(() => () => { try { style.remove() } catch {} })
      })
      await ui
    } catch (error) {
      await ui?.dispose?.()
      await disposeRemote?.()
      throw error
    }
    return async () => { await ui.dispose(); await disposeRemote() }
  }

  const factory = require => {
    return {
      inject: ['remote', 'slots'],
      apply: ctx => {
        const React = require('react')
        let dispose = null
        let disposed = false
        ctx.effect(() => {
          // 本地构造 Remote 描述；不要 require 自己的包（会拿回 {inject, apply}）
          const info = makeRemoteInfo(require('zod').z || require('zod'))
          mount(ctx, info, React).then(d => {
            if (disposed) { d?.(); return }
            dispose = d
          }).catch(e => {
            console.error('[yunshu-united] 挂载失败:', e)
          })
          return () => {
            disposed = true
            try { dispose?.() } catch {}
          }
        })
      },
    }
  }

  // 幂等守卫（2026-11-12 二次修正）：这里的 id 已经是包名，正常时序只会注册一次。
  // 不要用 window 级粘性标志——HMR invalidate 之后它会永久挡住重注册，把
  // 「大声的重复注册」换成「无声的不注册」（dock 就是这样把启动搞挂的）。
  // 只吞 duplicate 这一种异常，其它错误照常抛出，不掩盖真问题。
  if (typeof window !== 'undefined' && window.__ModuleLoader__ && window.__ModuleLoader__.load) {
    try {
      window.__ModuleLoader__.load({ id: '@yunshu/dsh-united', factory })
    } catch (error) {
      const message = String(error && error.message)
      if (!/duplicate factory registration/.test(message)) throw error
      try { console.warn('[yunshu-united] duplicate registration ignored:', message) } catch { /* ignore */ }
    }
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = factory
})()
