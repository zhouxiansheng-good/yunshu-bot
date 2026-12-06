(() => {
  if(window.__yunshuControlUI)return;
  const listeners=new Set();
  let snapshot={preferences:null,labels:{},extensions:[],busy:false,error:''}, endpoint=null,revision=0,refreshing=false;
  function emit(change){snapshot={...snapshot,...change};for(const notify of listeners)notify();}
  async function invoke(action,payload) {
    const target=endpoint;
    if(!target || snapshot.busy)return;
    ++revision;
    emit({busy:true,error:''});
    try {
      const result=await target(action,payload);
      if(target===endpoint)emit({...result,busy:false});
    } catch(e) {if(target===endpoint)emit({busy:false,error:e.message||'无法读取功能设置。'});}
  }
  window.__yunshuControlUI={
    snapshot:()=>snapshot,subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);},
    connect(fn){endpoint=fn;void invoke('read',{});return ()=>{if(endpoint===fn){endpoint=null;emit({preferences:null,busy:false});}};},
    update:(key,value)=>invoke('write',{key,value}),read:()=>invoke('read',{}),
    petNavigation:sessionId=>endpoint?.('pet-navigation',{sessionId}),
    acknowledgePetNavigation:({sessionId,ticketId,nonce})=>endpoint?.('pet-navigation-ack',{sessionId,ticketId,nonce}),
    async refresh(){
      const target=endpoint,seen=revision;
      if(!target||snapshot.busy||refreshing)return;
      refreshing=true;
      try{const result=await target('read',{});
        if(target===endpoint&&seen===revision)emit({...result,error:''});
      }catch(e){if(target===endpoint&&seen===revision)emit({error:e.message||'无法读取功能设置。'});}
      finally{refreshing=false;}
    },
  };
})();

window.__ModuleLoader__.load({id:"@yunshu/dsh-desktop/file-receipts",factory:require=>{
  const React=require("react"),h=React.createElement;
  const muted = {color:"var(--color-text-secondary,inherit)",fontSize:"0.85em"};
  const button = {background:"transparent",color:"var(--color-text-link,inherit)",border:"0",padding:"2px 0",cursor:"pointer",textDecoration:"underline",textUnderlineOffset:"3px",font:"inherit",overflowWrap:"anywhere",textAlign:"start"};
  function source(label,s) {
    return h("div",{key:label,style:{marginTop:"4px",overflowWrap:"anywhere"}},h("strong",null,label+"　"),s.path,
      s.domainId ? " · "+s.domainId : "", " · "+s.subjectId+" · "+s.sourceId+" / "+s.revisionId,
      s.recordedAt ? " · 记录时间 "+s.recordedAt : "", s.effectiveAt ? " · 生效时间 "+s.effectiveAt : "");
  }
  const goodFile=s=>typeof s==='string'&&s.length<=220&&/\.txt$/iu.test(s)&&!/^auditions(?:\/|$)/iu.test(s)&&
    s.split('/').every(p=>p&&!p.startsWith('.')&&!/[ .]$|[\\:*?"<>|~\u0000-\u001f]/u.test(p)&&
      !/^(?:node_modules|credentials?|secrets?|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(p));
  const statuses=['selectable','awaiting_manuscript_confirmation','already_frozen','manuscript_proposal_expired','manuscript_proposal_superseded'];
  function ManuscriptSource({sessionId,turn,readSeq,fileName,showName,bridge}){
    const life=React.useRef(null),[state,setState]=React.useState(null);
    const active=c=>c&&life.current===c&&!c.ac.signal.aborted&&c.endpoint===bridge.current;
    const paint=(c,stage,note='')=>{if(active(c))setState({sessionId,turn,readSeq,fileName,row:c.row,stage,note});};
    const stamp=r=>[sessionId,turn,readSeq,r.runId].join(':');
    function bind(c,r){
      if(!r||r.fileName!==fileName||!goodFile(r.fileName)||typeof r.runId!=='string'||
        !/^r-ui-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(r.runId)||
        (c.row&&r.runId!==c.row.runId)||!statuses.includes(r.status))return null;
      const row={runId:r.runId,status:r.status};
      if(r.status==='selectable'){
        if(typeof r.selectionId!=='string'||!/^[a-f0-9]{32}$/u.test(r.selectionId))return null;
        row.selectionId=r.selectionId;
      }
      if(r.status==='awaiting_manuscript_confirmation'){
        if(typeof r.code!=='string'||!/^[a-f0-9]{12}$/u.test(r.code)||!Number.isSafeInteger(r.expiresAt))return null;
        if(r.expiresAt<=Date.now())row.status='manuscript_proposal_expired';
        else{row.code=r.code;row.expiresAt=r.expiresAt;}
      }
      return row;
    }
    async function request(c,write=false){
      if(!active(c)||c.busy)return;
      if(write){
        if(c.row?.status!=='selectable'||c.issued||bridge.sent.has(stamp(c.row)))return;
        // Record before yielding so double-clicks and remounts cannot automatically submit twice.
        c.issued=true;bridge.sent.set(stamp(c.row),Date.now()+30*60*1000);
      }
      c.busy=true;if(c.row)paint(c,write?'sending':'checking');
      // This is a UI deadline, not a claim that a server did not commit. Stop waiting even
      // if the transport ignores abort; never clear the write marker on timeout.
      const attempt=new AbortController();c.attempt=attempt;
      let rejectWait,deadline;
      const stopped=new Promise((_,reject)=>{rejectWait=reject;});
      const stop=()=>{clearTimeout(deadline);rejectWait(new Error('MANUSCRIPT_UI_WAIT_ENDED'));attempt.abort();};
      c.ac.signal.addEventListener('abort',stop,{once:true});
      deadline=setTimeout(stop,6000);
      try{
        const payload=write?{turn,readSeq,runId:c.row.runId,selectionId:c.row.selectionId}:{turn,readSeq};
        const reply=await Promise.race([stopped,c.endpoint(sessionId,write?'select-manuscript-source':'inspect-manuscript-source',payload,attempt.signal)]);
        if(!active(c)||attempt.signal.aborted||c.attempt!==attempt)return;
        const row=reply?.ok===true?bind(c,reply.value):null;
        if(!row){if(c.row)paint(c,'unknown');return;}
        if(write&&row.status==='selectable'){paint(c,'unknown');return;}
        c.row=row;c.issued=c.issued||bridge.sent.has(stamp(row));
        clearTimeout(c.expiry);
        if(row.code){
          c.expiry=setTimeout(()=>{if(active(c)&&c.row===row){
            c.row={runId:row.runId,status:'manuscript_proposal_expired'};paint(c,'known');
          }},Math.min(2147483647,Math.max(1,row.expiresAt-Date.now())));c.expiry?.unref?.();
        }
        paint(c,c.issued&&row.status==='selectable'?'unknown':'known');
      }catch{if(active(c)&&c.attempt===attempt&&c.row)paint(c,'unknown');}
      finally{
        clearTimeout(deadline);c.ac.signal.removeEventListener('abort',stop);
        if(c.attempt===attempt){c.attempt=null;c.busy=false;}
      }
    }
    React.useEffect(()=>{
      const clear=()=>{const prev=life.current;life.current=null;if(prev){clearTimeout(prev.expiry);prev.ac.abort();}};
      const connect=()=>{clear();setState(null);if(!bridge.current)return;
        const now=Date.now();for(const [key,until] of bridge.sent)if(until<=now)bridge.sent.delete(key);
        const c={endpoint:bridge.current,ac:new AbortController(),busy:false,issued:false,row:null,expiry:null};
        life.current=c;void request(c);};
      bridge.watch.add(connect);connect();return ()=>{bridge.watch.delete(connect);clear();};
    },[bridge,sessionId,turn,readSeq,fileName]);
    const c=life.current;
    if(!active(c)||!state?.row||state.sessionId!==sessionId||state.turn!==turn||state.readSeq!==readSeq||state.fileName!==fileName)return null;
    const {row,stage}=state,act=(label,fn)=>h('button',{type:'button',style:button,onClick:fn},label);
    const file=showName?h('span',{style:{overflowWrap:'anywhere'}},fileName):null;
    let content;
    if(stage==='unknown')content=[h('span',{role:'status'},'结果尚未确认。'),act('重新核对',()=>request(c))];
    else if(stage==='checking'||stage==='sending')content=[h('span',{role:'status'},stage==='checking'?'正在核对…':'正在准备短码…')];
    else if(row.status==='selectable')content=[act('选作旁白稿',()=>request(c,true))];
    else if(row.status==='awaiting_manuscript_confirmation'){
      const text='云舒定稿 '+row.code,copy=async()=>{
        if(!active(c)||c.row!==row||Date.now()>=row.expiresAt)return;
        try{await navigator.clipboard.writeText(text);if(active(c)&&c.row===row)paint(c,'known','已复制');}
        catch{if(active(c)&&c.row===row)paint(c,'known','可选中短句后复制');}
      };
      content=[h('span',null,'回原聊确认：'),h('code',{style:{userSelect:'all'}},text),act('复制短句',copy),
        state.note?h('span',{role:'status'},state.note):null];
    }else content=[h('span',{role:'status'},row.status==='already_frozen'?'定稿已登记':row.status==='manuscript_proposal_expired'?'提案已过期':'提案已被替换')];
    return h('div',{'data-yunshu-manuscript-source':'1',style:{display:'flex',flexWrap:'wrap',alignItems:'baseline',gap:'6px',fontSize:'0.85em'}},file,...content);
  }
  function Receipt({sessionId,turn,useProjection,openFile},bridge) {
    const entry = useProjection("yunshuFileReceipts")?.turns?.[String(turn.turn)];
    if (!entry?.end || !entry.files.length) return null;
    const candidate=f=>!!sessionId&&Number.isSafeInteger(turn.turn)&&turn.turn>=0&&['ended','replied'].includes(entry.end)&&
      f.verification==='matched'&&goodFile(f.relative)&&Number.isSafeInteger(f.readSeq)&&f.readSeq>=0;
    const leaf=f=>candidate(f)?h(ManuscriptSource,{key:sessionId+':'+turn.turn+':'+f.readSeq,sessionId,turn:turn.turn,readSeq:f.readSeq,fileName:f.relative,showName:!!f.linked,bridge}):null;
    const contents = entry.files.filter(f=>!f.linked || f.basis || candidate(f));
    if (!contents.length) return null;
    return h("div",{style:{display:"grid",gap:"6px",margin:"6px 0 4px"}},
      contents.map(f=>f.linked&&!f.basis?leaf(f):h("div",{key:f.key,"data-yunshu-file-receipt":f.relative,style:{borderInlineStart:"2px solid var(--color-border,rgba(128,128,128,.45))",paddingInlineStart:"10px"}},
        !f.linked && h("div",null,h("span",{style:muted},(entry.end==="interrupted"?"回复中断，":"")+
          (f.verification==="read-after-edit"?"编辑后曾读回文件　":f.verification==="read-after-write"?"写入后读到相同内容，版本未核对　":"文件已写入并读回　")),
          h("button",{type:"button",style:button,"data-yunshu-open-file":f.relative,onClick:()=>openFile(f.relative),"aria-label":"打开文件 "+f.relative},f.relative)),
        leaf(f),
        f.basis && h("details",{"data-yunshu-basis":f.relative,style:muted},
          h("summary",{style:{cursor:"pointer"}},f.linked ? f.relative+" 的文件依据" : "查看文件依据"),
          source("本次引用",f.basis),f.previous && source("上次引用",f.previous))
      )));
  }
  return {inject:["slots"],apply(ctx){
    const bridge={current:null,watch:new Set(),sent:new Map()};
    const replace=endpoint=>{bridge.current=endpoint;for(const update of [...bridge.watch])update();};
    ctx.slots.inject("conversation.chat.turnTail",()=>ctx.slots.register({
      name:"conversation.chat.turnTail",id:"@yunshu/dsh-desktop/file-receipts"
    },props=>Receipt(props,bridge)));
    // United owns its Remote definition and registration. Only subscribe to a live provider:
    // unavailable or unloading United never removes the native file receipt / open-file action.
    ctx.inject?.(['remote.yunshuUnited'],inner=>{
      const api=inner.remote?.yunshuUnited;if(typeof api?.request!=='function')return;
      const fn=(sessionId,action,payload,signal)=>api.request(sessionId,action,payload,signal);
      replace(fn);inner.effect?.(()=>()=>{if(bridge.current===fn)replace(null);});
    });
  }};
}});

(function(){
const HEALTH_CHECKS = {
  memory: { label: '记忆', nextAction: '打开记忆，验证跨会话召回与更正' },
  persona: { label: '人格', nextAction: '打开人格，验证档案保存与情绪线索' },
  media: { label: '媒体', nextAction: '打开媒体，检查附件保存与读取' },
  task: { label: '任务台', nextAction: '核对原派单与回执再继续' },
  voice: { label: '语音', nextAction: '打开语音，试听并检查麦克风设备' },
  deep: { label: '深度模式', nextAction: '核对切换前后的实际能力', visibleInDock: false },
};
const HEALTH_TTL_MS = 300_000;
const CHECK_IDS = Object.keys(HEALTH_CHECKS);
const NEXT_ACTION = Object.fromEntries(Object.entries(HEALTH_CHECKS).map(([id, entry]) => [id, entry.nextAction]));
const STATES = new Set(['ok', 'warn', 'late', 'unknown', 'idle']);
function countHealth(checks) {
  const counts = Object.fromEntries([...STATES].map(state => [state, 0]));
  for (const row of checks) counts[STATES.has(row.state) ? row.state : 'unknown']++;
  return counts;
}
function healthRows(snapshot, expectedProfileId, now = Date.now()) {
  let invalid = null;
  if (!snapshot) invalid = '尚无健康快照';
  else if (snapshot.schemaVersion !== 1 || !Array.isArray(snapshot.checks) ||
    typeof snapshot.profileId !== 'string' || !snapshot.profileId) invalid = '健康快照格式无效';
  else if (!expectedProfileId || snapshot.profileId !== expectedProfileId) invalid = '健康快照与当前 profile 不符';
  const checks = invalid ? [] : snapshot.checks;
  return CHECK_IDS.map(id => {
    const matches = checks.filter(row => row?.id === id);
    const row = matches[0];
    let reason = invalid || (matches.length !== 1 ? '本项尚无唯一健康结果' : null);
    let state = 'unknown';
    if (!reason) {
      const at = Date.parse(row.checkedAt), ttl = Number(row.staleAfterMs);
      if (!STATES.has(row.state) || typeof row.reason !== 'string' || !Number.isFinite(at) ||
          !Number.isFinite(ttl) || ttl <= 0 || at > now + 5000) reason = '健康结果格式或时间无效';
      else if (now - at > ttl) { state = 'late'; reason = '健康结果已过期；' + row.reason; }
      else { state = row.state; reason = row.reason; }
    }
    const disabled = state === 'idle' && row?.facets?.availability === 'disabled';
    return { id, label: HEALTH_CHECKS[id].label, visibleInDock: HEALTH_CHECKS[id].visibleInDock !== false,
      state, reason, checkedAt: row?.checkedAt ?? null,
      staleAfterMs: row?.staleAfterMs ?? null, facets: invalid ? {} : row?.facets ?? {},
      evidence: invalid ? '' : row?.evidence ?? '',
      nextAction: disabled ? '需要保存附件时，可在当前配置启用媒体功能' : NEXT_ACTION[id] };
  });
}


function createHealthClient({ now = Date.now, every = setInterval, stopEvery = clearInterval,
  later = setTimeout, stopLater = clearTimeout, notify = () => {},
  visibilityTarget = typeof document === 'undefined' ? null : document,
  focusTarget = typeof window === 'undefined' ? null : window } = {}) {
  const listeners = new Set();
  let latest = null, profileId = null, sessionId = null, transport = null, token = 0;
  let controller = null, timer = null, deadline = null, disposed = false, error = null;
  // Small in-memory diagnostics distinguish a suspended renderer timer from a
  // stalled transport. No messages, credentials or archive contents are logged.
  const diag = { trigger: null, attempts: 0, successes: 0, ticks: 0, skipped: 0,
    lastTickAt: null, lastAttemptAt: null, lastSuccessAt: null };
  const isoNow = () => new Date(now()).toISOString();
  const rows = () => healthRows(latest, profileId, now()).map(row => error ? { ...row, state: 'unknown', reason: error } : row);
  const publish = () => { for (const fn of [...listeners]) { try { fn(rows()); } catch {} } notify(); };
  const cancel = () => { token++; controller?.abort(); controller = null; if (deadline !== null) stopLater(deadline); deadline = null; };
  async function refresh({ force = true, trigger = 'manual' } = {}) {
    if (disposed || controller || !transport || !sessionId) { diag.skipped++; publish(); return; }
    const epoch = token, call = transport, session = sessionId;
    const abort = new AbortController(); controller = abort;
    diag.trigger = trigger; diag.attempts++; diag.lastAttemptAt = isoNow();
    deadline = later(() => { abort.abort(new Error('健康状态读取超时')); }, 5000);
    try {
      const value = await Promise.race([
        call(session, 'health-read', { force: force === true }, abort.signal),
        new Promise((_, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true })),
      ]);
      if (disposed || epoch !== token) return;
      if (!profileId && value?.schemaVersion === 1 && typeof value.profileId === 'string' && value.profileId) profileId = value.profileId;
      latest = value; error = null; diag.successes++; diag.lastSuccessAt = isoNow();
    } catch (failure) {
      if (disposed || epoch !== token) return;
      latest = null; error = '健康状态读取失败：' + (failure?.message || String(failure));
    } finally {
      if (epoch === token) { controller = null; if (deadline !== null) stopLater(deadline); deadline = null; publish(); }
    }
  }
  const onForeground = () => {
    if (disposed || visibilityTarget?.visibilityState === 'hidden') return;
    // Browser intervals can be throttled while hidden. Catch up on visibility
    // and focus without claiming that hidden-window 30-second timing is fixed.
    void refresh({ force: true, trigger: 'foreground' });
  };
  visibilityTarget?.addEventListener?.('visibilitychange', onForeground);
  focusTarget?.addEventListener?.('focus', onForeground);
  return {
    get: id => rows().find(row => row.id === id),
    snapshot: rows,
    diagnostics: () => ({ ...diag, timerActive: timer !== null, connected: !!transport,
      sessionBound: !!sessionId, inFlight: !!controller, disposed }),
    describe(id) { const row = rows().find(row => row.id === id); return row ? row.reason + '；下一步：' + row.nextAction : '健康项目未注册'; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    connect(call) {
      cancel(); latest = null; profileId = null; error = null; transport = call;
      void refresh({ force: true, trigger: 'connect' });
      if (timer === null) timer = every(() => {
        diag.ticks++; diag.lastTickAt = isoNow();
        // Avoid a 30s client timer aliasing a 30s host cache after transport delay.
        void refresh({ force: true, trigger: 'periodic' });
      }, 30000);
      return () => {
        if (transport !== call) return;
        cancel(); transport = null; latest = null; profileId = null; error = '健康服务已断开';
        if (timer !== null) stopEvery(timer); timer = null; publish();
      };
    },
    bindSession(id) {
      if (sessionId !== id) { cancel(); sessionId = id || null; latest = null; error = null;
        void refresh({ force: true, trigger: 'session-change' }); publish(); }
      return () => { if (sessionId === id) { cancel(); sessionId = null; latest = null; publish(); } };
    },
    refresh,
    dispose() { disposed = true; cancel(); if (timer !== null) stopEvery(timer); timer = null;
      visibilityTarget?.removeEventListener?.('visibilitychange', onForeground);
      focusTarget?.removeEventListener?.('focus', onForeground);
      listeners.clear(); transport = null; latest = null; },
  };
}

window.__yunshuHealth?.dispose?.();
window.__yunshuHealth = createHealthClient();
window.dispatchEvent(new Event("yunshu-health-ready"));
})();
// 云舒抽屉 · client 半边
//
// 输入框左侧只留「云舒」一个入口。点开是一个向上生长的抽屉，按
// 01 状态 / 02 面板 / 03 模式 / 04 更多 分组，一级只看摘要，点进去看二级。
//
// 其他插件不再各挂一个按钮，改为向 window.__yunshuDock 注册条目：
//
//   window.__yunshuDock?.register({
//     group: 'panel',            // status | panel | mode | more
//     id: 'united-board',
//     label: '打开任务台',
//     status: () => 'unknown',   // ok | warn | late | unknown | idle
//     describe: () => '0 待修',
//     run: () => openBoard(),
//   })
//
// 注册表必须在浏览器里：条目里的 status/describe/run 是函数，过不了进程边界。

// 注册 id 必须是**包名**（2026-11-12 二次修正）
//
// client-modules 给 browser module 建的键是包名：
//   package name → graphRow(packageName) → factories.set(id, ...)
// 它按行 id（= '@yunshu/dsh-dock'）去 factories 里找工厂，找不到就报
//   could not load "@yunshu/dsh-dock": ... loaded without registering ...
// 而这条错误被 cordis 的 Entry._init 的 catch 吞掉（只写 logger），
// entry.fiber 保持 undefined → web boot 收尾报
//   web boot: 1 entry did not activate
//   @yunshu/dsh-dock: import failed (see console for the import error)
//
// 之前用短名 'yunshu-dock' 注册，于是永远查不到；arrive() 还会回退到单资源 URL
// 把同一个 bundle 再执行一次。第一次没有守卫时第二次 register() 抛
//   duplicate factory registration for "yunshu-dock"
// （20:47 三次崩溃）；加了 window 级粘性守卫后又变成"静默不注册"（21:20 崩溃）。
//
// 正确做法：id 用包名；重复注册（HMR 重载 / 回退二跑）只吞 duplicate，别用
// 粘性标志挡住重注册，否则 invalidate 之后永远装不回来。
;(() => {
// All desktop feature factories share this closure, but the handles belong to a single mount.
// No panel needs to know which other panels exist, or inspect the dock's registry.
const attachQueued = Symbol.for('@yunshu/dsh-dock/attach-queued')
function ownDockEntries(scope, entries) {
  let closed = false
  const cleanups = []
  function close() {
    if (closed) return
    closed = true
    const errors = []
    for (const cleanup of cleanups.splice(0).reverse()) {
      try { cleanup() } catch (e) { errors.push(e) }
    }
    if (errors.length) throw new AggregateError(errors, 'Unable to release dock entries')
  }
  // Subscribe before publishing: register() synchronously notifies listeners that can unmount this owner.
  scope.effect(() => close)
  try {
    for (const entry of entries) {
      if (closed) break
      let queue = null, release = null, attached = false
      const attach = register => {
        if (closed || attached) return
        attached = true
        queue = null
        const off = register(entry)
        if (closed) off()
        else release = off
      }
      cleanups.push(() => {
        if (queue) {
          const i = queue.indexOf(entry)
          if (i !== -1) queue.splice(i, 1)
          queue = null
        }
        const off = release; release = null
        off?.() // The registered disposer, not a deletion by key: a newer owner may now be mounted.
      })
      const dock = window.__yunshuDock
      if (dock?.register) attach(item => dock.register(item))
      else {
        Object.defineProperty(entry, attachQueued, { value: attach })
        queue = window.__yunshuDockQueue = window.__yunshuDockQueue || []
        queue.push(entry)
      }
    }
  } catch (error) { close(); throw error }
}

// Shared SDK descriptor factory; each domain still registers its own typed remote.
/** Lazy assembly of generated Remote definitions using caller-supplied Zod; no runtime imports. */
/**
 * Retain one generated definition per endpoint without constructing parsers or projections.
 * The class instance builds its shared descriptor/method index on first access;
 * input schemas and JSON Schema projections are cached only when requested.
 * @param spec - compiler-produced method facts and Zod factories.
 * @param zod - the generated artifact's Zod runtime for named-input parsers.
 * @returns a lazy, mountable info instance with no registration or transport effects.
 */
function createTypertRemoteInfo(spec, zod) {
    return new RemoteInfo(spec, zod);
}
class RemoteInfo {
    spec;
    zod;
    index;
    constructor(spec, zod) {
        this.spec = spec;
        this.zod = zod;
    }
    get package() { return this.spec.package; }
    get descriptors() { return this.resolve().descriptors; }
    get methods() { return this.resolve().methods; }
    resolve() {
        if (this.index !== undefined)
            return this.index;
        const zod = this.zod;
        const descriptors = [];
        const methods = Object.create(null);
        for (const [endpoint, definition] of Object.entries(this.spec.methods)) {
            const separator = endpoint.indexOf('/');
            const namespace = endpoint.slice(0, separator);
            const method = endpoint.slice(separator + 1);
            const parameters = definition.parameters.map(parameter => ({ ...parameter, wire: parameter.wire ?? parameter.name }));
            const descriptor = {
                ...definition,
                id: `${this.spec.package}#${endpoint}`,
                namespace,
                method,
                parameters,
                result: definition.result.description === undefined ? definition.result : new ResultValue(definition.result),
            };
            if (definition.invocation.kind === 'direct') {
                const inputs = [];
                const direct = Object.assign(descriptor, {
                    input(options) {
                        const strict = options?.strict === true;
                        return inputs[strict ? 1 : 0] ??= new NamedInput(parameters, strict, zod);
                    },
                    invoke(remote, input, signal) {
                        const named = input;
                        const values = parameters.map(parameter => named[parameter.wire]);
                        if (definition.cancellation !== undefined)
                            values.push(signal);
                        // Namespace access retains the Gateway's mount checks and scoped receiver policy.
                        const receiver = Reflect.get(remote, namespace);
                        const call = Reflect.get(receiver, method);
                        return call.apply(receiver, values);
                    },
                });
                // The generated namespace return type is selected by this same descriptor's mode.
                methods[endpoint] = direct;
            }
            descriptors.push(descriptor);
        }
        return this.index = { descriptors, methods };
    }
}
/**
 * Narrow a Registry descriptor to its generated direct-method capabilities.
 * @param descriptor - a live descriptor, including possible source fallback or Context-only receivers.
 * @returns whether generated named input and direct invocation are available.
 */
function isTypertRemoteMethod(descriptor) {
    return descriptor.invocation.kind === 'direct' && descriptor.result.mode === 'strict'
        && 'input' in descriptor && typeof descriptor.input === 'function'
        && 'invoke' in descriptor && typeof descriptor.invoke === 'function';
}
function optional(parameter) {
    return parameter.source === 'json' && parameter.acceptsUndefined === true;
}
class NamedInput {
    parameters;
    strict;
    zod;
    schema;
    projection;
    constructor(parameters, strict, zod) {
        this.parameters = parameters;
        this.strict = strict;
        this.zod = zod;
    }
    codec(parameter) {
        return this.strict ? parameter.strictCodec : parameter.codec;
    }
    create = () => this.schema ??= this.zod.strictObject(Object.fromEntries(this.parameters.map((parameter) => {
        const value = this.codec(parameter).create();
        return [parameter.wire, optional(parameter) ? value.optional() : value.nonoptional()];
    })));
    get jsonSchema() { return this.project().jsonSchema; }
    get jsonSchemaError() { return this.project().jsonSchemaError; }
    project() {
        if (this.projection !== undefined)
            return this.projection;
        const unavailable = this.parameters.find(parameter => this.codec(parameter).jsonSchema === undefined);
        if (unavailable !== undefined) {
            return this.projection = { jsonSchemaError: this.codec(unavailable).jsonSchemaError ?? `No JSON Schema for parameter ${unavailable.wire}` };
        }
        return this.projection = {
            jsonSchema: {
                type: 'object',
                properties: Object.fromEntries(this.parameters.map(parameter => [parameter.wire, {
                        ...this.codec(parameter).jsonSchema,
                        ...(parameter.description === undefined ? {} : { description: parameter.description }),
                    }])),
                required: this.parameters.filter(parameter => !optional(parameter)).map(parameter => parameter.wire),
                additionalProperties: false,
            },
        };
    }
}
class ResultValue {
    spec;
    projection;
    constructor(spec) {
        this.spec = spec;
    }
    get mode() { return this.spec.mode; }
    get typeSymbol() { return this.spec.typeSymbol; }
    get create() { return this.spec.create; }
    get decode() { return this.spec.decode; }
    get encode() { return this.spec.encode; }
    get description() { return this.spec.description; }
    get jsonSchemaError() { return this.spec.jsonSchemaError; }
    get jsonSchema() {
        if (this.projection === undefined) {
            const schema = this.spec.jsonSchema;
            this.projection = { value: schema === undefined ? undefined : { ...schema, description: this.spec.description } };
        }
        return this.projection.value;
    }
}

function controlSpec(z, createInfo) {
  const codec = (name, schema, jsonSchema) => ({mode:'strict',typeSymbol:'@yunshu/dsh-desktop/control#'+name,create:()=>schema,jsonSchema});
  const string = codec('action',z.string(),{type:'string'}), json = codec('json',z.json(),{});
  return createInfo({package:'@yunshu/dsh-desktop/control',methods:{'yunshuControl/request':{
    service:'yunshuControl',description:'工作台本机功能开关',invocation:{kind:'direct'},
    parameters:[{name:'action',source:'json',codec:string,strictCodec:string},{name:'payload',source:'json',codec:json,strictCodec:json}],
    cancellation:{parameter:'signal'},result:json,sourceLocation:{file:'components/system/wire.mjs',line:1,column:1},
  }}},z);
}

async function mountControls(ctx,z){
  const remote=await ctx.remote.$mount(controlSpec(z,createTypertRemoteInfo));
  const link=ctx.inject(['remote.yunshuControl'],inner=>{
    const request=async(action,payload,signal)=>{
      const r=await inner.remote.yunshuControl.request(action,payload,signal);
      if(!r.ok)throw Error(r.error.message);return r.value;
    };
    const off=window.__yunshuControlUI.connect(request);
    const offHealth=window.__yunshuHealth?.connect((_session,action,payload,signal)=>request(action,payload,signal));
    inner.effect(()=>()=>{offHealth?.();off();});
  });
  ctx.effect(()=>async()=>{await link.dispose();await remote();});
}

if (typeof window !== 'undefined' && window.__ModuleLoader__) {
  try {
  window.__ModuleLoader__.load({
    id: '@yunshu/dsh-dock',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
// One owned root, no observer or global page mutation. React owns disposal.
function mountQuiet(root, css) {
  if (!root) return () => {};
  const previous = root.getAttribute('data-yunshu-theme');
  const style = root.ownerDocument.createElement('style');
  style.dataset.yunshuQuietSource = '1';
  style.textContent = css;
  root.prepend(style);
  root.setAttribute('data-yunshu-theme', 'quiet');
  const document = root.ownerDocument;
  const visibility = () => root.setAttribute('data-quiet-hidden', String(document.hidden));
  document.addEventListener('visibilitychange', visibility);
  visibility();
  return () => {
    document.removeEventListener('visibilitychange', visibility);
    style.remove();
    root.removeAttribute('data-quiet-hidden');
    if (previous === null) root.removeAttribute('data-yunshu-theme');
    else root.setAttribute('data-yunshu-theme', previous);
  };
}

    const QUIET_CSS = "/* Layout follows the active DeepSeek composer. */\n.ysd-wrap[data-yunshu-theme=\"quiet\"] > .ysd-btn {\n  height:32px; gap:6px; padding:0 11px; border-radius:999px; font:inherit; font-size:13px;\n  background:transparent; color:var(--dsw-alias-label-secondary,currentColor);\n  border:1px solid var(--dsw-alias-border-l2, transparent);\n}\n.ysd-wrap[data-yunshu-theme=\"quiet\"] > .ysd-btn[aria-expanded=\"true\"],\n.ysd-wrap[data-yunshu-theme=\"quiet\"] > .ysd-btn:hover { background:var(--dsw-alias-bg-layer-2,Canvas); color:var(--dsw-alias-label-primary,CanvasText); }\n.ysd-portal[data-yunshu-theme=\"integrated\"] {\n  --surface:var(--dsw-alias-bg-layer-1, Canvas); --raised:var(--dsw-alias-bg-layer-2, Canvas);\n  --ink:var(--dsw-alias-label-primary, CanvasText); --muted:var(--dsw-alias-label-secondary, GrayText);\n  --line:var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 16%,transparent));\n  --focus:var(--dsw-alias-brand-primary,#6a95d7);\n  position:fixed; inset:0; display:block; z-index:100; pointer-events:none;\n  color:var(--ink); font-family:var(--dsh-font-family-text-default,inherit); font-size:14px; line-height:1.5;\n}\n.ysd-portal[data-yunshu-theme=\"integrated\"] .ysd-panel {\n  position:fixed; left:var(--dock-left); top:var(--dock-top); bottom:auto; right:auto;\n  width:var(--dock-width); height:var(--dock-height); max-height:none; display:flex; flex-direction:column;\n  border:1px solid var(--line); border-radius:var(--dsw-radius-lg,16px); color:var(--ink);\n  background:var(--surface); box-shadow:0 8px 28px rgba(0,0,0,.16); pointer-events:auto; animation:none;\n  container-type:inline-size; min-width:0; isolation:isolate;\n}\n.ysd-portal[data-yunshu-theme=\"integrated\"] .ysd-panel::before { display:none; }\n.ysd-portal[data-yunshu-theme=\"integrated\"] .ysd-panel[data-closing=\"1\"] { opacity:0; transition:opacity .12s ease; pointer-events:none; }\n.ysd-portal[data-yunshu-theme=\"integrated\"] .ysd-backdrop { display:none; }\n.ysd-panel > .ysd-head {\n  height:44px; min-height:36px; padding:0 12px 0 15px; display:flex; align-items:center; gap:8px;\n  flex:0 0 auto; z-index:3; background:var(--surface);\n}\n.ysd-panel .ysd-title { margin:0; font:inherit; font-weight:600; font-size:14px; letter-spacing:0; color:var(--ink); }\n.ysd-panel .dock-mark, .ysd-panel .ysq-icon { display:inline-flex; align-items:center; justify-content:center; }\n.ysd-panel .dock-mark { width:20px; color:var(--muted); }\n.ysd-panel :is(.dock-mark,.ysq-icon,.dock-menu,.dock-modules,.dock-check) svg { width:17px; height:17px; flex-shrink:0; }\n.ysd-panel .dock-tools { margin-left:auto; display:flex; align-items:center; gap:3px; }\n.ysd-panel .ysq-icon {\n  appearance:none; width:32px; height:32px; padding:0; border:0; border-radius:8px; cursor:pointer;\n  color:var(--muted); background:transparent; font:inherit;\n}\n.ysd-panel .ysq-icon[aria-pressed=\"true\"], .ysd-panel .ysq-icon:hover, .ysd-panel .ysq-icon[aria-expanded=\"true\"] { background:var(--raised); color:var(--ink); }\n.ysd-panel .sr-music span { font-size:19px; line-height:1; }\n.ysd-panel .dock-back { margin-left:-7px; }\n.ysd-panel .dock-more { position:relative; }\n.ysd-panel .dock-menu {\n  position:absolute; right:0; top:calc(100% + 5px); z-index:4; min-width:144px; padding:4px; display:grid;\n  background:var(--raised); border:1px solid var(--line); border-radius:11px; box-shadow:0 6px 18px #0003;\n}\n.ysd-panel .dock-menu button, .ysd-panel .dock-modules button, .ysd-panel .dock-list button {\n  background:transparent; cursor:pointer; color:var(--muted); border:0; border-radius:8px;\n  font:inherit; font-size:13px; display:flex; align-items:center; gap:7px; min-width:0;\n}\n.ysd-panel .dock-menu button { padding:8px 10px; color:var(--ink); }\n.ysd-panel .dock-menu button:hover, .ysd-panel .dock-menu button:focus-visible { background:var(--surface); }\n.ysd-panel .sr-veil { position:absolute; inset:0; background:linear-gradient(90deg,rgba(15,21,32,.27),transparent); }\n.ysd-panel[data-scene=\"home\"] .sr-veil { display:none; }\n.ysd-panel .dock-modules {\n  box-sizing:border-box; flex:0 0 auto; max-height:none; display:flex; align-items:center; justify-content:flex-start;\n  padding:6px 10px; gap:4px; min-height:47px; overflow:auto; scrollbar-width:thin; background:var(--surface);\n}\n.ysd-panel .dock-modules .ysd-item { width:auto; min-height:34px; justify-content:center; padding:5px clamp(8px,2.1cqw,16px); white-space:nowrap; }\n.ysd-panel .dock-modules button:hover, .ysd-panel .dock-list button:hover { background:var(--raised); color:var(--ink); }\n.ysd-panel .dock-modules :is(small,svg) { color:var(--muted); }\n.ysd-panel .ysd-pbody { flex:1 1 auto; min-height:0; max-height:none; padding:16px 20px 20px; overflow:auto; overscroll-behavior:contain; scrollbar-width:thin; color:var(--ink); }\n.ysd-panel .ysd-pbody :is(h2,h3) { color:var(--ink); line-height:1.45; font-weight:600; letter-spacing:0; }\n.ysd-panel .ysd-pbody h2 { font-size:19px; margin:5px 0 11px; }\n.ysd-panel .ysd-pbody h3 { font-size:14px; margin:0 0 7px; }\n.ysd-panel .ysd-pbody p { overflow-wrap:anywhere; line-height:1.55; }\n.ysd-panel .ysd-pbody :is(button,input,textarea,select) {\n  font:inherit; font-size:13px; color:var(--ink); background:var(--raised); border:1px solid var(--line); border-radius:8px; box-sizing:border-box;\n}\n.ysd-panel .ysd-pbody :is(input:not([type=\"checkbox\"]):not([type=\"range\"]),textarea,select) { max-width:100%; padding:6px 8px; }\n.ysd-panel .ysd-pbody textarea { display:block; width:100%; min-height:64px; resize:vertical; }\n.ysd-panel .ysd-pbody button { padding:5px 10px; min-height:30px; cursor:pointer; }\n.ysd-panel .ysd-pbody button:hover:not(:disabled) { border-color:var(--muted); }\n.ysd-panel .ysd-pbody button:disabled { opacity:.48; cursor:default; }\n.ysd-panel .ysd-pbody :is(button.sr-primary,button.ysq-primary-action) { color:var(--surface); background:var(--ink); border-color:var(--ink); }\n.ysd-panel .ysd-pbody :is(.ys-plugin,.ys-embedded-panel,.sr-board) { color:var(--ink); font:inherit; font-size:13px; min-width:0; }\n.ysd-panel .ysd-pbody :is(.ysq-memory-section,.sr-section,.ysq-memory-details,.ysq-memory-record) { border-top:1px solid var(--line); margin:12px 0 0; padding:12px 0 0; }\n.ysd-panel .ysd-pbody :is(.ysq-memory-actions,.ysq-memory-search,.sr-actions) { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }\n.ysd-panel .ysq-memory-search input { flex:1; min-width:90px; }\n.ysd-panel .ysq-memory-stats { display:flex; flex-wrap:wrap; gap:14px; margin:6px 0 12px; }\n.ysd-panel .ysq-memory-stats > div { display:flex; gap:4px; align-items:baseline; color:var(--muted); }\n.ysd-panel .ysq-memory-stats strong { color:var(--ink); }\n.ysd-panel :is(.sr-meta,.sr-section-head,.sr-step-top,.sr-history li>div,.dock-diagnostic-tools) { display:flex; gap:10px; align-items:center; justify-content:space-between; }\n.ysd-panel :is(.sr-meta,.sr-section-head span,.sr-history time,.sr-muted,.ysq-memory-status,.ysq-memory-record-meta,.dock-diagnostic-tools,.sr-step-top span) { font-size:12px; color:var(--muted); }\n.ysd-panel :is(.sr-steps,.sr-history) { list-style:none; padding:0; margin:6px 0 0; }\n.ysd-panel :is(.sr-steps li,.sr-history li) { border-top:1px solid var(--line); padding:8px 0; overflow-wrap:anywhere; }\n.ysd-panel .sr-step-top { justify-content:flex-start; }\n.ysd-panel .sr-step-top button { margin-left:auto; }\n.ysd-panel .sr-board :is(p,blockquote) { margin:6px 0; white-space:pre-wrap; }\n.ysd-panel .sr-board blockquote { padding-left:10px; border-left:2px solid var(--line); }\n.ysd-panel .sr-picker, .ysd-panel .sr-editor label { display:grid; gap:4px; margin:8px 0; }\n.ysd-panel .sr-editor { margin:10px 0; }\n.ysd-panel .ysd-pbody :is(summary,label) { color:var(--ink); }\n.ysd-panel summary { cursor:pointer; }\n.ysd-panel .dock-check { border-bottom:1px solid var(--line); }\n.ysd-panel .dock-check > summary { list-style:none; display:flex; align-items:center; gap:8px; min-height:43px; padding:0 2px; }\n.ysd-panel .dock-check > summary::-webkit-details-marker { display:none; }\n.ysd-panel .dock-check-state { margin-left:auto; color:var(--muted); font-size:12px; }\n.ysd-panel .dock-check > summary svg { width:13px; height:13px; color:var(--muted); }\n.ysd-panel .dock-check[open] > summary svg { transform:rotate(90deg); }\n.ysd-panel .dock-check-detail { color:var(--muted); padding:0 16px 10px 2px; font-size:13px; }\n.ysd-panel .dock-check-detail p { margin:0 0 6px; }\n.ysd-panel .dock-check-detail :is(code,time) { display:block; overflow-wrap:anywhere; margin-top:4px; font-size:11px; }\n.ysd-panel .dock-check[data-state=\"warn\"] .dock-check-state, .ysd-panel .dock-warning { color:var(--dsw-alias-state-warn-primary,var(--ink)); }\n.ysd-panel :focus-visible, .ysd-wrap > .ysd-btn:focus-visible { outline:2px solid var(--focus,Highlight); outline-offset:-2px; }\n@container (max-width:430px) {\n  .ysd-panel .dock-modules { padding:5px; gap:1px; }\n  .ysd-panel .dock-modules .ysd-item { flex:1; padding:4px 2px; gap:3px; font-size:12px; }\n  .ysd-panel .dock-modules .ysd-item svg { width:14px; height:14px; }\n  .ysd-panel .ysd-pbody { padding:10px 12px 14px; }\n}\n@media (prefers-reduced-motion: reduce) {\n  .ysd-portal[data-yunshu-theme=\"integrated\"] .ysd-panel[data-closing=\"1\"] { transition:none; }\n}\n\n.ysd-portal[data-yunshu-theme=\"integrated\"]{--lake-poster:url(\"/api/yunshu/avalon-r39/poster.webp\")}\n\n.ys-master-switch.ys-just-enabled .ys-switch-track{animation:ys-awakening .85s ease-out both}\n@keyframes ys-activation-film{0%{opacity:0}12%,85%{opacity:1}100%{opacity:0}}\n@keyframes ys-awakening{0%{box-shadow:0 0 0 0 #d8bd7988}65%{box-shadow:0 0 0 6px #d8bd7925}100%{box-shadow:0 0 0 10px transparent}}\n@media(prefers-reduced-motion:reduce){.ys-master-switch.ys-just-enabled .ys-switch-track{animation:none}}\n"
    const WORKBENCH_CSS = `
/* The dock owns its palette and geometry; modules retain their own controls. */
.ysd-portal[data-yunshu-theme="integrated"]{
  --desk-ink:light-dark(#23362c,#f5f2ed);
  --desk-muted:light-dark(#536357,#c8c3bd);
  --desk-edge:light-dark(#d4dbcd,#494643);
  --desk-paper:light-dark(#f7f8f1,#292828);
  --desk-card:light-dark(#fffdf6,#31302f);
  --desk-hover:light-dark(#edf1e8,#353332);
  --desk-tint:light-dark(#e6eee3,#4c4339);
  --desk-accent:light-dark(#2c654e,#ebd4b5);
  --desk-warn:light-dark(#825432,#edc291);
  --desk-success:light-dark(#336751,#a6d3bf);
  --desk-rim:light-dark(#b8cabd,#69615a);
}
.ysd-portal[data-yunshu-theme="integrated"] .ysd-panel{
  --ink:var(--desk-ink);--muted:var(--desk-muted);--line:var(--desk-edge);
  --surface:var(--desk-paper);--raised:var(--desk-hover);
  height:auto;max-height:var(--dock-height);background:var(--desk-paper);
  box-shadow:0 14px 34px #13261c24,0 2px 6px #13261c12;
}
/* The approved workbench palette is shared by its five module surfaces, not the host shell. */
.ysd-portal[data-yunshu-theme="integrated"] .ysd-panel[data-workbench="true"]{
  --desk-ink:light-dark(#302b25,#eee8dd);--desk-muted:light-dark(#60574b,#c0b6a7);
  --desk-edge:light-dark(#e0d8ca,#494138);--desk-paper:light-dark(#faf8f3,#24221f);
  --desk-card:light-dark(#fffdf8,#2d2924);--desk-hover:light-dark(#f0eae0,#35302a);
  --desk-tint:light-dark(#efe6d6,#41362a);--desk-accent:light-dark(#725333,#ecd6b7);
  --desk-warn:light-dark(#824917,#ebbe93);--desk-success:light-dark(#285d46,#a4d0b5);
  --ys-type-ui:system-ui,"Segoe UI","Microsoft YaHei UI",sans-serif;
  --ys-type-paper:"Noto Serif SC","Songti SC","STSong","SimSun",serif;
  --ys-type-title:max(16px,1rem);--ys-type-section:max(14px,.875rem);
  --ys-type-body:max(13px,.8125rem);--ys-type-caption:max(12px,.75rem);
  --ys-weight-regular:400;--ys-weight-medium:500;--ys-weight-emphasis:600;
  /* In dark mode use a brighter sheet as well as a shadow; shadow alone cannot separate two dark surfaces. */
  --ys-sheet-raised:light-dark(#fffdf8,#302b24);--ys-memo-raised:light-dark(#fcf7eb,#373024);
  --ys-sheet-shadow:0 1px 2px light-dark(#49331820,#0007),0 4px 9px -4px light-dark(#49331838,#0009);
  --ys-sheet-rim:inset 0 1px 0 light-dark(#fffdf3,#ebd5b01f);
  --desk-rim:light-dark(#d1bea2,#695742);box-shadow:0 14px 34px #382c2024,0 2px 6px #382c2012;
  font:var(--ys-weight-regular) var(--ys-type-body)/1.5 var(--ys-type-ui);
}
.ysd-panel[data-workbench="true"] :is(.ysd-pbody,.ysd-pbody .sr-board,.ysd-pbody .ys-plugin,.ysd-pbody .ys-embedded-panel){font:inherit;color:var(--desk-ink)}
.ysd-panel[data-workbench="true"] .ysd-pbody :is(button,input,select,textarea){font-size:var(--ys-type-body);line-height:1.45}
.ysd-panel[data-workbench="true"] .ysd-pbody :is(input,textarea)::placeholder{color:var(--desk-muted);opacity:1}
.ysd-panel[data-workbench="true"] .ysd-pbody :is(h2,h3,h4){font-weight:var(--ys-weight-emphasis)}
.ysd-panel[data-workbench="true"] .ysd-pbody :is(h3,h4){font-size:var(--ys-type-section)}
.ysd-panel[data-workbench="true"] :is(.ysd-title,.ysd-pbody h2){font-size:var(--ys-type-title);font-weight:var(--ys-weight-emphasis)}
.ysd-panel[data-workbench="true"] :is(.dock-peer-nav,.dock-task-links)>button{
  font-size:var(--ys-type-body);font-weight:var(--ys-weight-medium);line-height:1.45;color:var(--desk-muted);
}
.ysd-panel[data-workbench="true"] .dock-peer-nav>button[aria-current="page"]{color:var(--desk-ink);font-weight:var(--ys-weight-emphasis)}
.ysd-panel[data-workbench="true"] .ysd-pbody :is(small,time){font-size:var(--ys-type-caption)}
.ysd-panel[data-workbench="true"] .ysd-pbody .ys-media-file-row{color:var(--desk-ink);font-size:var(--ys-type-body)}
.ysd-panel[data-workbench="true"] .ysd-pbody .ys-media-preview dt{color:var(--desk-muted);font-size:var(--ys-type-caption)}
.ysd-panel[data-workbench="true"] .ysd-pbody .ys-media-preview{box-shadow:var(--ys-sheet-rim),var(--ys-sheet-shadow)}
.ysd-panel[data-workbench="true"] .ysd-head .ysd-title{
  display:block;flex:0 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.ysd-portal[data-yunshu-theme="integrated"] .ysd-panel[data-dock-direction="up"]{
  top:auto;bottom:var(--dock-offset-bottom);
}
.ysd-portal .ysd-panel>.ysd-head{border-bottom:1px solid var(--desk-edge);padding-inline:clamp(11px,3cqw,22px);background:light-dark(var(--desk-card),var(--desk-paper))}
.ysd-portal .ysd-panel .dock-mark{
  display:grid;place-items:center;color:var(--desk-accent);background:var(--desk-tint);
  width:27px;height:27px;border-radius:8px;
}
.ysd-portal .ysd-title{min-width:0;margin:0;font-size:14px;font-weight:640;overflow-wrap:anywhere}
.ysd-portal .ysd-title:focus{outline:none}
.ysd-panel>.dock-peer-nav{
  box-sizing:border-box;display:flex;align-items:center;flex-wrap:wrap;gap:7px;
  flex:none;padding:5px 12px;border-block-start:1px solid light-dark(#e3dacb,#494137);
  background:light-dark(#ebe7dd,#2b2823);
}
.ysd-portal .dock-peer-nav>button{
  min-inline-size:40px;min-block-size:29px;display:flex;justify-content:center;align-items:center;gap:5px;
  padding:3px 7px;border:1px solid transparent;border-radius:6px;background:none;
  color:light-dark(#655a4d,#c9bfb0);font:inherit;font-size:12px;font-weight:500;line-height:1.3;cursor:pointer;
}
.ysd-portal .dock-peer-nav>button svg{inline-size:14px;block-size:14px;flex:none}
.ysd-portal .dock-peer-nav>button:hover{background:light-dark(#e8dfd1,#3a332b)}
.ysd-portal .dock-peer-nav>button[aria-current="page"]{
  background:light-dark(#fffcf6,#43392e);border-color:light-dark(#dfd4c3,#5c4d3d);
  color:light-dark(#352b20,#f5e9d6);font-weight:650;
}
.ysd-portal .dock-peer-nav>button:focus-visible{outline:2px solid var(--desk-accent);outline-offset:-2px}
.ysd-portal .ysd-pbody{padding:12px clamp(12px,3cqw,22px) 16px;scroll-padding-block:12px}
.ysd-portal .ysd-panel[data-workbench="true"]>.ysd-head{height:42px;padding-inline:14px}
.ysd-portal .ysd-panel[data-workbench="true"]>.ysd-pbody{padding:14px 13px 13px}
.ysd-panel .dock-task-links{display:flex;align-items:center;gap:1px}
.ysd-panel .dock-task-links>button{
  min-height:28px;padding:3px 6px;border:0;border-radius:5px;background:none;color:var(--desk-muted);cursor:pointer;
  font:inherit;font-size:12px;white-space:nowrap;
}
.ysd-panel .dock-task-links>button:hover{background:var(--desk-hover);color:var(--desk-ink)}
.ysd-panel .dock-task-links>button:disabled{opacity:.55;cursor:default}
.ysd-portal .ysq-module{padding:0;gap:10px}
.ysd-panel .dock-modules{
  flex:1 1 auto;min-height:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));
  align-items:stretch;gap:3px 12px;overflow:auto;padding:10px clamp(12px,3cqw,22px) 14px;
}
.ysd-panel .dock-modules .ysd-item{
  display:grid;grid-template-columns:24px minmax(0,1fr) auto;align-items:center;justify-content:initial;
  min-width:0;min-height:39px;padding:5px 9px;gap:8px;color:var(--desk-ink);text-align:start;
  white-space:normal;overflow-wrap:anywhere;border-radius:7px;
}
.ysd-panel .dock-modules .ysd-item[data-primary="true"]{
  grid-column:1/-1;color:var(--desk-accent);background:light-dark(var(--desk-tint),var(--desk-hover));font-weight:630;margin-block-end:3px;
}
.ysd-panel .dock-modules .ysd-item:hover:not(:disabled){background:var(--desk-hover)}
.ysd-panel .dock-modules .ysd-item[data-primary="true"]:hover:not(:disabled){background:color-mix(in srgb,var(--desk-accent) 14%,var(--surface))}
.ysd-panel .dock-modules .ysd-item>svg:last-child{width:13px;height:13px;color:var(--desk-muted)}
.ysd-panel .dock-modules .ysd-item>span:nth-child(2){min-width:0}
.ysd-panel .ys-workbench-glyph{display:grid;place-items:center;color:var(--desk-muted)}
.ysd-panel .ysd-item[data-primary="true"] .ys-workbench-glyph{color:inherit}
.ysd-panel .ys-workbench-glyph svg{color:inherit}
.ysd-portal .ysd-pbody :is(.ys-media-library,.sr-voice,.ym-book){min-width:0;inline-size:100%;box-sizing:border-box}
.ysd-panel[data-scene=voice] .ysd-embedded-voice>span,.ysd-panel[data-scene=voice] .sr-voice{display:grid;gap:8px}
.ysd-panel[data-scene=voice] .sr-voice>label{display:flex;align-items:center;gap:6px 12px;flex-wrap:wrap}
.ysd-panel[data-scene=memory] .ym-title{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden;margin:0;white-space:nowrap}
.ysd-panel[data-scene=media] .ysq-module{inline-size:100%}
.ysd-panel[data-scene=media] .ys-media-library header{align-items:center}
.ysd-panel[data-scene=media] .ys-media-library p{margin:6px 0}
.ysd-portal .ysd-pbody :is(.yp-group,.ysq-module>details){min-width:0;border-block-end:1px solid var(--desk-edge);padding:0 0 6px}
.ysd-portal .ysd-pbody :is(button,summary,input,select,textarea):focus-visible{outline:2px solid var(--desk-accent);outline-offset:2px}
.ysd-portal .ysd-panel .ysd-backdrop{background:none}
.ysd-panel[data-scene=memory] .ym-content{
  background:var(--desk-card);padding:7px 10px;border-inline-start:2px solid light-dark(var(--desk-rim),#bca180);
  border-radius:0 5px 5px 0;
}
.ysd-panel[data-scene=voice] .sr-voice>header{padding-block-end:7px;border-block-end:1px solid var(--desk-edge)}
.ysd-panel[data-scene=persona] [aria-label="当前个人规则"],.ysd-panel[data-scene=media] .ys-media-library{
  padding:9px 10px;border:1px solid var(--desk-edge);border-radius:7px;background:var(--desk-card)
}
.ysd-panel .ysq-module :is(.yp-group,.ys-history):not([open]):hover{background:var(--desk-hover)}
.ysd-panel :is(.ys-module-switch,.ys-feature-set){border-radius:10px}
.ysd-panel .ys-module-switch{display:flex;gap:3px;flex-wrap:wrap;padding:3px;background:var(--desk-hover);width:fit-content;max-width:100%;align-items:center}
.ysd-panel .ysd-pbody .ys-module-switch button{border:0;background:transparent;color:var(--desk-muted);min-height:28px;padding:3px 10px}
.ysd-panel .ysd-pbody .ys-module-switch button[aria-pressed=true]{background:var(--desk-card);color:var(--desk-ink);font-weight:640;box-shadow:0 1px 3px #0002}
.ysd-panel .yp-profile,.ysd-panel .ys-voice-top{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.ysd-panel .yp-profile{justify-content:flex-start;background:var(--desk-card);border-radius:11px;padding:11px 12px}
.ysd-panel .yp-profile strong,.ysd-panel .yp-profile small{display:block;line-height:1.45}
.ysd-panel .yp-profile small,.ysd-panel .ys-voice-label{font-size:12px;color:var(--desk-muted)}
.ysd-panel .yp-monogram{display:grid;place-items:center;width:36px;height:36px;border-radius:12px;background:var(--desk-tint);color:var(--desk-accent);font:600 20px/1 SimSun,serif}
.ysd-panel .yp-pane[hidden]{display:none}
.ysd-panel .yp-pane{display:grid;gap:7px;min-width:0}
.ysd-panel .ys-voice-controls{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.ysd-panel .ys-voice-control{min-width:0;display:flex;flex-direction:column;justify-content:space-between;gap:7px;padding:9px 10px;border-radius:12px;background:var(--desk-card);border:1px solid var(--desk-edge)}
.ysd-panel .ysd-pbody .ys-voice-action{display:flex;min-height:44px;width:100%;align-items:center;gap:7px;text-align:start;background:var(--desk-hover);border:0;font-weight:620}
.ysd-panel .ys-voice-action svg{width:21px;height:21px;flex:none;color:var(--desk-accent)}
.ysd-panel .ysd-pbody .ys-voice-action[data-channel=mic]{background:var(--desk-tint);color:var(--desk-accent)}
.ysd-panel .ysd-pbody .ys-voice-action[aria-pressed=true]{box-shadow:inset 0 0 0 1px var(--desk-accent);color:var(--desk-accent)}
.ysd-panel .ys-voice-control label{display:flex;align-items:center;flex-wrap:wrap;gap:4px 6px;font-size:12px;color:var(--desk-muted)}
.ysd-panel .ys-media-library{display:grid;gap:9px}
.ysd-panel .ys-media-empty{min-height:54px;display:grid;place-items:center;color:var(--desk-muted)}
.ys-media-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,120px),1fr));list-style:none;gap:7px;margin:0;padding:0}
.ys-media-grid li{min-width:0}
.ysd-panel .ysd-pbody button.ys-media-item{display:grid;gap:5px;grid-template-rows:auto 1fr;align-items:start;height:100%;width:100%;padding:5px;border-radius:8px;background:none;text-align:start;border:1px solid transparent}
.ysd-panel .ysd-pbody button.ys-media-item:hover,.ysd-panel .ysd-pbody button.ys-media-item[aria-expanded=true]{border-color:var(--desk-rim);background:var(--desk-hover)}
.ys-media-thumb{display:grid;place-items:center;min-height:54px;border-radius:7px;background:light-dark(#e6ece9,#3f4544);color:light-dark(#365a4d,#d0e1db)}
.ys-media-thumb[data-media-type=audio]{background:light-dark(#ece7f0,#4b424f);color:light-dark(#624f74,#e4d0ef)}
.ys-media-thumb[data-media-type=video]{background:light-dark(#ebdfce,#493e34);color:light-dark(#775633,#e7cdb0)}
.ys-media-thumb:not(:has(img)) svg{width:25px;height:25px}
.ys-media-thumb img{height:100%;width:100%;max-height:86px;object-fit:cover;border-radius:inherit}
.ys-media-thumb{height:74px}
.ysd-panel .ys-media-preview:focus{outline:none}
.ysd-panel .yp-rule-lead li{font-size:13px;line-height:1.6;overflow-wrap:anywhere}
.ys-media-file{display:grid;gap:2px;padding:2px 3px;overflow-wrap:anywhere}
.ys-media-file small{color:var(--desk-muted)}
.ysd-panel .ys-media-preview{display:grid;gap:8px;padding:9px 10px;background:var(--desk-card);border:1px solid var(--desk-edge);border-radius:10px}
.ys-media-preview :is(img,video,audio){display:block;max-inline-size:100%;max-block-size:205px;border-radius:5px}
.ys-media-preview header{justify-content:space-between;overflow-wrap:anywhere}
.ysd-panel .ys-feature-set{padding:6px 10px;background:var(--desk-card);border:1px solid var(--desk-edge);margin-block:6px 10px}
.ysd-panel .ysd-pbody .ys-feature-set .ys-feature-switch{background:none;border:0;border-bottom:1px solid var(--desk-edge);border-radius:0}
.ysd-panel .ysd-pbody .ys-feature-set .ys-feature-switch:hover{background:var(--desk-hover);border-radius:6px}
.ysd-panel .ysd-pbody .ys-feature-set .ys-feature-switch:last-child{border-bottom:0}
@media(prefers-reduced-motion:no-preference){
  .ysd-panel :is(.ys-media-preview,.yp-pane,.ym-reader){animation:ys-module-reveal .17s cubic-bezier(.22,.61,.36,1) both}
  .ysd-panel .ysd-pbody :is(.ys-module-switch,.ys-voice-controls,.ys-media-grid) button{transition:background-color .17s ease,color .17s ease,border-color .17s ease}
}
@keyframes ys-module-reveal{from{opacity:.63}to{opacity:1}}
.ysd-panel .yp-group summary{border-radius:5px}
.ysd-panel .ysd-pbody :is(input,textarea,select){caret-color:var(--desk-accent)}
.ysd-panel .ysd-pbody .dock-check>summary:focus-visible{outline-offset:-2px}
.ysd-panel .ys-feature-set .ys-feature-switch[aria-checked=true] .ys-switch-track{
  background:var(--desk-accent);border-color:var(--desk-accent)
}
.ysd-panel .ys-feature-set .ys-feature-switch[aria-checked=true] .ys-switch-track i{background:var(--desk-paper)}
@media(forced-colors:active){
  .ysd-panel .dock-modules .ysd-item[data-primary="true"]{border:1px solid ButtonText}
}
`
const avalonUrl=name=>new URL('api/yunshu/avalon-r39/'+name,document.baseURI).href;

function MusicButton({closing}){
  const track=React.useRef(null),context=React.useRef({closing,mic:Boolean(window.__yunshuLakeMicActive)});
  const [state,setState]=React.useState('off');
  context.current.closing=closing;
  function volume(){const a=track.current;if(a)a.volume=context.current.closing||document.hidden ? 0 : context.current.mic ? .12 : .59;}
  function stop(){const a=track.current;track.current=null;if(a){a.onerror=null;a.pause();a.removeAttribute('src');a.load();}}
  async function toggle(){
    if(track.current){stop();setState('off');return;}
    const a=new Audio(avalonUrl('lake-nocturne.mp3'));track.current=a;a.loop=true;a.preload='auto';volume();
    const failed=()=>{if(track.current===a){stop();setState('failed');}};a.onerror=failed;setState('on');
    try{await a.play();}catch{failed();}
  }
  React.useEffect(()=>{
    const voice=e=>{context.current.mic=Boolean(e.detail?.mic);volume();};
    window.addEventListener('yunshu:voice-state',voice);document.addEventListener('visibilitychange',volume);
    return ()=>{window.removeEventListener('yunshu:voice-state',voice);document.removeEventListener('visibilitychange',volume);stop();};
  },[]);
  React.useEffect(volume,[closing]);
  const label=state==='on'?'关闭背景音乐':state==='failed'?'音乐未能播放，点击重试':'播放背景音乐';
  return h('button',{type:'button',className:'ysq-icon sr-music','aria-label':label,title:label+' · 湖畔夜曲 · 云舒','aria-pressed':state==='on',onClick:toggle},h('span',{'aria-hidden':true},state==='on'?'♫':'♪'));
}

function sceneName(panel, level) {
  if (!panel) return level || 'home'
  const id = panel.key.toLowerCase()
  if (id.includes('united')) return 'tasks'
  if (id.includes('voice')) return 'voice'
  if (id.includes('memory')) return 'memory'
  if (id.endsWith('/media')) return 'media'
  if (id.includes('persona')) return 'persona'
  return 'status'
}

function composerFor(button) {
  return button?.closest('[data-composer-card="true"]') ||
    [...document.querySelectorAll('[data-composer-card="true"]')].find(el => el.getBoundingClientRect().width) ||
    button?.closest('form') || button?.parentElement
}

// Handoff is stricter than layout: never search another form, conversation, or panel editor.
function chatDraftEditor(card) {
  if (!card?.isConnected) return null
  const editors = [...card.querySelectorAll('textarea,[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"]')].filter(el =>
    el.closest('[data-composer-card="true"]') === card &&
    !el.closest('.ysd-panel,[inert],[aria-hidden="true"],[aria-disabled="true"],[aria-readonly="true"],[role="search"]') &&
    !el.matches(':disabled,[readonly]') && !el.parentElement?.isContentEditable &&
    el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible')
  return editors.length === 1 ? editors[0] : null
}

function fitDock(drawer, card) {
  if (!card) return
  const anchor = card.getBoundingClientRect()
  const view = window.visualViewport
  const vx = view?.offsetLeft || 0, vy = view?.offsetTop || 0
  const right = vx + (view?.width || window.innerWidth) - 8
  const bottom = vy + (view?.height || window.innerHeight) - 8
  const content = card.closest('[data-conversation-content]') || card.closest('main,[role="main"]')
  const nativeMenu = document.querySelector('[data-windows-menu]')
  const ceiling = Math.max(vy + 12, (nativeMenu?.getBoundingClientRect().bottom || 0) + 8,
    (content?.getBoundingClientRect().top || 0) + 4)
  const left = Math.max(vx + 8, anchor.left)
  const width = Math.max(1, Math.min(anchor.right, right) - left)
  const topEdge = anchor.top - 8, bottomEdge = anchor.bottom + 8
  const above = Math.max(0, topEdge - ceiling), below = Math.max(0, bottom - bottomEdge)
  // Use content height up to this limit; keep the edge next to the composer anchored.
  const wanted = 476
  const up = above >= Math.min(wanted, 250) || above >= below
  const height = Math.max(1, Math.min(wanted, up ? above : below))
  // ResizeObserver watches the content box; only write when the computed value
  // changed. Rewriting identical CSS variables can enqueue another notification
  // in Chromium/Electron and create a renderer-level ResizeObserver loop.
  const set = (name, value) => {
    const next = String(value)
    if (drawer.style.getPropertyValue(name) !== next) drawer.style.setProperty(name, next)
  }
  set('--dock-left', left + 'px')
  const direction=up ? 'up' : 'down'
  if (drawer.dataset.dockDirection!==direction) drawer.dataset.dockDirection=direction
  set('--dock-top', bottomEdge + 'px')
  set('--dock-offset-bottom', (window.innerHeight - topEdge) + 'px')
  set('--dock-width', width + 'px')
  set('--dock-height', height + 'px')
}

function useDockLayout(open, scene, panelRef, buttonRef) {
  React.useLayoutEffect(() => {
    if (!open || !panelRef.current) return
    const drawer = panelRef.current, card = composerFor(buttonRef.current)
    const update = () => fitDock(drawer, card)
    update()
    let frame = 0
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; update() }) }
    const observer = new ResizeObserver(schedule)
    if (card) {
      observer.observe(card)
      const content = card.closest('[data-conversation-content]') || card.closest('main,[role="main"]')
      if (content) observer.observe(content)
    }
    // Do not observe document.documentElement here. The panel writes its own
    // layout variables, and root observation turns that write into a feedback
    // loop in Electron's renderer. Card/content observers plus viewport events
    // cover the layout changes that can move the dock.
    window.addEventListener('resize', schedule)
    document.addEventListener('scroll', schedule, true)
    window.visualViewport?.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('scroll', schedule)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', schedule)
      document.removeEventListener('scroll', schedule, true)
      window.visualViewport?.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('scroll', schedule)
    }
  }, [open, scene, panelRef, buttonRef])
}

    /* ------------------------------------------------------------------ *
     * 注册表
     * ------------------------------------------------------------------ */

    const GROUPS = [
      { id: 'status', no: '01', label: '状态' },
      { id: 'panel', no: '02', label: '面板' },
      { id: 'mode', no: '03', label: '模式' },
      { id: 'more', no: '04', label: '更多' },
    ]
    const GROUP_IDS = new Set(GROUPS.map(g => g.id))

    const entries = window.__yunshuDockRegistry || (window.__yunshuDockRegistry = new Map()) // key = group + '/' + id
    // Entries and their change notifications must survive the same factory boundary.
    // Keep the channel off the window API and out of Map iteration.
    const changeChannel = Symbol.for('@yunshu/dsh-dock/registry-subscribers-v1')
    if (!Object.hasOwn(entries, changeChannel)) Object.defineProperty(entries, changeChannel, { value: new Set() })
    const listeners = entries[changeChannel]
    const ownedListeners = new Set()
    let observing = true

    function register(entry) {
      if (!entry || typeof entry !== 'object') return () => {}
      const group = GROUP_IDS.has(entry.group) ? entry.group : 'more'
      const id = String(entry.id || '')
      if (!id) return () => {}
      const key = group + '/' + id
      const current = { ...entry, group, id }
      entries.set(key, current)
      notify()
      return () => {
        // 热更新时旧插件的清理晚于新注册；旧清理不得删掉新条目。
        if (entries.get(key) !== current) return
        entries.delete(key)
        notify()
      }
    }

    function notify() {
      for (const fn of [...listeners]) {
        try { fn() } catch { /* 单个订阅者出错不影响别人 */ }
      }
    }

    function subscribe(fn) {
      if (!observing) return () => {}
      // notify() takes a snapshot: a prior callback may have unmounted this observer in the same pass.
      const observer = () => { if (ownedListeners.has(observer)) fn() }
      ownedListeners.add(observer)
      listeners.add(observer)
      return () => {
        ownedListeners.delete(observer)
        listeners.delete(observer)
      }
    }

    function stopObserving() {
      observing = false
      for (const observer of ownedListeners) listeners.delete(observer)
      ownedListeners.clear()
    }

    function snapshot() {
      const out = []
      for (const e of entries.values()) {
        let status = 'unknown'
        let describe = ''
        try { status = e.status?.() || 'unknown' } catch { status = 'unknown' }
        try { describe = e.describe?.() || '' } catch { describe = '' }
        out.push({ ...e, status, describe })
      }
      return out
    }

    // 全局可发现，别的插件在 apply 时用可选链注册，dock 没加载也不会炸
    const dockApi = {
      register,
      version: 2,
    }
    window.__yunshuDock = dockApi

const healthText = { ok: '检查通过', warn: '需要检查', late: '检查已过期', unknown: '待验证', idle: '空闲' }

function Diagnostics({ extraEntries, activate }) {
  useSnapshot()
  const health = window.__yunshuHealth
  const rows = (health?.snapshot() || []).filter(row => row.visibleInDock)
  const needsAttention = row => row.state==='warn'||row.state==='late'
  const needsCheck=rows.filter(needsAttention)
  const untested=rows.filter(row=>row.state==='unknown')
  const [refreshing, setRefreshing] = React.useState(false),[refreshError,setRefreshError]=React.useState('')
  async function refresh() {
    setRefreshing(true);setRefreshError('')
    try { await health?.refresh({ force: true, trigger: 'diagnostics' }) }
    catch { setRefreshError('未能更新检查结果，可以重新检查。') }
    finally { setRefreshing(false) }
  }
  return h('section', { className: 'dock-diagnostics', 'aria-label': '运行诊断' },
    h('div', { className: 'dock-diagnostic-tools' },
      h('span', null, rows.length?[needsCheck.length&&needsCheck.length+' 项需检查',untested.length&&untested.length+' 项待验证',!needsCheck.length&&!untested.length&&'已检查 '+rows.length+' 项'].filter(Boolean).join(' · '):'当前工作区'),
      h('button', { type: 'button', disabled: !health || refreshing, onClick: refresh }, refreshing ? '正在检查…' : '重新检查')),
    refreshError&&h('p',{role:'alert'},refreshError),
    !rows.length && h('p', { role: 'status' }, '正在连接检查服务…'),
    ...[...needsCheck,...rows.filter(row=>!needsAttention(row))].map(row => h('details', { key: row.id, className: 'dock-check', 'data-health': row.id, 'data-state': row.state },
      h('summary', null, h('span', null, row.label),
        h('span', { className: 'dock-check-state' }, row.state === 'idle' && row.facets?.availability === 'disabled' ? '未启用' : healthText[row.state]),
        h(ChevronIcon, {})),
      h('div', { className: 'dock-check-detail' }, h('p', null, row.reason), h('p', null, row.nextAction),
        row.checkedAt && h('time', { dateTime: row.checkedAt }, '采样时间 ' + new Date(row.checkedAt).toLocaleString('zh-CN', { hour12: false })),
        row.evidence && h('code', null, row.evidence)))),
    ...extraEntries.filter(entry => !rows.some(row => entry.id === 'health-' + row.id)).map(row =>
      h('button', { key: row.id, type: 'button', onClick: () => activate({ kind: 'entry', key: row.group + '/' + row.id, row }) }, row.label || row.id)))
}

function DockGlyph({ name }) {
  const path = {
    '云舒 Bot': 'M5 5h14v14H5z M8 10l1 1 2-3 M13 10h3 M8 15h8',
    '记忆': 'M4 5.5c3-1 5.5-.5 8 1 2.5-1.5 5-2 8-1V18c-3-1-5.5-.5-8 1-2.5-1.5-5-2-8-1z M12 6.5v12',
    '语音': 'M4 10v4 M8 7v10 M12 4v16 M16 8v8 M20 10v4',
    '人格': 'M8.5 8a3.5 3.5 0 1 0 7 0 3.5 3.5 0 0 0-7 0 M5.5 19c.6-3 2.8-5 6.5-5s5.9 2 6.5 5',
    '媒体': 'M4 5h16v14H4z M5 16l4-4 3 3 3-4 4 5 M8 8.5h.1',
    '运行诊断': 'M3 12h4l2-5 4 10 2-5h6',
    '更多': 'M5 12h.5 M11.75 12h.5 M18.5 12h.5',
  }
  return h('svg', { ...ICON_CLOUD, 'aria-hidden': true, focusable: false }, h('path', { d: path[name] || 'M5 6h14v12H5z', strokeWidth: name === '更多' ? 3 : 1.55 }))
}

function useFeatures() {
  const hub=window.__yunshuControlUI;
  return React.useSyncExternalStore(hub.subscribe,hub.snapshot);
}
const featurePurposes={tasks:'在主聊天建单、派单和查看进度',coding:'调用执行器和审核员',pet:'从桌宠查看任务进度，接收待办和交付提醒',memory:'保存和查找记忆',persona:'使用个人规则和回应偏好',voice:'语音输入和回复朗读',media:'管理附件和备份'};
function FeatureSwitch({id,state,compact=false,description=''}) {
  const value=state.preferences?.[id]===true;
  const previous=React.useRef(value), pulse=React.useRef(null);
  React.useEffect(()=>{
    const el=pulse.current;
    if(compact && el && value && !previous.current){el.classList.remove('ys-just-enabled');void el.offsetWidth;el.classList.add('ys-just-enabled');}
    previous.current=value;
  },[value,compact]);
  const label=state.labels[id] || (id==='master'?'云舒总开关':id);
  return h('button',{type:'button',role:'switch','aria-checked':value,'aria-label':label,
    title:label+' · '+(value?'已开启':'已关闭'),disabled:state.busy||!state.preferences,
    ref:pulse,className:'ys-feature-switch'+(compact?' ys-master-switch':''),onClick:()=>void window.__yunshuControlUI.update(id,!value)},
    !compact&&h('span',{className:'ys-feature-copy'},label,description&&h('small',null,description)),h('span',{className:'ys-switch-track','aria-hidden':true},h('i')));
}
function FeatureSettings({state}) {
  React.useEffect(()=>{
    const refresh=()=>void window.__yunshuControlUI.refresh();
    refresh();
    const timer=setInterval(refresh,3000);
    return ()=>clearInterval(timer);
  },[]);
  const keys=Object.keys(state.labels).filter(key=>key!=='master');
  const description=key=>key.startsWith('ext.')?state.extensions?.find(row=>'ext.'+row.id===key)?.tools?.join('、')||'':'';
  const section=(title,ids)=>ids.length>0&&h('section',{className:'ys-feature-set','aria-label':title},h('h3',null,title),
    ids.map(id=>h(FeatureSwitch,{key:id,id,state,description:description(id)})));
  return h('section',{className:'ys-features','aria-label':'功能开关'},
    state.error && h('p',{role:'alert'},state.error,' ',h('button',{type:'button',onClick:()=>window.__yunshuControlUI.read()},'重试')),
    state.preferences ? h(React.Fragment,null,
      !state.preferences.master && h('p',null,'云舒已暂停。输入框旁的总开关可以恢复这些功能。'),
      section('任务协作',keys.filter(k=>['tasks','coding','pet'].includes(k))),
      section('对话与资料',keys.filter(k=>!['tasks','coding','pet'].includes(k)&&!k.startsWith('ext.'))),
      section('已接入的扩展',keys.filter(k=>k.startsWith('ext.')))) :
        !state.error&&h('p',{role:'status'},'正在连接功能设置…'));
}

function DockMore({ groups, activate, openDiagnostics, openFeatures }) {
  const [shown, setShown] = React.useState(false)
  const area = React.useRef(null), trigger = React.useRef(null)
  React.useLayoutEffect(() => {
    if (!shown) return
    area.current?.querySelector('[role="menuitem"]')?.focus()
    const outside = event => { if (!area.current?.contains(event.target)) setShown(false) }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
    }
  }, [shown])
  function choose(callback) { setShown(false); callback() }
  function keys(event) {
    if (!shown) return
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); setShown(false); trigger.current?.focus(); return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const buttons = [...area.current.querySelectorAll('[role="menuitem"]')]
    event.preventDefault(); event.stopPropagation()
    let i = buttons.indexOf(document.activeElement)
    if (event.key === 'Home') i = 0
    else if (event.key === 'End') i = buttons.length - 1
    else i = (i + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length
    buttons[i]?.focus()
  }
  return h('div', { className: 'dock-more', ref: area, onKeyDown: keys },
    h('button', { type: 'button', ref: trigger, className: 'ysq-icon', title: '更多', 'aria-label': '更多', 'aria-haspopup': 'menu', 'aria-expanded': shown, onClick: () => setShown(v => !v) }, h(DockGlyph, { name: '更多' })),
    shown && h('div', { className: 'dock-menu', role: 'menu', 'aria-label': '更多操作' },
      h('button',{type:'button',role:'menuitem',onClick:()=>choose(openFeatures)},'功能开关'),
      h('button', { type: 'button', role: 'menuitem', onClick: () => choose(openDiagnostics) }, h(DockGlyph, { name: '运行诊断' }), '运行诊断'),
      ...groups.map(it => h('button', { key: it.key, type: 'button', role: 'menuitem', onClick: () => choose(() => activate(it)) }, it.kind==='entry'?it.row.label||it.row.id:it.group.label))))
}

    // 补放早到者：profile 的 bundle 顺序里 desktop 排在 dock 前面，它 apply 时
    // __yunshuDock 还不存在，只能把条目推进 __yunshuDockQueue。这里排空队列，
    // 否则那些插件会一直挂在队列里、面板永远不出现。
    try {
      const early = window.__yunshuDockQueue
      if (Array.isArray(early)) {
        window.__yunshuDockQueue = []
        // Bare entries keep their old contract. Opt-in owners receive the same disposer as a direct registration.
        // Consume this small FIFO one entry at a time: owners may remove a later item during registration.
        while (early.length) {
          const entry = early.shift()
          try {
            if (typeof entry?.[attachQueued] === 'function') entry[attachQueued](register)
            else register(entry)
          } catch (error) {
            try { console.error('[yunshu-dock] queued entry failed:', entry && entry.id, error) } catch { /* ignore */ }
          }
        }
      }
    } catch { /* ignore */ }

    /* ------------------------------------------------------------------ *
     * 样式（全部走主题变量，深浅色都成立）
     * ------------------------------------------------------------------ */

    const CSS = `
      .ysq-module{--ysq-sep:color-mix(in srgb,currentColor 15%,transparent);display:grid;gap:12px;min-width:0;padding:6px 6px 12px;overflow-wrap:anywhere}
      .ysq-module :is(h2,h3,h4){font-family:inherit;font-weight:600;line-height:1.45}
      .ysq-module h3{font-size:14px}.ysq-module h4{font-size:13px}
      .ysq-module :is(button,select,input:not([type=range]):not([type=checkbox]),textarea){border-radius:7px;font-family:inherit}
      .ysq-module :is(section,details,.ys-row){min-width:0}
      .ysq-module>details{border-block-end:1px solid var(--ysq-sep);padding-block-end:7px}
      .ysq-module summary{cursor:pointer}
      .ysq-module :is(button,summary,input,select,textarea):focus-visible{outline:2px solid var(--dsw-alias-brand-primary,Highlight);outline-offset:2px}
      @media(prefers-reduced-motion:no-preference){.ysq-module :is(button,summary){transition:color .14s ease,background-color .14s ease}}

.ys-feature-switch{display:flex;gap:14px;align-items:center;justify-content:space-between;background:transparent;color:inherit;border:0;cursor:pointer;font:inherit;min-height:36px;text-align:left}
.ys-features{max-width:560px;color:inherit}.ys-feature-set+.ys-feature-set{margin-top:14px}.ys-feature-set h3{font-size:12px;font-weight:550;color:var(--muted,GrayText);margin:2px 0}
.ys-feature-set .ys-feature-switch{width:100%;padding:7px 4px;border:0;border-bottom:1px solid var(--line,rgba(128,128,128,.24));text-align:start}
.ys-feature-copy{min-width:0;overflow-wrap:anywhere}.ys-feature-copy small{display:block;font-size:12px;color:var(--muted,GrayText);font-weight:400}.ys-feature-set .ys-switch-track{flex:none}
.ys-features details{margin-top:12px}.ys-switch-track{display:inline-flex;align-items:center;box-sizing:border-box;width:28px;height:16px;border:1px solid var(--dsw-alias-border-l2,#777);border-radius:20px;background:var(--dsw-alias-bg-layer-2,#484b4e);padding:2px}
.ys-switch-track i{display:block;width:10px;height:10px;border-radius:50%;background:var(--dsw-alias-label-secondary,#bbb)}.ys-feature-switch[aria-checked=true] .ys-switch-track{background:#6689aa;border-color:#6689aa}.ys-feature-switch[aria-checked=true] i{margin-left:auto;background:white}
.ys-master-switch{min-height:28px;padding:2px 3px;margin-inline-start:2px}.ys-master-switch .ys-switch-track{width:24px;height:14px}.ys-master-switch i{width:8px;height:8px}
.ysd-panel [aria-label="编辑个人规则"] textarea{box-sizing:border-box}.ysd-panel .ys-history{padding:7px 0}.ysd-panel .ys-history summary{cursor:pointer;min-height:26px}.ysd-panel .ys-history article{margin:5px 0}

.ysd-wrap{position:relative;display:inline-flex;align-items:center}
.ysd-btn{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;
  height:28px;padding:0 9px;border-radius:8px;white-space:nowrap;cursor:pointer;font:inherit;
  font-size:12px;line-height:1;color:inherit;background:transparent;
  border:1px solid var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 20%,transparent));
  transition:background .15s ease,border-color .15s ease}
.ysd-btn:hover{background:var(--dsw-alias-bg-layer-2,color-mix(in srgb,currentColor 10%,transparent))}
.ysd-btn:disabled{opacity:.45;cursor:default}
.ysd-btn svg{width:14px;height:14px;flex:0 0 auto;opacity:.85}
.ysd-dots{display:inline-flex;align-items:center;gap:3px}
.ysd-dot{width:6px;height:6px;border-radius:50%;flex:0 0 auto;
  background:var(--dsw-alias-state-idle-primary,#888)}
.ysd-dot[data-s="ok"]{background:var(--dsw-alias-state-success-primary,#2e6b53)}
.ysd-dot[data-s="warn"]{background:var(--dsw-alias-state-warn-primary,#805e29)}
.ysd-dot[data-s="late"]{background:var(--dsw-alias-state-error-primary,#9a4a4e)}
.ysd-dot[data-s="unknown"]{box-sizing:border-box;background:transparent;
  border:1px solid var(--dsw-alias-label-tertiary,#8c9098)}

.ysd-panel{position:absolute;bottom:calc(100% + 8px);left:0;z-index:60;width:330px;box-sizing:border-box;
  transform-origin:bottom left;display:flex;flex-direction:column;gap:0;overflow:hidden;
  border-radius:12px;
  border:1px solid var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 20%,transparent));
  background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-base,Canvas));
  color:var(--dsw-alias-label-primary,CanvasText);
  box-shadow:0 2px 6px rgba(0,0,0,.18),0 12px 32px rgba(0,0,0,.22);
  animation:ysd-grow .16s ease-out}
@keyframes ysd-grow{from{opacity:0;transform:translateY(4px) scaleY(.94)}
  to{opacity:1;transform:translateY(0) scaleY(1)}}
.ysd-panel::before{content:"";position:absolute;inset:0;pointer-events:none;border-radius:12px;
  background:linear-gradient(to bottom,var(--dsw-alias-border-l2,transparent),transparent 22%)}
.ysd-head{position:relative;display:flex;flex:0 0 auto;align-items:center;gap:8px;padding:10px 12px 8px}
.ysd-title{font-size:12px;font-weight:600;letter-spacing:.02em;flex:1 1 auto}
.ysd-kbd{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;opacity:.5}
.ysd-body{position:relative;flex:1 1 auto;min-height:0;max-height:min(58vh,420px);overflow:auto;padding-bottom:6px}
.ysd-pbody{position:relative;flex:1 1 auto;min-height:0;max-height:min(64vh,520px);overflow:auto;padding:2px 10px 10px}
.ysd-group{padding:6px 6px 2px}
.ysd-gtitle{display:flex;align-items:baseline;gap:8px;padding:4px 6px;font-size:11px;opacity:.75}
.ysd-gno{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;opacity:.55}
.ysd-gsum{margin-left:auto;font-size:11px;opacity:.55;max-width:60%;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap}
.ysd-item{appearance:none;box-sizing:border-box;display:flex;width:100%;align-items:center;gap:8px;
  padding:7px 8px;border:0;border-radius:7px;background:transparent;color:inherit;font:inherit;
  font-size:12.5px;text-align:left;cursor:pointer}
.ysd-item:hover,.ysd-item[data-active="1"]{background:var(--dsw-alias-bg-layer-2,color-mix(in srgb,currentColor 10%,transparent))}
.ysd-item:disabled{opacity:.45;cursor:default}
.ysd-item svg{width:14px;height:14px;flex:0 0 auto;opacity:.8}
.ysd-ilabel{flex:0 0 auto;max-width:45%;overflow-wrap:anywhere}
.ysd-idesc{margin-left:auto;min-width:0;flex:1 1 auto;font-size:11px;opacity:.55;overflow-wrap:anywhere}
.ysd-badge{font-size:10px;padding:1px 6px;border-radius:99px;
  border:1px solid var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 25%,transparent));opacity:.7}
.ysd-sep{height:1px;flex:0 0 auto;margin:2px 12px;
  background:linear-gradient(to right,transparent,var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 18%,transparent)),transparent)}
.ysd-empty{padding:18px 12px;text-align:center;font-size:12px;opacity:.55}
.ysd-nav{display:flex;flex:0 0 auto;align-items:center;gap:6px;padding:6px 12px 8px;font-size:11px;opacity:.6}
`

    /* ------------------------------------------------------------------ *
     * 图标（24 网格，1.6 描边，和其余入口同一规格）
     * ------------------------------------------------------------------ */

    const ICON_CLOUD = {
      viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
    }
    const ICON_CHEVRON = {
      viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
    }

    function TicketMark() {
      const outline='M3 9Q3 4 8 4H22Q27 4 27 9V11Q23 11 23 14Q23 17 27 17V19Q27 24 22 24H8Q3 24 3 19Z'
      return h('svg',{viewBox:'0 0 30 28',fill:'none','aria-hidden':true},
        h('path',{d:outline,fill:'currentColor',fillOpacity:.13}),
        h('path',{d:outline,stroke:'currentColor',strokeWidth:1.2}),
        h('path',{d:'M8.3 12.2h11.4M7.2 15.1h12.5M11.5 15.2l-2 3.1q4 0 6.6-1.1m-.8-1.1 2.3 2.3',stroke:'currentColor',strokeWidth:1.1,strokeLinecap:'round'}))
    }

    function CloudIcon() {
      return h('svg', ICON_CLOUD,
        h('path', { d: 'M7 18h10a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.1 9 4.5 4.5 0 0 0 7 18Z' }))
    }
    function QuickVoiceIcon({kind}) {
      const d = kind === 'mic' ? 'M10 3.5a2.6 2.6 0 0 0-2.6 2.6v3.8a2.6 2.6 0 0 0 5.2 0V6.1A2.6 2.6 0 0 0 10 3.5Zm-5 6.4a5 5 0 0 0 10 0M10 15v2.5M7 17.5h6' : 'M3 11.5V10a7 7 0 0 1 14 0v1.5M3 11.5h2.4v4.4H4.8A1.8 1.8 0 0 1 3 14.1v-2.6Zm14 0h-2.4v4.4h.6a1.8 1.8 0 0 0 1.8-1.8v-2.6Z';
      return h('svg', {viewBox:'0 0 20 20', fill:'none', stroke:'currentColor', strokeWidth:1.5, strokeLinecap:'round', strokeLinejoin:'round', 'aria-hidden':true}, h('path',{d}));
    }
    function QuickVoiceControls({sessionId}) {
      const snapshot = () => {
        const current = window.__yunshuVoiceState;
        return current?.sessionId === sessionId ? current : {mic:false,output:false};
      };
      const [state,setState] = React.useState(snapshot);
      React.useEffect(() => {
        const sync = () => setState(snapshot());
        window.addEventListener('yunshu:voice-state',sync);sync();
        return () => window.removeEventListener('yunshu:voice-state',sync);
      },[sessionId]);
      const dispatch = action => window.dispatchEvent(new CustomEvent('yunshu:voice-action', { detail: { action, sessionId } }));
      return h('div', { role:'group', 'aria-label':'语音快捷开关', style:{display:'inline-flex', gap:2, marginLeft:'auto'} },
        h('button', { type:'button', className:'ysq-icon', title:state.mic?'结束语音输入':'开始语音输入','aria-label':state.mic?'结束语音输入':'开始语音输入', 'aria-pressed':state.mic, onClick:()=>dispatch('mic') }, h(QuickVoiceIcon,{kind:'mic'})),
        h('button', { type:'button', className:'ysq-icon', title:state.output?'停止朗读回复':'朗读聊天回复','aria-label':state.output?'停止朗读回复':'朗读聊天回复', 'aria-pressed':state.output, onClick:()=>dispatch('output') }, h(QuickVoiceIcon,{kind:'output'}))
      );
    }
    function ChevronIcon({ dir = 'right' }) {
      const d = dir === 'left' ? 'M14.5 6 9 12l5.5 6' : 'M9.5 6 15 12l-5.5 6'
      return h('svg', ICON_CHEVRON, h('path', { d }))
    }

    /* ------------------------------------------------------------------ *
     * 组件
     * ------------------------------------------------------------------ */

    function useSnapshot() {
      const [rows, setRows] = React.useState(() => snapshot())
      React.useEffect(() => {
        const off = subscribe(() => setRows(snapshot()))
        let offHealth = () => {}
        const connectHealth = () => {
          offHealth()
          offHealth = window.__yunshuHealth?.subscribe?.(() => setRows(snapshot())) || (() => {})
          setRows(snapshot())
        }
        window.addEventListener('yunshu-health-ready', connectHealth)
        connectHealth()
        setRows(snapshot())
        return () => { off(); offHealth(); window.removeEventListener('yunshu-health-ready', connectHealth) }
      }, [])
      return rows
    }

    // loader 的静态探针不渲染面板；边界等面板首次使用时再创建，避免提前要求 React.Component。
    let PanelErrorBoundary = null
    function getPanelErrorBoundary() {
      if (PanelErrorBoundary) return PanelErrorBoundary
      // 只隔离当前面板；条目换掉或返回列表时，React 会卸载这个边界并重置错误态。
      PanelErrorBoundary = class extends React.Component {
        constructor(props) {
          super(props)
          this.state = { error: null }
        }
        static getDerivedStateFromError(error) { return { error } }
        componentDidCatch(error, info) {
          try { console.error('[yunshu-dock] panel crashed:', this.props.panelId, error, info) } catch { /* ignore */ }
        }
        render() {
          return this.state.error
            ? h('div', { className: 'ysd-empty', role: 'alert' }, '面板出错，请返回后重试')
            : this.props.children
        }
      }
      return PanelErrorBoundary
    }

    // A pet click first asks Harness to focus a session. Only its visible composer
    // may open the card. Acknowledgement comes back from the committed card.
    function watchPetNavigation(sessionId, visible, show) {
      const api=window.__yunshuControlUI
      let disposed=false, reading=false, active=null, displayed=false, acknowledging=false, acknowledged=false
      async function acknowledge() {
        if(disposed || !displayed || acknowledging || acknowledged || !visible()) return
        const target=active
        acknowledging=true
        try {
          const done=await api.acknowledgePetNavigation(target)
          if(active===target) acknowledged=done===true
        } catch { /* Retry on the next visible read. */ }
        finally { acknowledging=false }
      }
      async function read() {
        if(disposed || reading || !visible()) return
        reading=true
        try {
          const next=await api.petNavigation(sessionId)
          if(disposed || !visible() || !next || next.sessionId!==sessionId || !next.ticketId || !next.nonce) return
          if(active?.nonce===next.nonce) { await acknowledge(); return }
          active=next; displayed=false; acknowledged=false
          show(next,()=>{
            if(!disposed && active===next) { displayed=true; void acknowledge() }
          })
        } catch { /* Optional connection; the normal task board remains available. */ }
        finally { reading=false }
      }
      window.addEventListener('focus',read)
      document.addEventListener('visibilitychange',read)
      const timer=window.setInterval(read,3000)
      void read()
      return ()=>{
        disposed=true;window.clearInterval(timer)
        window.removeEventListener('focus',read);document.removeEventListener('visibilitychange',read)
      }
    }

    function DockEntry(props) {
      React.useEffect(() => {
        window.__yunshuHealth?.bindSession?.(props.sessionId)
        window.__yunshuLakeSession = { sessionId:props.sessionId, locked:!!props.locked }
        window.dispatchEvent(new CustomEvent('yunshu:dock-session', {detail:window.__yunshuLakeSession}))
      }, [props.sessionId, props.locked])
      const rows = useSnapshot()
      const [open, setOpen] = React.useState(false)
      const [closing, setClosing] = React.useState(false)
      const [level, setLevel] = React.useState(null) // null=根，否则 group id
      const [cursor, setCursor] = React.useState(0)
      // 面板层：条目若带 render()，点它不执行 run、也不关抽屉，而是在抽屉里就地渲染该面板
      const [panel, setPanel] = React.useState(null)
      const rootRef = React.useRef(null)
      React.useLayoutEffect(() => mountQuiet(rootRef.current, QUIET_CSS + WORKBENCH_CSS), [])
      const btnRef = React.useRef(null)
      const panelRef = React.useRef(null)
      const closeTimer = React.useRef(null)
      React.useEffect(() => () => window.clearTimeout(closeTimer.current), [])
      const control=useFeatures(),prefs=control.preferences;
      const moduleKey={'云舒 Bot':'tasks',任务台:'tasks',记忆:'memory',语音:'voice',人格:'persona',媒体:'media'};
      const featurePage=level==='features'||(prefs?.master===false&&level!=='status')||(panel&&prefs?.[moduleKey[panel.label]]===false);
      const scene=featurePage?'features':sceneName(panel,level)
      useDockLayout(open, scene, panelRef, btnRef)

      const childBack = React.useRef(null)
      const [childTitle,setChildTitle]=React.useState('')
      const [taskHeader,setTaskHeader]=React.useState(null)
      const registerTaskHeader=React.useCallback(actions=>{
        setTaskHeader(actions)
        return ()=>setTaskHeader(active=>active===actions?null:active)
      },[])
      const registerBack = React.useCallback((handler,title='') => {
        childBack.current=handler
        setChildTitle(title)
        return () => {
          if(childBack.current!==handler) return
          childBack.current=null
          setChildTitle('')
        }
      }, [])
      const lastModule=React.useRef(''),returnShortcut=React.useRef('')
      const activePanelRef = React.useRef(null)
      activePanelRef.current = panel

      React.useLayoutEffect(() => {
        if (!open) return
        const body = panelRef.current?.querySelector('.ysd-pbody, .ysd-body')
        if (body) body.scrollTop = 0
        const drawer=panelRef.current
        const entries=body?.querySelectorAll('.ysd-item:not(:disabled)')
        const returning=entries&&Array.from(entries).find(node=>node.dataset.dockKey===lastModule.current)
        const shortcut=returnShortcut.current && Array.from(drawer?.querySelectorAll('.dock-peer-nav button')||[])
          .find(node=>node.dataset.dockKey===returnShortcut.current)
        returnShortcut.current=''
        const target = shortcut || ((panel||level)
          ? drawer?.querySelector('h2[tabindex="-1"]:not([aria-hidden="true"])')
          : returning||entries?.[0]) || drawer?.querySelector('button')
        target?.focus({preventScroll:true})
      }, [open, level, panel])

      const sessionId = props?.sessionId
      const composerScope=React.useRef(null)
      composerScope.current={sessionId,locked:props.locked}

      // 关掉抽屉：焦点回到按钮
      const close = React.useCallback((restoreFocus = true) => {
        window.clearTimeout(closeTimer.current)
        setClosing(true)
        closeTimer.current = window.setTimeout(() => {
          setOpen(false)
          setClosing(false)
          setLevel(null)
          setCursor(0)
          setPanel(null)
        }, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 120)
        if (restoreFocus) { try { btnRef.current?.focus() } catch { /* ignore */ } }
      }, [])

      const chatHandoff = React.useCallback(() => {
        const card = btnRef.current?.closest('[data-composer-card="true"]')
        if (!sessionId || !chatDraftEditor(card)) return undefined
        return () => {
          const scope = composerScope.current
          if (scope?.sessionId !== sessionId || scope.locked ||
              btnRef.current?.closest('[data-composer-card="true"]') !== card) return false
          // The host can remount or temporarily expose more than one editor.
          const editor = chatDraftEditor(card)
          if (!editor) return false
          // The host input facade restores its own selection; DOM focus alone drops it.
          if (props.focusOriginalDraft?.() !== true || chatDraftEditor(card) !== editor ||
              editor.ownerDocument.activeElement !== editor) return false
          close(false)
          return true
        }
      }, [close,sessionId,props.focusOriginalDraft])

      const bindDraftInsert=React.useCallback(()=>{
        const card=btnRef.current?.closest('[data-composer-card="true"]')
        const original=chatDraftEditor(card)
        if(!original)return undefined
        return text=>{
          const scope=composerScope.current
          if(!sessionId||scope?.sessionId!==sessionId||scope.locked||typeof text!=='string'||!text.trim()||
             btnRef.current?.closest('[data-composer-card="true"]')!==card||chatDraftEditor(card)!==original)return false
          const doc=original.ownerDocument
          const current=original.tagName==='TEXTAREA'?original.value:(original.innerText||'')
          const suffix=current.trimEnd()&&!current.endsWith('\n')?'\n'+text:text
          if(original.tagName==='TEXTAREA'){
            const value=current+suffix
            if(original.maxLength>=0&&value.length>original.maxLength)return false
            Object.getOwnPropertyDescriptor(doc.defaultView.HTMLTextAreaElement.prototype,'value').set.call(original,value)
            original.dispatchEvent(new doc.defaultView.InputEvent('input',{bubbles:true,inputType:'insertText',data:suffix}))
            original.focus({preventScroll:true})
            original.setSelectionRange(value.length,value.length)
          }else{
            original.focus({preventScroll:true})
            if(doc.activeElement!==original)return false
            const range=doc.createRange(),selection=doc.getSelection()
            if(!selection)return false
            range.selectNodeContents(original);range.collapse(false)
            selection.removeAllRanges();selection.addRange(range)
            if(typeof doc.execCommand!=='function'||!doc.execCommand('insertText',false,suffix))return false
          }
          close(false)
          return true
        }
      },[sessionId,close])

      // A panel node captures sessionId; discard it before a different session paints.
      React.useLayoutEffect(() => {
        window.clearTimeout(closeTimer.current)
        lastModule.current='';returnShortcut.current=''
        setOpen(false); setClosing(false); setPanel(null); setLevel(null); setCursor(0)
      }, [sessionId])

      const renderTasks=rows.find(row=>row.group==='panel' && row.id==='united-board' && !row.disabled)?.render
      React.useLayoutEffect(()=>{
        if(!sessionId || !renderTasks || !prefs?.master || !prefs.tasks || !prefs.pet) return
        const visible=()=>!document.hidden && document.hasFocus() && !!btnRef.current?.getClientRects().length
        return watchPetNavigation(sessionId,visible,(target,onDisplayed)=>{
          const node=renderTasks({sessionId,petTarget:target,onPetTargetDisplayed:onDisplayed,registerBack,registerTaskHeader,returnToChat:chatHandoff()})
          window.clearTimeout(closeTimer.current)
          setClosing(false);setLevel(null);setOpen(true)
          setPanel({key:'panel/united-board/'+target.nonce,label:'云舒 Bot',node})
        })
      },[sessionId,renderTasks,prefs?.master,prefs?.tasks,prefs?.pet,registerBack,registerTaskHeader,chatHandoff])

      // 点外面关掉（但不抢输入框的焦点）
      React.useEffect(() => {
        if (!open) return
        const onDown = (e) => {
          const root = rootRef.current
          if (!root || root.contains(e.target) || panelRef.current?.contains(e.target)) return
          const activePanel = activePanelRef.current
          // 只有当前面板能声明额外的 portal DOM；其他条目仍保持点外关闭。
          if (typeof activePanel?.ownsTarget === 'function') {
            try { if (activePanel.ownsTarget(e.target)) return } catch (error) {
              try { console.error('[yunshu-dock] ownsTarget failed:', activePanel.key, error) } catch { /* ignore */ }
            }
          }
          // 旧语音条目只有 ysd-embedded-voice 锚点，实际 Panel 又 portal 到 body。
          // 未改语音插件时，按它独有的 aria-label 认领可见面板，而非放宽所有外部点击。
          const className = activePanel?.node?.props?.className
          if (typeof className === 'string' && className.split(/\s+/).includes('ysd-embedded-voice')
            && e.target?.closest?.('section.ys-plugin.ys-panel[aria-label="云舒语音"]')) return
          close(false)
        }
        document.addEventListener('mousedown', onDown)
        return () => document.removeEventListener('mousedown', onDown)
      }, [open, close])

      const grouped = React.useMemo(() => {
        const map = new Map(GROUPS.map(g => [g.id, []]))
        for (const r of rows) {
          if (!map.has(r.group)) map.set(r.group, [])
          map.get(r.group).push(r)
        }
        return map
      }, [rows])

      // 当前层可选项（根层是分组，子层是条目）
      const items = React.useMemo(() => {
        if (level) {
          const list = (grouped.get(level) || []).filter(r => !r.hidden)
          return list.map(r => ({ kind: 'entry', key: r.group + '/' + r.id, row: r }))
        }
        const panels = (grouped.get('panel') || []).filter(row => !row.hidden)
        const rank = row => ({'云舒 Bot':0,'任务台':0,'记忆':1,'语音':2,'人格':3}[row.label] ?? 4)
        const direct = panels.sort((a,b) => rank(a) - rank(b)).map(row => ({kind:'entry', key:row.group + '/' + row.id, row}))
        return direct
      }, [level, grouped])

      const activate = React.useCallback((it, viaModuleBar = false) => {
        if (!it) return
        if (it.kind === 'group') { setLevel(it.group.id); setCursor(0); return }
        const row = it.row
        if (row.disabled) return
        lastModule.current=it.key
        // 带 render() 的条目：在抽屉内就地渲染面板，不执行 run、不关抽屉。
        // 这是「输入框左边只留一个按钮」的落地点——其余插件把面板搬进这里。
        if (typeof row.render === 'function') {
          // Replacing a sibling discards the outgoing panel's own child route.
          childBack.current=null
          setChildTitle('')
          try {
            const node = row.render({ sessionId, locked:props.locked, registerBack, registerTaskHeader,
              returnToChat:row.id==='united-board'?chatHandoff():undefined, insertDraft:row.id==='yunshuVoice'?bindDraftInsert():undefined, close: () => setPanel(null) })
            setPanel({ key: it.key, label: row.label || row.id, node, ownsTarget: row.ownsTarget, viaModuleBar })
            return
          } catch (error) {
            try { console.error('[yunshu-dock] panel render failed:', it.key, error) } catch { /* ignore */ }
            setPanel({ key: it.key, label: row.label || row.id, viaModuleBar,
              node: h('div', { className: 'ysd-empty', role: 'alert' }, '面板出错，请返回后重试') })
            return
          }
        }
        try { row.run?.() } catch { /* 条目自己出错不连累抽屉 */ }
        close()
      }, [close, sessionId,registerBack,registerTaskHeader,props.locked,chatHandoff,bindDraftInsert])

      const onPanelKey = (e) => {
        if (e.defaultPrevented || e.isComposing || e.nativeEvent?.isComposing) return
        if (e.key === 'Escape') { e.preventDefault(); close(); return }
        if (e.key === 'Tab') {
          const nodes = [...(panelRef.current?.querySelectorAll('button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),summary,a[href],[tabindex="0"]') || [])]
            .filter(el => {
              if (el.tabIndex < 0 || !el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') return false
              // Chromium can return layout rects for closed-details descendants.
              for (let parent = el.parentElement; parent && parent !== panelRef.current; parent = parent.parentElement) {
                if (parent.tagName === 'DETAILS' && !parent.open && !parent.querySelector(':scope > summary')?.contains(el)) return false
              }
              return true
            })
          if (!nodes.length) return
          const first = nodes[0], last = nodes[nodes.length - 1]
          if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
          else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
          return
        }
        // Native form controls and summaries own their keys. Do not reopen a
        // stale menu item when Enter bubbles out of the active child panel.
        if (panel || e.target?.closest?.('input,textarea,select,summary,[contenteditable="true"]')) return
        const choices = [...(panelRef.current?.querySelectorAll('.ysd-body button.ysd-item:not(:disabled)') || [])]
        const selected = choices.indexOf(document.activeElement)
        if (e.key === 'Backspace' && level) { e.preventDefault(); setLevel(null); setCursor(0); return }
        if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key) && choices.length && selected >= 0) {
          e.preventDefault()
          const next = Math.max(0, Math.min((selected < 0 ? 0 : selected) + (['ArrowDown', 'ArrowRight'].includes(e.key) ? 1 : -1), choices.length - 1))
          choices[next]?.focus(); setCursor(next); return
        }
        if (e.key === 'Enter' && !e.target?.closest?.('button')) { e.preventDefault(); activate(items[cursor]) }
      }


      const disabled = false

      const home = !panel && !level && !featurePage
      const botHome = panel?.key==='panel/united-board'&&!childTitle&&!featurePage
      const diagnostics = level === 'status' && !panel
      const title = featurePage ? '功能开关' : childTitle ||
        panel?.label ||
        (diagnostics ? '运行诊断' : GROUPS.find(g => g.id === level)?.label) || '云舒'
      const modules = items.filter(it => it.kind === 'entry' && prefs?.[moduleKey[it.row?.label]]!==false)
      const botModule=React.useMemo(()=>{
        const row = rows.find(r=>r.group==='panel'&&r.id==='united-board'&&!r.hidden&&!r.disabled)
        return row&&{kind:'entry',key:'panel/united-board',row}
      },[rows])
      const showBotHome=Boolean(sessionId&&prefs?.master===true&&prefs.tasks!==false&&typeof botModule?.row.render==='function')
      const openDock = React.useCallback(() => {
        window.clearTimeout(closeTimer.current)
        setClosing(false); setLevel(null); setCursor(0); setOpen(true)
        if(showBotHome) activate(botModule)
      },[activate,botModule,showBotHome])
      React.useEffect(() => {
        const onKey = e => {
          if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || String(e.key).toLowerCase() !== 'y') return
          e.preventDefault()
          if(open) close(); else openDock()
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [open, close, openDock])
      const isPeer=key=>['memory','voice','persona','media'].includes(key)
      const workbench=Boolean(panel&&!featurePage&&(scene==='tasks'||isPeer(scene)))
      const peerModules=!featurePage&&panel&&(isPeer(scene)||(scene==='tasks'&&(!childTitle||childTitle==='任务台')))
        ?modules.filter(it=>isPeer(moduleKey[it.row.label])&&!it.row.disabled&&typeof it.row.render==='function'):[]
      // Individual settings are registered by their owners. The dock never imports a settings view.
      const extraGroups = GROUPS.flatMap(group => {
        if (group.id==='panel'||group.id==='status') return []
        const visible=(grouped.get(group.id)||[]).filter(row=>!row.hidden&&!row.disabled)
        if (group.id==='more') return visible.map(row=>({kind:'entry',key:group.id+'/'+row.id,row}))
        return visible.length?[{kind:'group',key:group.id,group}]:[]
      })
      const openDiagnostics = () => { setPanel(null); setLevel('status'); setCursor(0) }
      function back() {
        if (panel && childBack.current) { childBack.current(); return }
        if (showBotHome && (level || (panel && !botHome))) {
          if(panel?.viaModuleBar) returnShortcut.current=panel.key
          setLevel(null)
          activate(botModule)
          return
        }
        if (panel) setPanel(null)
        else setLevel(null)
        setCursor(0)
      }
      function moduleButton(it) {
        const row = it.row
        return h('button', { key: it.key, type: 'button', className: 'ysd-item', disabled: !!row.disabled,
          'aria-label': row.label || row.id, 'data-primary':row.id==='united-board', 'data-dock-key':it.key, onClick: () => activate(it) },
          h('span',{className:'ys-workbench-glyph'},h(DockGlyph, { name: row.label })), h('span', null, row.label || row.id),
          row.id==='united-board'&&h(ChevronIcon,{}))
      }
      const check = panel && window.__yunshuHealth?.snapshot().find(row => row.visibleInDock && row.label === panel.label && row.state === 'warn')
      const panelNode = open ? h('div', { className: 'ysd-panel', 'data-scene': scene, 'data-workbench':workbench||undefined, 'data-closing': closing ? '1' : '0',
        ref: panelRef, role: 'dialog', 'aria-label': '云舒工作台', onKeyDown: onPanelKey },
        h('header', { className: 'ysd-head' },
          home || botHome ? h('span', { className: 'dock-mark', 'aria-hidden': true }, h(TicketMark)) :
            h('button', { type: 'button', className: 'ysq-icon dock-back', title: '返回', 'aria-label': '返回', onClick: back }, h(ChevronIcon, { dir: 'left' })),
          h('h2', { className: 'ysd-title', tabIndex:-1, 'aria-hidden':!featurePage&&(scene==='memory'||!!childTitle)||undefined }, title),
          h('div', { className: 'dock-tools' },
             scene==='tasks'&&taskHeader,
             !workbench&&prefs?.master!==false&&h(MusicButton,{closing}), !workbench&&prefs?.master!==false&&prefs?.voice!==false&&h(QuickVoiceControls,{sessionId}),
             h(DockMore, { groups: prefs?.master===false?[]:extraGroups, activate, openDiagnostics, openFeatures:()=>{setPanel(null);setLevel('features');setCursor(0)} }),
             workbench&&h('button',{type:'button',className:'ysq-icon','aria-label':'关闭云舒',onClick:()=>close()},'×'))),
        home ? h('nav',{className:'ysd-body dock-modules','aria-label':'云舒模块'},
          modules.length ? modules.map(moduleButton) : h('button',{type:'button',className:'ysd-item',onClick:()=>setLevel('features')},'查看功能开关')) :
        h('div', { className: 'ysd-pbody', key: panel?.key || level },
          check && h('button', { className: 'dock-warning', type: 'button', onClick: openDiagnostics }, check.reason),
          featurePage ? h(FeatureSettings,{state:control}) : panel ? h(getPanelErrorBoundary(), { key: panel.key, panelId: panel.key }, panel.node) :
          diagnostics ? h(Diagnostics, { extraEntries: (grouped.get('status') || []).filter(row => !row.hidden), activate }) :
          h('nav', { className: 'dock-list', 'aria-label': title }, modules.length ? modules.map(moduleButton) : h('span', null, '暂无可用操作'))),
         peerModules.length>0&&h('nav',{className:'dock-peer-nav','aria-label':'切换云舒模块'},peerModules.map(it=>{
           const current=panel.key===it.key, label=it.row.label
           return h('button',{type:'button',key:it.key,'data-dock-key':it.key,'aria-current':current?'page':undefined,
             onClick:()=>{if(!current)activate(it,true)}},label)
         })))
        : null

      const portal = open && typeof document !== 'undefined' ? ReactDOM.createPortal(h('div', { className: 'ysd-portal ysd-wrap', 'data-yunshu-theme': 'integrated' },
        h('div', { className: 'ysd-backdrop', onMouseDown: () => close(false), 'aria-hidden': true }), panelNode), document.body) : null
      return h('div', { className: 'ysd-wrap', ref: rootRef },
        portal,

        h('button', {
          type: 'button', className: 'ysd-btn', ref: btnRef,
          disabled,
          'aria-expanded': open,
          'aria-haspopup': 'dialog',
          title: '云舒', 'aria-label': '云舒',
          onClick: () => { if (open) close(); else openDock() },
        },
          h(CloudIcon),
          h('span', null, '云舒')),h(FeatureSwitch,{id:'master',state:control,compact:true}))
    }

    /* ------------------------------------------------------------------ *
     * 挂载
     * ------------------------------------------------------------------ */

    let styleEl = null
    function ensureStyle() {
      if (styleEl && styleEl.isConnected) return styleEl
      styleEl = document.createElement('style')
      styleEl.textContent = CSS
      document.head.append(styleEl)
      return styleEl
    }

    return {
      inject: ['slots', 'remote', 'conversation', 'sessions'],
      async apply(ctx) {
        const slots = ctx.slots
        observing = true
        ensureStyle()
        const dispose = slots.inject('conversation.input.left', () => slots.register({
          name: 'conversation.input.left',
          id: 'yunshu-dock',
          order: 100,
          label: () => '云舒',
          inject: sessionId => ({
            focusOriginalDraft: () => {
              const scope = ctx.sessions?.scope(sessionId)
              const conversation = scope?.get('conversation')
              if (!scope || !conversation) return false
              try {
                // A closing or replaced session may no longer have a retained input scope.
                const input = conversation.input?.for(scope)
                if (typeof input?.focus !== 'function') return false
                input.focus()
                return true
              } catch { return false }
            },
          }),
        }, DockEntry))
        ctx.effect?.(() => () => {
          stopObserving()
          try { dispose?.() } catch { /* ignore */ }
          try { styleEl?.remove() } catch { /* ignore */ }
          styleEl = null
          // 仅卸载自己发布的 API，避免旧实例清理抹掉新实例。
          if (window.__yunshuDock === dockApi) {
            try { delete window.__yunshuDock } catch { /* ignore */ }
          }
        })
        // System preferences and global diagnostics have no dependency on a feature panel.
        if(ctx.remote) await mountControls(ctx,require('zod').z)
      },
    }
  },
  })
  } catch (error) {
    const message = String(error && error.message)
    if (!/duplicate factory registration for ["']@yunshu\/dsh-dock["']/.test(message)) throw error
    // 可见痕迹：出现这条就说明 bundle 被重复执行（HMR invalidate 或 arrive 回退）。
    // 必须能在 console 看到 —— 静默吞会把崩溃藏成「entry 未激活」那种无声失败。
    try { console.warn('[yunshu-dock] duplicate registration ignored:', message) } catch { /* ignore */ }
  }
}

window.__ModuleLoader__.load({id:"@yunshu/dsh-desktop/internal-memory",factory:require=>{
const React=require("react");const ReactDOM=require("react-dom");const {z}=require("zod");
// One source of truth for both Host and browser Remote descriptions.
function remoteSpec(namespace, z, createTypertRemoteInfo) {
  // z.json() validates correctly but its parsed record strips __proto__ keys.
  // Preserve arbitrary user JSON as data after validation, including backups.
  const json = z.custom(value => z.json().safeParse(value).success, { message: 'Invalid JSON' });
  const codec = (type, schema, jsonSchema) => ({ mode: 'strict', typeSymbol: '@yunshu/' + namespace + '#' + type, create: () => schema, jsonSchema });
  const parameter = (name, schema, jsonSchema, extras = {}) => {
    const c = codec(name, schema, jsonSchema);
    if (extras.source === 'lookup') c.typeSymbol = '@deepseek-ai/dsh-session/types#SessionId';
    return { name, source: 'json', codec: c, strictCodec: c, ...extras };
  };
  return createTypertRemoteInfo({
    package: ({ yunshuMemory: '@yunshu/dsh-memory', yunshuVoice: '@yunshu/dsh-voice', yunshuPersona: '@yunshu/dsh-persona' })[namespace],
    methods: { [namespace + '/request']: {
      service: namespace, description: 'User-owned Yunshu plugin operation', invocation: { kind: 'direct' },
      parameters: [
        parameter('agent', z.string(), { type: 'string' }, { wire: 'agentId', source: 'lookup', lookup: 'agent' }),
        parameter('action', z.string(), { type: 'string' }),
        parameter('payload', json, {}),
      ],
      cancellation: { parameter: 'signal' },
      result: codec('result', json, {}),
      sourceLocation: { file: 'packages/shared/remote-spec.mjs', line: 1, column: 1 },
    } },
  }, z);
}

const entryChipStyles = ".ys-plugin button.ysu-chip{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 20%,transparent));background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1;white-space:nowrap;cursor:pointer;transition:background .15s ease}.ys-plugin button.ysu-chip:hover{background:var(--dsw-alias-bg-layer-2,color-mix(in srgb,currentColor 10%,transparent))}.ys-plugin button.ysu-chip:disabled{opacity:.45;cursor:default}.ys-plugin button.ysu-chip svg{width:14px;height:14px;flex:0 0 auto;opacity:.85}.ys-plugin .ysu-chip-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary,#888);flex:0 0 auto}.ys-plugin .ysu-chip-dot[data-s=\"ok\"]{background:var(--dsw-alias-state-success-primary,#2e6b53)}.ys-plugin .ysu-chip-dot[data-s=\"work\"]{background:var(--dsw-alias-brand-primary,#356e75)}.ys-plugin .ysu-chip-dot[data-s=\"late\"]{background:var(--dsw-alias-state-error-primary,#9a4a4e)}";
const styles = '.ys-plugin{position:relative;display:inline-flex;color:inherit;font:inherit}.ys-plugin button,.ys-plugin input,.ys-plugin textarea,.ys-plugin select{font:inherit;color:inherit}.ys-plugin button{padding:6px 10px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:9px;background:transparent;cursor:pointer}.ys-plugin button:hover{background:color-mix(in srgb,currentColor 8%,transparent)}.ys-plugin button:disabled{opacity:.45;cursor:default}.ys-panel{position:absolute;bottom:calc(100% + 10px);left:0;z-index:40;width:min(520px,80vw);max-height:65vh;overflow:auto;padding:16px;border:1px solid color-mix(in srgb,currentColor 22%,transparent);border-radius:14px;background:Canvas;color:CanvasText;box-shadow:0 12px 36px #0003;display:grid;gap:10px}.ys-panel h3{font-size:15px;margin:0}.ys-panel small{opacity:.72}.ys-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.ys-panel textarea,.ys-panel input,.ys-panel select{box-sizing:border-box;border:1px solid color-mix(in srgb,currentColor 22%,transparent);border-radius:8px;padding:8px;background:transparent}.ys-panel textarea{width:100%;min-height:72px}.ys-card{padding:10px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:10px;display:grid;gap:7px}.ys-card p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}.ys-error{color:#b74435;white-space:pre-wrap}.ys-muted{opacity:.6}.ys-primary{font-weight:600}.ys-panel :focus-visible{outline:2px solid #687cf6;outline-offset:2px}' + ".ys-plugin select,\n.ys-panel select,\n.ys-plugin select option,\n.ys-panel select option,\n.ys-plugin select optgroup,\n.ys-panel select optgroup {\n  background-color: Canvas;\n  color: CanvasText;\n}\n\n.ys-plugin select:disabled,\n.ys-panel select:disabled,\n.ys-plugin select option:disabled,\n.ys-panel select option:disabled,\n.ys-plugin select optgroup:disabled,\n.ys-panel select optgroup:disabled {\n  color: GrayText;\n}\n" + entryChipStyles;

function Panel({ anchor, label, onClose, children }) {
  const ref = React.useRef(null), [position, setPosition] = React.useState(null);
  React.useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.current?.getBoundingClientRect(); if (!rect) return;
      const width = Math.min(540, window.innerWidth - 32), height = Math.min(600, Math.max(160, rect.top - 80), window.innerHeight - 96);
      setPosition({ position: 'fixed', left: Math.max(16, Math.min(rect.left, window.innerWidth - width - 16)), bottom: Math.max(16, window.innerHeight - rect.top + 10), width, maxHeight: height, boxSizing: 'border-box', zIndex: 900, fontFamily: 'inherit', fontSize: 13, background: 'var(--dsw-alias-bg-base, Canvas)', color: 'var(--dsw-alias-label-primary, CanvasText)' });
    };
    place(); window.addEventListener('resize', place); window.addEventListener('scroll', place, true);
    const key = event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } };
    const outside = event => { if (!ref.current?.contains(event.target) && !anchor.current?.contains(event.target)) onClose(); };
    document.addEventListener('keydown', key); document.addEventListener('pointerdown', outside);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); document.removeEventListener('keydown', key); document.removeEventListener('pointerdown', outside); };
  }, []);
  return ReactDOM.createPortal(React.createElement('section', { ref, className: 'ys-plugin ys-panel', role: 'region', 'aria-label': label, style: position ?? { visibility: 'hidden' } }, children), document.body);
}
async function mountClient(ctx, namespace, info, View, React) {
  const disposeRemote = await ctx.remote.$mount(info);
  let ui;
  try {
    ui = ctx.inject(['remote.' + namespace, 'slots'], inner => {
      const style = document.createElement('style'); style.textContent = styles; document.head.append(style);
      inner.effect(() => () => style.remove());
      const call = async (sessionId, action, payload = {}, signal) => {
        const result = await inner.remote[namespace].request(sessionId, action, payload, signal);
        if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code, details: result.error.details });
        return result.value;
      };
      // 收进 dock 抽屉（embedded：只画面板、不画按钮）。dock 可能晚于本 bundle apply，先排队。
      const __dysEntry = { group: 'panel', id: namespace, label: ({ yunshuMemory: '记忆', yunshuPersona: '人格', yunshuVoice: '语音' })[namespace] || namespace, status: () => window.__yunshuHealth?.get(({ yunshuMemory: 'memory', yunshuPersona: 'persona', yunshuVoice: 'voice' })[namespace])?.state ?? 'unknown', describe: () => window.__yunshuHealth?.describe(({ yunshuMemory: 'memory', yunshuPersona: 'persona', yunshuVoice: 'voice' })[namespace]) ?? '健康状态未接通', render: dockProps => React.createElement(View, { sessionId: dockProps.sessionId, call, embedded: true }) };
      if (window.__yunshuDock?.register) { window.__yunshuDock.register(__dysEntry); } else { (window.__yunshuDockQueue = window.__yunshuDockQueue || []).push(__dysEntry); }
    });
    await ui;
  } catch (error) { await ui?.dispose(); await disposeRemote(); throw error; }
  return async () => { await ui.dispose(); await disposeRemote(); };
}

// Lossless JSON drafts: numeric input stays text until validation at Save.
// Objects/arrays retain their shape, unknown fields and explicit nulls.
function profileDraft(value) {
  if (value === null) return { type: 'null', text: '' };
  if (Array.isArray(value)) return { type: 'array', children: value.map(v => ({ key: '', value: profileDraft(v) })) };
  if (typeof value === 'object') return { type: 'object', children: Object.entries(value).map(([key, v]) => ({ key, value: profileDraft(v) })) };
  return { type: typeof value, text: String(value) };
}
function profileValue(draft) {
  switch (draft.type) {
    case 'string': return draft.text;
    case 'null': return null;
    case 'boolean': if (!['true','false'].includes(draft.text)) throw new Error('开关值无效'); return draft.text === 'true';
    case 'number': {
      if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(draft.text) || !Number.isFinite(Number(draft.text))) throw new Error('请输入有效数字');
      return Number(draft.text);
    }
    case 'array': return draft.children.map(row => profileValue(row.value));
    case 'object': {
      const keys = draft.children.map(row => row.key);
      if (new Set(keys).size !== keys.length) throw new Error('字段名重复');
      return Object.fromEntries(draft.children.map(row => [row.key, profileValue(row.value)]));
    }
    default: throw new Error('字段类型无效');
  }
}
function emptyProfileField(type) {
  return ['object','array'].includes(type) ? { type, children: [] } : { type, text: type === 'number' ? '0' : type === 'boolean' ? 'false' : '' };
}

function EvidenceView({ sessionId, call }) {
  const h=React.createElement,life=React.useRef(null);
  const [open,setOpen]=React.useState(false),[sources,setSources]=React.useState([]),[rows,setRows]=React.useState([]),[error,setError]=React.useState(''),[busy,setBusy]=React.useState(false),[raw,setRaw]=React.useState('');
  const blank=()=>({subject:'',predicate:'',value:'',modality:'text',source_mode:'user_report',source_id:'',quote:''});
  const [draft,setDraft]=React.useState(blank),[editing,setEditing]=React.useState(null);
  const refresh=async signal=>{const [s,r]=await Promise.all([call(sessionId,'sources',{},signal),call(sessionId,'observations',{},signal)]);if(!signal.aborted){setSources(s);setRows(r);}};
  React.useEffect(()=>{const abort=new AbortController();life.current=abort;setSources([]);setRows([]);setError('');setBusy(false);setRaw('');setDraft(blank());setEditing(null);if(open&&sessionId)refresh(abort.signal).catch(e=>{if(!abort.signal.aborted)setError(e.message);});return()=>abort.abort();},[open,sessionId]);
  const run=async action=>{const signal=life.current.signal;setBusy(true);setError('');try{await action(signal);if(!signal.aborted)await refresh(signal);}catch(e){if(!signal.aborted)setError(e.message);}finally{if(!signal.aborted)setBusy(false);}};
  const button=(name,action,disabled=false)=>h('button',{type:'button',onClick:action,disabled:busy||disabled},name);
  const input=(label,key,max=300)=>h('input',{'aria-label':label,placeholder:label,maxLength:max,value:draft[key],onChange:e=>setDraft({...draft,[key]:e.target.value}),disabled:!!editing&&['subject','predicate'].includes(key)});
  const viewSource=id=>run(async signal=>{const source=await call(sessionId,'source-read',{id},signal);if(signal.aborted)return;if(!source)throw new Error('原始记录已撤回或不存在');const texts=source.payload.parts.filter(p=>p.type==='text').map(p=>p.text).join('\n');setRaw(JSON.stringify(source.payload,null,2));setDraft(d=>({...d,source_id:id,quote:texts.slice(0,4000),source_mode:source.role==='user'?'user_report':'model_inference'}));});
  const stateLabel={proposed:'待确认',confirmed:'已确认',superseded:'已更正',withdrawn:'已撤回'};
  return h('details',{open,onToggle:e=>setOpen(e.currentTarget.open)},h('summary',null,'原始记录与观察'),open&&h(React.Fragment,null,
    error&&h('div',{role:'alert',className:'ys-error'},error),button('刷新记录',()=>run(async()=>{})),
    h('h3',null,'原始记录'),sources.length===0&&h('small',null,'暂无原始记录'),
    ...sources.slice(0,20).map(s=>h('article',{className:'ys-card',key:s.id},h('small',null,(s.role==='user'?'我':'回复')+' · '+s.captured_at),h('div',{className:'ys-row'},button('查看原话',()=>viewSource(s.id)),button('撤回来源',()=>{if(confirm('撤回此来源及关联记忆？保留历史和对话。'))void run(async signal=>{await call(sessionId,'source-withdraw',{id:s.id},signal);if(!signal.aborted){setRaw('');setDraft(blank());setEditing(null);}});})) )),
    sources.length>20&&h('small',null,'显示最近20条'),raw&&h('textarea',{'aria-label':'原始记录详情',value:raw,readOnly:true}),raw&&h('small',null,'附件：已接收内容与引用；外部文件未保存'),
    h('h3',null,'观察'),rows.length===0&&h('small',null,'暂无观察'),
    ...rows.map(row=>h('article',{className:'ys-card',key:row.id,'data-observation':row.id},h('small',null,stateLabel[row.state]+' · '+(row.source_mode==='user_report'?'用户口述':'推断')),h('p',null,row.subject+' · '+row.predicate+'：'+row.value),h('small',null,'依据：'+row.quote),
      h('div',{className:'ys-row'},button('查看依据',()=>viewSource(row.source_id)),row.state==='proposed'&&button('确认观察',()=>run(signal=>call(sessionId,'observation-accept',{id:row.id,version:row.version},signal))),row.state==='proposed'&&button('拒绝观察',()=>run(signal=>call(sessionId,'observation-reject',{id:row.id,version:row.version},signal))),row.state==='confirmed'&&button('更正观察',()=>{setEditing({id:row.id,version:row.version});setDraft({subject:row.subject,predicate:row.predicate,value:row.value,modality:row.modality,source_mode:row.source_mode,source_id:row.source_id,quote:row.quote});}),['confirmed','proposed'].includes(row.state)&&button('撤回观察',()=>{if(confirm('撤回这条观察？'))void run(signal=>call(sessionId,'observation-withdraw',{id:row.id,version:row.version},signal));})))),
    h('h3',null,editing?'更正记录':'记录观察'),h('small',null,'选择原话，填写观察'),
    input('观察对象','subject'),input('观察属性','predicate',200),input('观察内容','value',4000),
    h('select',{'aria-label':'观察模态',value:draft.modality,onChange:e=>setDraft({...draft,modality:e.target.value})},...Object.entries({text:'文字',image:'图像',audio:'声音',taste:'味道',smell:'气味',touch:'触感',tool:'工具'}).map(([v,label])=>h('option',{key:v,value:v},label))),
    h('select',{'aria-label':'依据类型',value:draft.source_mode,onChange:e=>setDraft({...draft,source_mode:e.target.value})},h('option',{value:'user_report'},'用户口述'),h('option',{value:'model_inference'},'推断')),
    h('textarea',{'aria-label':'观察依据',value:draft.quote,maxLength:4000,onChange:e=>setDraft({...draft,quote:e.target.value})}),
    h('div',{className:'ys-row'},button(editing?'确认更正':'确认记录',()=>run(async signal=>{await call(sessionId,editing?'observation-correct':'observation-add',{...(editing??{}),observation:draft,confirmed:true},signal);if(!signal.aborted){setEditing(null);setDraft(blank());}}),!draft.source_id||!draft.subject.trim()||!draft.predicate.trim()||!draft.value.trim()||!draft.quote.trim()),button('清空观察',()=>{setEditing(null);setDraft(blank());}))
  ));
}

function createUnifiedHub() {
  const providers = new Map(), listeners = new Set();
  let snapshot = { owner: null, sections: [] }, epoch = 0;
  const publish = () => {
    const rows = [...providers.values()].sort((a, b) => (a.id === 'yunshuPersona' ? -1 : b.id === 'yunshuPersona' ? 1 : a.id.localeCompare(b.id)));
    const order = ['memory', 'persona', 'media', 'yunshu-workspace-services'];
    snapshot = { owner: rows[0]?.id ?? null, sections: rows.flatMap(row => row.sections.map(section => ({ ...section, provider: row.id, call: row.call, epoch: row.epoch }))).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)) };
    for (const listener of listeners) listener(snapshot);
  };
  return {
    snapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    register(id, sections, call) {
      const token = Symbol(id); providers.set(id, { id, sections, call, token, epoch: ++epoch }); publish();
      return () => { if (providers.get(id)?.token === token) { providers.delete(id); publish(); } };
    },
  };
}
function getUnifiedHub() {
  const key = Symbol.for('@yunshu/unified-panel/v1');
  return globalThis[key] ??= createUnifiedHub();
}
function EmbeddedPanel({ label, children }) {
  return React.createElement('section',{role:'region','aria-label':label,className:'ysq-module'},
    children);
}
function UnifiedView({ sessionId, providerId, hub, onActiveChange }) {
  const h = React.createElement, anchor = React.useRef(null);
  const [snapshot, setSnapshot] = React.useState(hub.snapshot()), [open, setOpen] = React.useState(false), [tab, setTab] = React.useState('memory');
  React.useEffect(() => { const off = hub.subscribe(setSnapshot); setSnapshot(hub.snapshot()); return off; }, [hub]);
  const owned = snapshot.owner === providerId, tabs = snapshot.sections;
  const selected = tabs.find(row => row.id === tab) ?? tabs[0];
  React.useEffect(() => { if (!owned) setOpen(false); }, [owned]);
  React.useEffect(() => { setOpen(false); setTab('memory'); }, [sessionId]);
  React.useEffect(() => { if (!owned) return; onActiveChange?.(open); return () => onActiveChange?.(false); }, [open, owned]);
  if (!owned) return null;
  const tabId = id => 'yunshu-' + providerId + '-tab-' + id, contentId = 'yunshu-' + providerId + '-content';
  const move = (event, index) => {
    const n = tabs.length; let next;
    if (event.key === 'ArrowRight') next = (index + 1) % n;
    else if (event.key === 'ArrowLeft') next = (index + n - 1) % n;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = n - 1;
    else return;
    event.preventDefault(); const id = tabs[next].id; setTab(id); document.getElementById(tabId(id))?.focus();
  };
  return h('div', { className: 'ys-plugin', ref: anchor },
    h('button', { type: 'button', className: 'ysu-chip', disabled: !sessionId, onClick: () => setOpen(value => !value), 'aria-expanded': open, 'aria-label': sessionId ? '云舒：会话已连接' : '云舒：未连接', title: sessionId ? '云舒：会话已连接' : '云舒：未连接', 'data-yunshu-entry': true },
      h('span', { className: 'ysu-chip-dot', 'data-s': sessionId ? 'ok' : 'idle', 'aria-hidden': true }),
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': true },
        h('path', { d: 'M7 18h10a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.1 9 4.5 4.5 0 0 0 7 18Z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' })),
      h('span', null, '云舒')),
    open && h(Panel, { anchor, label: '云舒', onClose: () => setOpen(false) },
      h('div', { className: 'ys-row', style: { justifyContent: 'space-between' } }, h('h3', null, '云舒'), h('button', { type: 'button', onClick: () => setOpen(false) }, '关闭')),
      h('div', { role: 'tablist', 'aria-label': '云舒功能', className: 'ys-row', style: { borderBottom: '1px solid color-mix(in srgb,currentColor 18%,transparent)', paddingBottom: 8 } },
        ...tabs.map((row, index) => h('button', { key: row.id, id: tabId(row.id), type: 'button', role: 'tab', 'aria-selected': row.id === selected?.id, 'aria-controls': contentId, tabIndex: row.id === selected?.id ? 0 : -1, onClick: () => setTab(row.id), onKeyDown: event => move(event, index), style: row.id === selected?.id ? { fontWeight: 600, background: 'color-mix(in srgb,currentColor 9%,transparent)' } : undefined }, row.label))),
      selected && h('div', { role: 'tabpanel', id: contentId, 'aria-labelledby': tabId(selected.id), style: { minWidth: 0 } },
        h(selected.View, { key: selected.id + ':' + sessionId + ':' + selected.epoch, sessionId, call: selected.call, embedded: true }))));
}
async function mountUnifiedClient(ctx, namespace, info, sections, React) {
  const disposeRemote = await ctx.remote.$mount(info), hub = getUnifiedHub(); let ui;
  try {
    ui = ctx.inject(['remote.' + namespace, 'slots'], inner => {
      const style = document.createElement('style'); style.textContent = styles; document.head.append(style);
      inner.effect(() => () => style.remove());
      const call = async (sessionId, action, payload = {}, signal) => {
        const result = await inner.remote[namespace].request(sessionId, action, payload, signal);
        if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code, details: result.error.details });
        return result.value;
      };
      const unregister = hub.register(namespace, sections, call); inner.effect(() => unregister);
      // UnifiedView 不能直接塞抽屉：它的面板由内部 open 状态控制，且非 hub owner 会 return null。
      // 改成把它手里的每个 section 摊成一个 dock 面板，直接渲染 section.View(embedded)。
      ownDockEntries(inner, sections.map(__dysSection => ({ group: __dysSection.group ?? 'panel', id: __dysSection.group === 'more' ? __dysSection.id : namespace + '/' + __dysSection.id, label: __dysSection.label, status: () => window.__yunshuHealth?.get(__dysSection.id)?.state ?? 'unknown', describe: () => window.__yunshuHealth?.describe(__dysSection.id) ?? '健康状态未接通', render: dockProps => React.createElement(__dysSection.View, { sessionId: dockProps.sessionId, call, embedded: true, registerBack: dockProps.registerBack }) })));
    });
    await ui;
  } catch (error) { await ui?.dispose(); await disposeRemote(); throw error; }
  return async () => { await ui.dispose(); await disposeRemote(); };
}

// Templates stay in the editor until the user saves them.
const CORE_TEMPLATES = Object.freeze([
  Object.freeze({ id: 'language', label: '交流语言', content: '默认用中文交流，专业术语附简短说明。' }),
  Object.freeze({ id: 'reply', label: '回复方式', content: '先给结论，再列操作步骤；回答简洁直接。' }),
  Object.freeze({ id: 'collaboration', label: '协作偏好', content: '修改前保留已有内容，完成后说明结果和未完成项。' }),
]);
function profileTemplate() {
  return { identity: { 称呼: '', 职业: '', 所在地: '' }, preferences: { 交流语言: '中文', 回复方式: '先给结论，再给步骤', 篇幅: '简洁' }, personality: { 协作方式: '', 需要避免: '' }, current_state: { 当前项目: '', 近期目标: '' }, notes: [] };
}
function hasProfileContent(value) {
  if (value === null || value === undefined || value === '') return false;
  return typeof value === 'object' ? Object.values(value).some(hasProfileContent) : true;
}
function supplementProfile(value, template = profileTemplate()) {
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!object(value) || !object(template)) return structuredClone(value);
  const result = structuredClone(value);
  for (const [key, item] of Object.entries(template)) {
    const next = Object.hasOwn(value, key) ? supplementProfile(value[key], item) : structuredClone(item);
    Object.defineProperty(result, key, { value: next, enumerable: true, writable: true, configurable: true });
  }
  return result;
}

function MemoryView({ sessionId, call, onActiveChange, embedded = false, registerBack }) {
  const anchor = React.useRef(null);
  const h = React.createElement, [open, setOpen] = React.useState(embedded), [snapshot, setSnapshot] = React.useState(null);
  const data=snapshot?.sessionId===sessionId?snapshot?.value:null;
  const setData=value=>setSnapshot(value?{sessionId,value}:null);
  const [error, setError] = React.useState(''), [busy, setBusy] = React.useState(false), [query, setQuery] = React.useState('');
  const [draft, setDraft] = React.useState({ kind: 'long_term', content: '', version: 0 }), [packet, setPacket] = React.useState('');
  const [search, setSearch] = React.useState(null), [history, setHistory] = React.useState(null);
  const [searchBusy,setSearchBusy]=React.useState(false),searchFlight=React.useRef({epoch:0,controller:null});
  function cancelFlight(){
    const flight=searchFlight.current,previous=flight.controller;
    ++flight.epoch;flight.controller=null;previous?.abort();
  }
  function clearSearch(){cancelFlight();setSearchBusy(false);setSearch(null);}
  // The host may reuse a component while resolving a different project scope in the same chat.
  React.useLayoutEffect(()=>{
    clearSearch();
    setSelection(null);
    setReaderOpen(false);
    setHistory(null);
    setDraft({kind:'long_term',content:'',version:0});
    if(editor.current)editor.current.open=false;
    editTrigger.current=null;
    entry.current=null;
    restore.current=null;
  },[sessionId,data?.scope]);
  const [includeWithdrawn, setIncludeWithdrawn] = React.useState(false), [visibleCount, setVisibleCount] = React.useState(8);
  const [revision,setRevision]=React.useState(0);
  const [exportFormat,setExportFormat]=React.useState('layered-export');
  const life = React.useRef();
  React.useEffect(() => {
    const abort = new AbortController(); life.current = abort;
    setData(null); setError(''); setBusy(false); setPacket(''); clearSearch(); setHistory(null); setQuery(''); setIncludeWithdrawn(false);setSelection(null);setReaderOpen(false);setTab('notes');setAcross(false); setVisibleCount(8); setDraft({ kind: 'long_term', content: '', version: 0 });
    if (open && sessionId) call(sessionId, 'memory-list', {}, abort.signal).then(v => { if (!abort.signal.aborted) setData(v); }).catch(e => { if (!abort.signal.aborted) setError(e.message); });
    return () => {cancelFlight();abort.abort();};
  }, [sessionId, open]);
  React.useEffect(() => { onActiveChange?.(open); return () => onActiveChange?.(false); }, [open]);
  const run = async operation => {
    const signal = life.current.signal; setBusy(true); setError('');
    try { await operation(signal); if (!signal.aborted) { const fresh = await call(sessionId, 'memory-list', {}, signal); if (!signal.aborted) {setData(fresh); setRevision(n=>n+1);} } }
    catch (e) { if (!signal.aborted) setError(e.message); }
    finally { if (!signal.aborted) setBusy(false); }
  };
  const button = (label, action, disabled = false) => h('button', { type: 'button', disabled: busy || disabled, onClick: action }, label);
  const labels = {core:'旧版核心记录',profile:'旧版档案记录',long_term:'笔记'};
  const unverified=r=>r.memoryClass==='unverified'||r.kind==='experience'||['distill-promoted','model-autosave'].includes(r.source?.type);
  const closeout=r=>r.memoryClass==='closeout';
  const label=r=>unverified(r)?'未核验旧记录':closeout(r)?'已复核结案':labels[r.kind]||'笔记';
  const [tab,setTab]=React.useState('notes'), [across,setAcross]=React.useState(false);
  const historical=(data?.records??[]).filter(unverified);
  const usableCount = data?.records?.filter(r => !r.deleted&&!unverified(r)).length ?? 0;
  const sourceLabel = r => ({ user: '手动记录', 'model-proposal': '对话建议', 'model-autosave': '自动整理', import: '导入' }[r?.source?.type] ?? '其他');
  const needle = query.trim().toLowerCase();
  const records = (data?.records ?? []).filter(r => !unverified(r) && (tab==='closeout')===closeout(r) && (includeWithdrawn || !r.deleted) && (!needle ||
    [r.content, sourceLabel(r), label(r)].some(s => s?.toLowerCase().includes(needle))));
  const shown=records.slice(0,visibleCount);
  const searchResults = search && search.sessionId===sessionId && search.scope===data?.scope &&
    search.epoch===searchFlight.current.epoch && search.across===across && search.query===query.trim() ? search.results : null;
  const editor = React.useRef(null), editTrigger=React.useRef(null)
  const searchBox = React.useRef(null)
  const [selection,setSelection]=React.useState(null),[readerOpen,setReaderOpen]=React.useState(false);
  const book=React.useRef(null),readingPane=React.useRef(null),entry=React.useRef(null),restore=React.useRef(null);
  const ownsSelection=readerOpen&&selection?.sessionId===sessionId&&selection.scope===data?.scope;
  const selectedProject=ownsSelection&&selection.group==='project'?records.find(r=>r.id===selection.id):null;
  const selectedMatch=ownsSelection&&selection.group!=='project'?
    searchResults?.[selection.group]?.[selection.index]:null;
  const match=selectedMatch&&(selectedMatch.id??null)===selection.id?selectedMatch:null;
  const detailOpen=Boolean(selectedProject||match);
  const returnToList=React.useCallback(()=>{
    restore.current=entry.current;
    if(editor.current)editor.current.open=false;
    setReaderOpen(false);
    setSelection(null);
    setDraft({kind:'long_term',content:'',version:0});
    setHistory(null);
  },[]);
  React.useLayoutEffect(()=>{
    if(detailOpen){
      const scroller=entry.current?.scroller;
      if(scroller?.isConnected)scroller.scrollTop=0;
      readingPane.current?.focus({preventScroll:true});
      return registerBack?.(returnToList,'记忆');
    }
    const saved=restore.current;
    if(saved){
      restore.current=null;
      const target=saved.button?.isConnected?saved.button:searchBox.current;
      if(saved.scroller?.isConnected)saved.scroller.scrollTop=saved.top;
      target?.focus({preventScroll:true});
    }
  },[detailOpen,selection,registerBack,returnToList]);
  function selectRecord(event,row,group='project',index=0){
    const scroller=book.current?.closest('.ysd-pbody,.ys-panel,[data-memory-scroll]');
    entry.current={button:event.currentTarget,scroller,top:scroller?.scrollTop??0};
    if(editor.current)editor.current.open=false;
    setDraft({kind:'long_term',content:'',version:0});
    setSelection({id:row.id??null,group,index,sessionId,scope:data?.scope});
    setReaderOpen(true);
  }
  const short = (s,n=76) => {const line=String(s??'').trim().replace(/\s+/gu,' ');return line.length>n?line.slice(0,n)+'…':line;};
  function editRecord(event,row) {
    editTrigger.current=event.currentTarget;
    setDraft({id:row.id, kind:row.kind, content:row.content, version:row.version})
    if(editor.current)editor.current.open=true;
  }
  React.useLayoutEffect(()=>{if(draft.id&&editor.current?.open)editor.current.querySelector('textarea')?.focus();},[draft.id]);
  function closeEditor() {
    setDraft({kind:'long_term',content:'',version:0});
    if(editor.current)editor.current.open=false;
    (editTrigger.current?.isConnected?editTrigger.current:editor.current?.querySelector('summary'))?.focus();
    editTrigger.current=null;
  }
  function downloadBackup() {
    return run(async signal=>{
      const result=await call(sessionId,exportFormat,{},signal);
      if(signal.aborted)return;
      const url=URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}));
      const link=document.createElement('a');link.href=url;link.download=exportFormat==='export'?'yunshu-memory.json':'yunshu-memory-backup.json';link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    });
  }
  async function searchMemory() {
    if (!query.trim()) { searchBox.current?.focus(); return }
    const owner=life.current?.signal;
    if(!data||!open||!owner||owner.aborted)return;
    clearSearch();
    const flight=searchFlight.current,ctl=new AbortController();
    const key={epoch:flight.epoch,sessionId,scope:data.scope,query:query.trim(),across};
    flight.controller=ctl;setSearchBusy(true);setError('');
    // Some adapters finish an already-sent request even after abort; the generation also rejects A→B→A replies.
    const current=()=>!owner.aborted&&!ctl.signal.aborted&&flight.epoch===key.epoch;
    try{
      const result=await call(sessionId,'search',{query:key.query,across:key.across},ctl.signal);
      if(current())setSearch({...key,results:result});
    }catch(e){if(current())setError(e.message);}
    finally{if(current()){flight.controller=null;setSearchBusy(false);}}
  }
  function record(row,reading=false) {
    const stamp = row.updated_at || row.updatedAt;
    const showHistory = () => run(async signal => {
      const rows = await call(sessionId,'history',{id:row.id},signal);
      if (!signal.aborted) setHistory({id:row.id,rows});
    });
    const date=stamp&&String(stamp).slice(0,10), title=short(row.content,42);
    return h(reading?'article':'details',reading?{className:'ym-reader',key:row.id,ref:readingPane,tabIndex:-1,'aria-label':'记忆正文'}:{className:'ym-record',key:row.id,'data-record-id':row.id},
      !reading&&h('summary',null,h('span',null,(row.deleted?'已撤回 · ':'')+short(row.content)),
        date&&h('time',{dateTime:date},date),h('span',{className:'ym-leaf','aria-hidden':true},'›')),
      reading&&!registerBack&&h('button',{type:'button',className:'ym-back',onClick:returnToList},'返回列表'),
      reading&&h('header',null,
        h('div',{className:'ym-reader-meta'},h('span',null,row.deleted?'已撤回':closeout(row)?'已复核结案':sourceLabel(row)),date&&h('time',{dateTime:date},date)),
        h('h2',null,title)),
      (!reading||row.content.trim()!==title)&&h('p',{className:'ym-content'},row.content),
      h('small',null,reading?'第 '+row.version+' 版':[sourceLabel(row),'第 '+row.version+' 版',date].filter(Boolean).join(' · ')),
      row.source?.quote&&h('blockquote',null,row.source.quote),
      h('div',{className:'ys-row'},!row.deleted&&!unverified(row)&&!closeout(row)&&button('编辑',event=>editRecord(event,row)),
        button('版本历史',showHistory),
        !row.deleted&&button('撤回',()=>{if(confirm('撤回这条记忆并保留历史？'))void run(async signal=>{
          await call(sessionId,'withdraw',{id:row.id,version:row.version},signal);if(!signal.aborted){
             if(reading&&(searchResults||!includeWithdrawn))returnToList();
             else setHistory(null);
             clearSearch();
           }
        });})),
      history?.id===row.id&&h('section',{'aria-label':'记忆版本历史'},history.rows.length?
        history.rows.map(v=>h('div',{key:v.seq},h('small',null,[
          '第 '+v.after.version+' 版',({withdraw:'已撤回',undo:'恢复',create:'新建',update:'编辑'})[v.operation]||'保存',v.time?.slice(0,10)].filter(Boolean).join(' · ')),h('p',{className:'ym-content'},v.after.content))):
        h('p',null,'暂无版本记录。')));
  }
  const groups = [['notes','笔记与结案'],['conversations','对话记录'],['observations','已确认的观察'],['personal','个人档案']];
  function searchTitle(row,key){
    const value=row.content??row.value??row.quote??'';
    return [row.key||row.subject,row.predicate,typeof value==='object'?'':short(value,42)].filter(Boolean).join(' · ')||
      groups.find(([id])=>key===id)?.[1]||'记忆记录';
  }
  function readMatch(row,key){
    const local=key==='notes'&&row.sameProject===true?data?.records?.find(item=>item.id===row.id):null;
    if(local)return record(local,true);
    const value=row.content??row.value??row.quote??'';
    return h('article',{className:'ym-reader',key:key+':'+(row.id??selection.index),ref:readingPane,tabIndex:-1,'aria-label':'记忆正文'},
      !registerBack&&h('button',{type:'button',className:'ym-back',onClick:returnToList},'返回列表'),
      h('div',{className:'ym-reader-meta'},row.sameProject?'本项目':'其他项目'),
      h('h2',null,searchTitle(row,key)),
      h(ProfileDisplay,{value}),row.quote&&row.quote!==value&&h('blockquote',null,row.quote),
      row.id&&h('small',null,'记录编号　'+row.id));
  }
  function matches(result) {
    const count = groups.reduce((n,[key])=>n+(result[key]?.length||0),0);
    return h('section',{'aria-label':'记忆搜索结果'},h('div',{className:'ym-line'},h('strong',null,'搜索结果 · '+count),button('返回项目记录',clearSearch)),
      !count&&h('p',null,'没有找到相关记忆。'),
      groups.map(([key,label])=>result[key]?.length>0&&h('section',{key},h('h4',null,label+' · '+result[key].length),
        h('ul',{className:'ym-index'},result[key].map((row,i)=>h('li',{key:row.id||i},
          h('button',{type:'button','data-memory-key':row.id,onClick:e=>selectRecord(e,row,key,i)},
            h('span',null,searchTitle(row,key)),h('small',null,row.sameProject?'本项目':'其他项目'))))))));
  }

  return h('div', { className: 'ys-plugin', ref: anchor, style: embedded ? { display: 'contents' } : undefined },
    !embedded && h('button', { type: 'button', disabled: !sessionId, onClick: () => setOpen(!open), 'aria-expanded': open }, '记忆'),
    open && h(embedded ? EmbeddedPanel : Panel, { anchor, label: '云舒记忆', onClose: () => setOpen(false) },
      h('style',null,`
        .ym-book{--ink:var(--desk-ink,light-dark(#26302b,#e9ede8));--teal:var(--desk-muted,light-dark(#53625a,#b9c4bc));--rule:var(--desk-edge,color-mix(in srgb,var(--teal) 24%,transparent));color:var(--ink);display:grid;gap:10px;min-width:0}
        .ym-book [hidden]{display:none}
        .ym-index{display:grid;gap:0;list-style:none;margin:0;padding:0;min-width:0}
        .ym-index>li+li{border-block-start:1px solid var(--rule)}
        .ym-book .ym-index button{display:flex;justify-content:space-between;flex-wrap:wrap;gap:4px 8px;
          width:100%;min-height:35px;text-align:start;line-height:1.45;padding:7px 5px;
          color:var(--ink);background:transparent;border:0;border-radius:5px;overflow-wrap:anywhere}
        .ym-book .ym-index button:hover{background:var(--desk-hover,ButtonFace)}
        .ym-book .ym-index button:active{background:var(--desk-tint,ButtonFace)}
        .ym-index time,.ym-index small,.ym-reader-meta{font-size:var(--ys-type-caption,11px);color:var(--teal);font-variant-numeric:tabular-nums}
        .ym-reader{min-width:0;padding:11px 13px;border:1px solid var(--rule);border-radius:8px;background:var(--desk-card,Canvas)}
        .ym-reader h2{margin:5px 0;font:var(--ys-weight-emphasis,650) var(--ys-type-title,17px)/1.45 var(--ys-type-ui,"Noto Serif SC","Songti SC","SimSun",serif);overflow-wrap:anywhere}
        .ym-reader-meta{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 12px}
        .ym-book .ym-reader .ym-content{border:0;background:none;padding:0;margin:9px 0;font-size:var(--ys-type-body,14px);line-height:1.65}
        .ym-reader .ys-row{margin-top:8px;flex-wrap:wrap}.ym-reader small{color:var(--teal)}
        .ym-reader:focus{outline:0}.ym-book .ym-reader .ym-back{margin:0 0 9px;background:none;color:var(--teal)}
        .ym-reader blockquote{margin-inline:0;border-inline-start:2px solid var(--rule);padding:5px 9px;background:var(--desk-hover,ButtonFace);border-radius:0 5px 5px 0}
        .ym-stamp{font-size:var(--ys-type-caption,11px);font-variant-numeric:tabular-nums;color:var(--teal)}
        .ym-line{display:flex;align-items:center;justify-content:space-between;gap:7px;flex-wrap:wrap}
        .ym-query{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:6px;margin-block-end:7px}
        .ym-search-field{display:flex;align-items:center;gap:7px;min-width:0;padding:0 8px;
          border:1px solid var(--rule);border-radius:7px;background:var(--desk-card,Canvas)}
        .ym-search-field>svg{inline-size:14px;block-size:14px;flex:none;color:var(--teal)}
        .ym-search-field:focus-within{outline:2px solid var(--desk-accent,Highlight);outline-offset:1px}
        .ym-book .ym-search-field input[type=search]{width:100%;min-width:0;min-height:33px;padding-inline:0;border:0;background:transparent;outline:none}
        .ym-query .ym-scope{grid-column:1/-1;justify-self:start;display:flex;align-items:center;gap:6px;color:var(--teal);font-size:var(--ys-type-caption,12px)}
        .ym-query .ym-scope input[type=checkbox]{width:auto;min-width:0;margin:0;padding:0}
        .ym-tabs{margin-block:8px 4px}
        .ym-switch{display:flex;gap:3px;flex-wrap:wrap;padding:3px;border-radius:7px;background:var(--desk-hover,ButtonFace)}
        .ym-book .ym-switch button{min-height:26px;padding:3px 8px;background:transparent;border:0;border-radius:5px;color:var(--teal);font:inherit}
        .ym-book .ym-switch button[aria-pressed=true]{background:var(--desk-card,Canvas);color:var(--ink);box-shadow:0 1px 3px #0002;font-weight:600}
        .ym-record{border-bottom:1px solid var(--rule);min-width:0;padding-inline:5px}
        .ym-record>summary{display:grid;grid-template-columns:minmax(0,1fr) auto 11px;align-items:center;gap:7px;min-height:42px;list-style:none;cursor:pointer}
        .ym-record>summary::-webkit-details-marker,.ym-manage>summary::-webkit-details-marker{display:none}
        .ym-record>summary time,.ym-record small{color:var(--teal);font-size:var(--ys-type-caption,11px);font-variant-numeric:tabular-nums}
        .ym-leaf{grid-column:3;color:var(--teal);font-size:16px;line-height:1;text-align:center}
        .ym-record[open]>summary .ym-leaf{transform:rotate(90deg)}
        .ym-record[open]{padding-block-end:9px}
        .ym-content{white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
        .ym-record .ys-row{display:flex;gap:6px;flex-wrap:wrap;margin-top:7px}
        .ym-record blockquote{margin-inline:0;padding-inline-start:8px;border-inline-start:2px solid var(--rule)}
        .ym-empty{margin:12px 0;color:var(--teal);font-size:13px}
        .ym-manage{border-top:1px solid var(--rule);padding-block:5px}.ym-manage>summary{display:flex;align-items:center;justify-content:space-between;list-style:none;cursor:pointer;color:var(--teal);min-height:34px}
        .ym-manage>summary::after{content:'+'}.ym-manage[open]>summary::after{content:'−'}
        .ym-manage[open]>div{display:grid;gap:8px;padding:6px 0}
        @keyframes ys-archive-leaf{from{opacity:.75;transform:translateY(2px)}to{opacity:1;transform:none}}
        @media(prefers-reduced-motion:no-preference){.ym-record[open]>.ym-content{animation:ys-archive-leaf .18s ease-out both}.ym-leaf{transition:transform .16s ease}}
      `),
       h('article',{className:'ym-book',ref:book,onKeyDown:event=>{
         if(detailOpen&&event.key==='Escape'&&!event.defaultPrevented){event.stopPropagation();returnToList();}
       }},
       error && h('div', { role: 'alert', className: 'ys-error' }, error,!data&&button('重新读取记忆',()=>run(async()=>{}))),
       h('section',{hidden:detailOpen},
       h('h2',{className:'ym-title',tabIndex:-1},'项目记忆'),
       !data&&!error&&h('small',{role:'status'},sessionId?'正在读取项目记忆…':'未连接会话。'),
       data?.captureError && h('div', { role: 'alert', className: 'ys-error' }, data.captureError),
       h('form',{className:'ym-query',role:'search',onSubmit:e=>{e.preventDefault();if(!busy&&!searchBusy&&query.trim())void searchMemory();}},
         h('label',{className:'ym-search-field'},
           h('svg',{viewBox:'0 0 24 24','aria-hidden':true,fill:'none',stroke:'currentColor',strokeWidth:1.7},
             h('circle',{cx:10.5,cy:10.5,r:6.5}),h('path',{d:'m15.5 15.5 4 4'})),
           h('input',{type:'search',ref:searchBox,'aria-label':'查找记忆',placeholder:'搜索记忆',value:query,maxLength:4000,onChange:e=>{clearSearch();setQuery(e.target.value);setVisibleCount(8);}})),
         h('button',{type:'submit',disabled:busy||searchBusy||!data||!query.trim()},across?'跨项目查找':'查找'),
         data&&h('label',{className:'ym-scope'},h('input',{type:'checkbox',checked:across,onChange:e=>{clearSearch();setAcross(e.target.checked);}}),' 也查其他项目')),
       searchResults ? matches(searchResults) : h('section',{'aria-label':'项目记录'},
         h('div',{className:'ym-line ym-tabs'},h('div',{className:'ym-switch',role:'group','aria-label':'项目记录类别'},
           ...[['notes','项目笔记'],['closeout','已复核结案']].map(([key,title])=>h('button',{type:'button',key,
             'aria-pressed':tab===key,onClick:()=>{setTab(key);setVisibleCount(8);}},title))),
         data&&h('span',{className:'ym-stamp'},usableCount+' 条已整理'),
           data?.records?.some(r=>r.deleted)&&h('label',null,h('input',{type:'checkbox',checked:includeWithdrawn,onChange:e=>{setIncludeWithdrawn(e.target.checked);setVisibleCount(8);}}),' 含已撤回')),
         shown.length>0&&h('ul',{className:'ym-index','aria-label':'记忆列表'},shown.map(row=>{
           const date=String(row.updated_at??row.updatedAt??'').slice(0,10);
           return h('li',{key:row.id},h('button',{type:'button','data-memory-key':row.id,onClick:e=>selectRecord(e,row),'aria-label':(row.deleted?'已撤回 · ':'')+short(row.content,42)},
             h('span',null,(row.deleted?'已撤回 · ':'')+short(row.content,42)),date&&h('time',{dateTime:date},date.slice(5).replace('-','月')+'日')));
         })),
         data&&!records.length&&h('p',{className:'ym-empty'},needle?'本类别没有匹配记录。':tab==='closeout'?
           '暂无结案':'暂无项目笔记'),
         records.length>visibleCount&&button('查看更多记录（剩 '+(records.length-visibleCount)+' 条）',()=>setVisibleCount(n=>n+12)))),
       selectedProject?record(selectedProject,true):match?readMatch(match,selection.group):null,
      h('details', { ref: editor, className: 'ysq-editor', hidden: detailOpen&&!draft.id }, h('summary', null, draft.id ? '编辑记忆' : '新增笔记'),
        h('select', { value: draft.kind, 'aria-label': '记忆层级', onChange: e => setDraft({ ...draft, kind: e.target.value }) }, ...Object.entries(labels).filter(([v]) => !['core', 'profile'].includes(v) || draft.kind === v).map(([v, label]) => h('option', { key: v, value: v }, label))),
        h('textarea', { value: draft.content, 'aria-label': '记忆内容', maxLength: 12000, placeholder: '输入记忆内容', onChange: e => setDraft({ ...draft, content: e.target.value }) }),
        h('div', { className: 'ys-row' }, button('确认保存', () => run(async signal => { await call(sessionId, 'save', draft, signal); if (!signal.aborted) {setHistory(null);clearSearch();closeEditor();} }), !draft.content.trim()), button('取消',closeEditor))),
       data&&h('div',{hidden:detailOpen},h(LazyMemorySection,{key:'archive:'+sessionId,label:'档案管理',className:'ym-manage',sessionId,revision,
        read:signal=>call(sessionId,'memory-archive',{},signal)},archive=>h('div',null,
      archive.proposals?.some(p=>p.kind!=='experience') && h('section', { className: 'ysq-memory-section' }, h('div', { className: 'ysq-task-section-head' }, h('div', null, h('h3', null, '待确认记忆')), h('span', { className: 'ysq-task-updated' }, archive.proposals.filter(p=>p.kind!=='experience').length + ' 条')), ...archive.proposals.filter(p=>p.kind!=='experience').map(p => h('article', { className: 'ysq-memory-record ysq-memory-proposal', key: p.id }, h('strong', null, p.kind === 'core' ? '核心事实' : labels[p.kind]), h('p', null, p.content), h('div', { className: 'ys-row' }, button('确认写入', () => run(signal => call(sessionId, p.kind === 'core' ? 'accept-core' : 'accept', { id: p.id, version: archive.core.version }, signal))), button('暂不采用', () => run(signal => call(sessionId, 'reject', { id: p.id }, signal))))))),
       h(LazyMemorySection,{key:'auto:'+sessionId,label:'自动整理',sessionId,refreshable:true,read:signal=>call(sessionId,'auto-memory-status',{},signal)},
         (autoMemory,perform,working)=>h(AutoMemoryControl,{data:{autoMemory,captureError:archive.captureError},call,sessionId,run:perform,busy:working})),
       h(LazyMemorySection,{key:'index:'+sessionId,label:'本地索引',sessionId,refreshable:true,read:signal=>call(sessionId,'index-status',{},signal)},
         (index,perform,working)=>h(MemoryIndexControl,{index,call,sessionId,run:perform,busy:working})),
       h('details', { className: 'ysq-memory-details' }, h('summary', null, '个人档案与对话'), h(MemoryLayers, { key: sessionId, data:archive, call, sessionId, run, busy })),
       h(EvidenceView, { key: 'evidence:' + sessionId, sessionId, call }),
       historical.length>0&&h('details',{className:'ysq-memory-details'},h('summary',null,'历史待核对 · '+historical.length+' 条'),
         historical.slice(0,visibleCount).map(row=>record(row)),
         historical.length>visibleCount&&button('查看更多历史',()=>setVisibleCount(n=>n+12))),
       h('details', { className:'ysq-memory-details' }, h('summary', null, '记忆备份'),
        h('div',{className:'ys-row'},h('label',null,'导出范围　',h('select',{value:exportFormat,onChange:e=>setExportFormat(e.target.value)},h('option',{value:'layered-export'},'分层备份（含档案与对话）'),h('option',{value:'export'},'仅项目笔记'))),button('导出 JSON',downloadBackup)),
        h('details',null,h('summary',null,'从备份导入'),h('textarea', { 'aria-label': '导入数据', value: packet, onChange: e => setPacket(e.target.value), placeholder: '粘贴 JSON 记录' }),
        button('确认导入', () => { if (confirm('恢复备份或导入笔记？已有内容保持不变。')) void run(signal=>{let contents;try{contents=JSON.parse(packet);}catch{throw Error('备份内容不是有效的 JSON，请完整复制后再试。');}return call(sessionId,contents?.format==='yunshu-memory-layers'?'layered-restore':'import',{packet:contents},signal);}); }, !packet.trim()))
      ),
  ))))));

}

function LazyMemorySection({label,className='ysq-memory-details',sessionId,read,revision=0,refreshable=false,children}) {
  const h=React.createElement;
  const [open,setOpen]=React.useState(false),[value,setValue]=React.useState(null),[error,setError]=React.useState(''),[busy,setBusy]=React.useState(false),[epoch,retry]=React.useState(0);
  const lifetime=React.useRef(null),reader=React.useRef(read),lock=React.useRef(false);
  reader.current=read;
  React.useEffect(()=>{
    if(!open||!sessionId)return;
    const ctl=new AbortController();lifetime.current=ctl;lock.current=false;setBusy(true);setError('');
    Promise.resolve().then(()=>{ctl.signal.throwIfAborted();return reader.current(ctl.signal);}).then(result=>{
      if(!ctl.signal.aborted){if(!result||typeof result!=='object')throw Error('未收到有效状态。');setValue(result);}
    }).catch(e=>{if(!ctl.signal.aborted){setError(e.message);setValue(null);}}).finally(()=>{if(!ctl.signal.aborted)setBusy(false);});
    return()=>ctl.abort();
  },[open,sessionId,revision,epoch]);
  const run=async operation=>{
    const signal=lifetime.current?.signal;
    if(!signal||signal.aborted||busy||lock.current)return;
    lock.current=true;setBusy(true);setError('');
    try{await operation(signal);if(!signal.aborted){const next=await reader.current(signal);if(!signal.aborted)setValue(next);}}
    catch(e){if(!signal.aborted){setError(e.message);setValue(null);}}
    finally{if(!signal.aborted){lock.current=false;setBusy(false);}}
  };
  return h('details',{className,onToggle:e=>{
    if(e.target!==e.currentTarget)return;
    const visible=e.currentTarget.open;
    if(!visible){lifetime.current?.abort();setValue(null);setError('');}
    setOpen(visible);
  }},h('summary',null,label),open&&h('div',null,
    error&&h('div',{role:'alert',className:'ys-error'},error,' ',h('button',{type:'button',disabled:busy,onClick:()=>retry(n=>n+1)},'重新读取')),
    !value&&!error&&h('small',{role:'status'},sessionId?'正在读取…':'未连接会话。'),value&&children(value,run,busy),
    value&&refreshable&&h('button',{type:'button',disabled:busy,onClick:()=>retry(n=>n+1)},'刷新状态')));
}

function MemoryIndexControl({index,call,sessionId,run,busy}) {
  const h=React.createElement,button=(label,onClick)=>h('button',{type:'button',disabled:busy,onClick},label);
  if(!index?.enabled)return h('small',null,'本地索引未启用。');
  return h(React.Fragment,null,
      h('div', { role: 'status', 'aria-label': '索引状态' }, ({ idle: index.pending ? '等待索引' : '已就绪', indexing: '正在索引', paused: '已暂停', error: '索引失败', closed: '已停止' })[index.state] + ' · ' + index.indexed + ' / ' + index.total),
      index.error && h('div', { role: 'alert', className: 'ys-error' }, index.error),
      h('div', { className: 'ys-row' },
        button(index.state === 'paused' ? '继续索引' : index.state === 'error' ? '重试索引' : '暂停索引', () => run(signal => call(sessionId, ['paused','error'].includes(index.state) ? 'index-resume' : 'index-pause', {}, signal))),
        button('重建当前工作区索引', () => { if (confirm('重建当前工作区索引？记忆内容保持不变。')) void run(signal => call(sessionId, 'index-rebuild', {}, signal)); })));
}

function WorkspaceServicesView({sessionId,call,embedded=false}) {
  const h=React.createElement;
  return h('section',{'aria-label':'自动化与存档'},!embedded&&h('h2',null,'自动化与存档'),
    h(LazyMemorySection,{key:'coach:'+sessionId,label:'空闲教练',sessionId,read:signal=>call(sessionId, 'coach-status', {}, signal)},
      (coach,run,busy)=>h(CoachModeControl,{data:{coach},sessionId,call,run,busy})),
    h(LazyMemorySection,{key:'storage:'+sessionId,label:'存档位置',sessionId,read:signal=>call(sessionId,'storage-status',{},signal)},
      (storage,run,busy)=>h(WorkspaceStorageControl,{storage,sessionId,call,run,busy})));
}

function WorkspaceStorageControl({storage,sessionId,call,run,busy}) {
  const h=React.createElement,[draft,setDraft]=React.useState(storage.pending??storage.active??'');
  const path=draft.trim();
  return h('div',null,
    h('p',{'aria-label':'当前存档位置',style:{overflowWrap:'anywhere'}},'使用中：'+(storage.active??'未知')),
    storage.pending&&h('p',{role:'status'},'待启用：'+storage.pending+' · 完整退出并重启 DeepSeek 后生效'),
    storage.error&&h('p',{role:'alert',className:'ys-error'},storage.error),
    h('label',null,'切换存档区',h('input',{'aria-label':'选择存档文件夹',value:draft,placeholder:'输入文件夹完整路径',onChange:e=>setDraft(e.target.value)})),
    h('p',null,'记忆、身份和媒体共用此位置。完整重启后切换；目标为空时会复制现有存档。'),
    h('button',{type:'button',disabled:busy||!path||path===(storage.pending??storage.active),onClick:()=>{
      if(confirm('将记忆、身份和媒体的共用存档区切换到 '+path+'？完整重启后生效。'))void run(signal=>call(sessionId,'storage-select',{path},signal));
    }},'使用此存档区'),
    storage.paths&&h('details',null,h('summary',null,'详细文件位置'),...Object.entries({记忆:storage.paths.memory,身份:storage.paths.identity,媒体:storage.paths.media}).map(([label,value])=>h('p',{key:label,style:{overflowWrap:'anywhere'}},label+'：'+value))));
}

function CoachModeControl({ data, sessionId, call, run, busy }) {
  const h = React.createElement, [pending, confirmRevision] = React.useState(null);
  const current = data?.coach, known = current && !current.unavailable && ['local','model','off'].includes(current.mode) && Number.isSafeInteger(current.revision);
  if (!data) return null;
  const save = mode => {
    confirmRevision(null);
    return run(signal => call(sessionId, 'coach-set-mode', {
      mode, revision:current.revision, ...(mode === 'model' ? {allowModelCost:true} : {}),
    }, signal));
  };
  const choose = (mode, label) => h('button', {type:'button', 'aria-pressed':current?.mode === mode,
    disabled:busy || !known || current.mode === mode,
    onClick:() => mode === 'model' ? confirmRevision(current.revision) : save(mode)}, label);
  return h('fieldset', {className:'ys-card', 'aria-label':'空闲教练模式'},
    h('legend', null, '空闲教练'),
    h('div', {role:'status'}, !known ? (current?.unavailable ? '设置不可读，教练已停用。' : '未连接教练设置。') :
      ({local:'当前：本地规则（不调用模型）',model:'当前：允许使用当前模型（可能产生费用）',off:'当前：已关闭'})[current.mode]),
    h('p', null, '只调整空闲教练，不改变自动记忆的设置。'),
    h('div', {className:'ys-row'}, choose('local','本地规则 · 免费'), choose('model','使用当前模型'), choose('off','关闭教练')),
    known && current.mode !== 'model' && pending === current.revision && h('div', {className:'ys-card', role:'group','aria-label':'确认模型费用'},
      h('p', null, '空闲时会将本次整理所需的上下文发给当前模型，可能产生费用。是否开启？'),
      h('button', {type:'button',disabled:busy,onClick:()=>save('model')}, '了解，允许调用模型'),
      h('button', {type:'button',disabled:busy,onClick:()=>confirmRevision(null)}, '取消')));
}

function AutoMemoryControl({ data, call, sessionId, run, busy }) {
  const h = React.createElement;
  if (!data) return null;
  const auto = data.autoMemory;
  const autoError = auto?.jobs?.findLast(job => job.status === 'failed')?.last_error ?? auto?.workerError;
  const autoErrorLabels = { MODEL_UNAVAILABLE: '等待回答模型', SOURCE_INCOMPLETE: '原话未完整保存', SOURCE_CORRUPT: '原话校验失败', SOURCE_CHANGED: '提炼时原话已变更', EXTRACTION_INVALID: '提取结果格式错误', PROVENANCE_MISMATCH: '来源校验失败', WINDOW_TOO_LARGE: '原话超过自动提炼调用上限', MODEL_FAILED: '模型返回失败', EXTRACTION_FAILED: '提取失败', ABORTED: '已中断' };
  return h(React.Fragment, null,
    auto?.available !== false && h('label', null,h('input',{type:'checkbox',checked:auto?.enabled===true,disabled:busy||typeof auto?.enabled!=='boolean',onChange:e=>{const enabled=e.target.checked;void run(signal=>call(sessionId,'auto-memory-set-enabled',{enabled},signal));}}),' 自动整理对话'),
    h('div', { role:'status','aria-label':'自动记忆状态' },auto?.available===false?'当前会话未连接自动整理服务。':typeof auto?.enabled!=='boolean'?'正在读取整理状态…':auto.enabled&&('已保存 '+(auto.counts?.done??0)+' 轮 · 等待 '+(auto.counts?.pending??0)+' 轮 · 重试 '+(auto.counts?.failed??0)+' 轮')),
    data.captureError && h('div', { role: 'alert', className: 'ys-error' }, data.captureError),
    auto && h('details', null, h('summary', null, '写入详情'),
      auto.cachedSegments > 0 && h('div', { role: 'status' }, '已保留 ' + auto.cachedSegments + ' 段 · 下次接续'),
      auto.captureFailures > 0 && h('div', { role: 'alert', className: 'ys-error' }, '原话保存失败 ' + auto.captureFailures + ' 条'),
      autoError && h('div', { role: 'alert', className: 'ys-error' }, autoErrorLabels[autoError] ?? '自动记忆暂不可用')));
}

function MemoryLayers({ data, call, sessionId, run, busy }) {
  const h = React.createElement;
  const [fact, setFact] = React.useState(''), [editing, setEditing] = React.useState(null);
  const button = (label, onClick, disabled = false) => h('button', { type: 'button', onClick, disabled: busy || disabled }, label);
  if (!data) return null;
  const saveFact = () => run(async signal => {
    const stamp = new Date().toISOString(), current = data.core.content;
    const entry = { id: editing ?? crypto.randomUUID(), content: fact.trim(), created_at: current.find(r => r.id === editing)?.created_at ?? stamp, updated_at: stamp };
    const content = editing ? current.map(r => r.id === editing ? entry : r) : [...current, entry];
    await call(sessionId, 'core-save', { content, version: data.core.version }, signal);
    if (!signal.aborted) { setFact(''); setEditing(null); }
  });
  return h(React.Fragment, null,
    h('h3', null, '个人记忆'),
    h('details', null, h('summary', null, '核心事实 · ' + data.core.content.length),
      ...data.core.content.map(entry => h('article', { className: 'ys-card', key: entry.id }, h('p', null, entry.content), h('div', { className: 'ys-row' },
        button('编辑', () => { setEditing(entry.id); setFact(entry.content); }),
        button('撤回', () => { if (confirm('撤回这条核心事实？')) void run(signal => call(sessionId, 'core-save', { content: data.core.content.filter(r => r.id !== entry.id), version: data.core.version }, signal)); })))),
      h('details', { open: data.core.content.length === 0 }, h('summary', null, '事实模板 · 保存后生效'),
        ...CORE_TEMPLATES.map(item => h('article', { className: 'ys-card', key: item.id }, h('strong', null, item.label), h('p', null, item.content),
          button('使用' + item.label + '模板', () => { if (fact.trim() && !confirm('替换尚未保存的事实草稿？')) return; setEditing(null); setFact(item.content); })))),
      h('textarea', { 'aria-label': '核心事实内容', value: fact, maxLength: 12000, placeholder: '输入核心事实', onChange: e => setFact(e.target.value) }),
      h('div', { className: 'ys-row' }, button(editing ? '保存事实' : '添加事实', saveFact, !fact.trim()), button('清空', () => { setFact(''); setEditing(null); }))),
    h('details', null, h('summary', null, '个人档案'),
      h(ProfileEditor, { content: data.master.content, call, sessionId, run, busy })),
    h('details', null, h('summary', null, '对话记录 · ' + data.window.length + ' 条'),
      ...data.window.slice(-10).map(r => h('article', { className: 'ys-card', key: r.id }, h('small', null, r.role === 'user' ? '我' : '回复'), h('p', null, r.content))),
      button('归档当前记录', () => { if (confirm('归档当前对话记录？')) void run(signal => call(sessionId, 'archive', {}, signal)); }, !data.window.length)),
    h('details', null, h('summary', null, '长期归档 · ' + data.archives.length + ' 条'),
      ...data.archives.slice(0, 30).map(r => h('article', { className: 'ys-card', key: r.id }, h('p', null, r.content), h('div', { className: 'ys-row' },
        button('撤回', () => { if (confirm('撤回这条归档？')) void run(signal => call(sessionId, 'archive-withdraw', { id: r.id }, signal)); }),
        data.embedding && button('建立向量', () => run(signal => call(sessionId, 'archive-index', { id: r.id }, signal))))))),
  );
}

function ProfileEditor({ content, call, sessionId, run, busy }) {
  const h = React.createElement, [draft, setDraft] = React.useState(null), [advanced, setAdvanced] = React.useState(null), [error, setError] = React.useState('');
  const button = (label, onClick) => h('button', { type: 'button', disabled: busy, onClick }, label);
  const end = () => { setDraft(null); setAdvanced(null); setError(''); };
  const save = () => {
    let value;
    try { value = advanced === null ? profileValue(draft) : JSON.parse(advanced); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('档案须为对象'); }
    catch (e) { setError(e.message === '字段名重复' || e.message === '请输入有效数字' ? e.message : '档案格式无效'); return; }
    void run(async signal => { await call(sessionId, 'master-save', { content: value }, signal); if (!signal.aborted) end(); });
  };
  if (draft === null) return h(React.Fragment, null,
    !hasProfileContent(content) && h('small', { 'aria-label': '档案模板状态' }, '默认档案 · 未保存'),
    ...Object.entries(hasProfileContent(content) ? content : supplementProfile(content)).map(([key, value]) => h('article', { className: 'ys-card', key }, h('strong', null, ({ __proto__: null, identity: '身份', preferences: '偏好', personality: '性格', current_state: '近况', notes: '备注' })[key] ?? key), h(ProfileDisplay, { value }))),
    button('编辑档案', () => { setDraft(profileDraft(hasProfileContent(content) ? content : supplementProfile(content))); setError(''); }),
    hasProfileContent(content) && button('补充默认字段', () => { setDraft(profileDraft(supplementProfile(content))); setError(''); }));
  return h('div', { className: 'ys-profile-editor' },
    h('fieldset', { disabled: busy, style: { border: 0, margin: 0, padding: 0, minWidth: 0 } },
      advanced === null && h(ProfileField, { draft, change: setDraft, label: '档案', depth: 0, root: true }),
      h('details', { onToggle: e => {
        if (e.currentTarget.open && advanced === null) { try { setAdvanced(JSON.stringify(profileValue(draft), null, 2)); setError(''); } catch (error) { e.currentTarget.open = false; setError(error.message); } }
        if (!e.currentTarget.open && advanced !== null) { try { const value = JSON.parse(advanced); if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error(); setDraft(profileDraft(value)); setAdvanced(null); setError(''); } catch { e.currentTarget.open = true; setError('档案格式无效'); } }
      } }, h('summary', null, '高级 JSON'), advanced !== null && h('textarea', { 'aria-label': '个人档案内容', value: advanced, maxLength: 50000, onChange: e => setAdvanced(e.target.value) }))),
    error && h('div', { role: 'alert', className: 'ys-error' }, error),
    h('div', { className: 'ys-row', style: { position: 'sticky', bottom: -16, padding: '10px 0', background: 'var(--dsw-alias-bg-base, Canvas)', borderTop: '1px solid color-mix(in srgb,currentColor 15%,transparent)' } }, button('保存档案', save), button('取消编辑', end)));
}

function ProfileField({ draft, change, label, depth, root = false }) {
  const h = React.createElement, [newKey, setNewKey] = React.useState(''), [newType, setNewType] = React.useState('string'), [error, setError] = React.useState('');
  const types = { string: '文本', number: '数字', boolean: '开关', array: '列表', object: '分组', null: '空值' };
  const names = { __proto__: null, identity: '身份', preferences: '偏好', personality: '性格', current_state: '近况', notes: '备注' };
  const group = ['object','array'].includes(draft.type);
  const select = (value, action, name) => h('select', { 'aria-label': name, value, onChange: e => action(e.target.value) }, ...Object.entries(types).map(([key, title]) => h('option', { key, value: key }, title)));
  const update = (i, patch) => change({ ...draft, children: draft.children.map((row, j) => j === i ? { ...row, ...patch } : row) });
  const add = () => {
    if (draft.type === 'object' && (!newKey.trim() || draft.children.some(row => row.key === newKey.trim()))) { setError('请输入未使用的字段名'); return; }
    change({ ...draft, children: [...draft.children, { key: draft.type === 'object' ? newKey.trim() : '', value: emptyProfileField(newType) }] }); setNewKey(''); setError('');
  };
  // Deep custom values remain lossless and editable through Advanced JSON.
  if (depth > 8) return h('div', { className: 'ys-card' }, label, h('pre', null, JSON.stringify(profileValue(draft), null, 2)));
  return h('div', { className: root ? '' : 'ys-card', style: { display: 'grid', gap: 8, minWidth: 0 } },
    !root && h('div', { className: 'ys-row' }, h('strong', null, label), select(draft.type, value => { if (confirm('更改字段类型并清空原值？')) change(emptyProfileField(value)); }, label + '类型')),
    group ? h(React.Fragment, null,
      ...draft.children.map((row, i) => h('div', { key: i, style: { display: 'grid', gap: 5 } },
        h('div', { className: 'ys-row' }, draft.type === 'object' && !Object.hasOwn(names, row.key) && h('input', { 'aria-label': label + '字段名' + (i + 1), value: row.key, onChange: e => update(i, { key: e.target.value }) }),
          h('button', { type: 'button', onClick: () => change({ ...draft, children: draft.children.filter((_, j) => j !== i) }), 'aria-label': '删除' + (names[row.key] ?? (row.key || label + (i + 1))) }, root ? '删除' + (names[row.key] ?? row.key) : '删除')),
        h(ProfileField, { draft: row.value, change: value => update(i, { value }), label: names[row.key] ?? (row.key || label + (i + 1)), depth: depth + 1 }))),
      h('div', { className: 'ys-row' }, draft.type === 'object' && h('input', { 'aria-label': label + '新字段名', value: newKey, placeholder: '字段名', onChange: e => setNewKey(e.target.value) }), select(newType, setNewType, label + '新字段类型'), h('button', { type: 'button', onClick: add }, draft.type === 'array' ? '添加' + label : '添加' + label + '字段')),
      error && h('div', { role: 'alert', className: 'ys-error' }, error)) :
      draft.type === 'boolean' ? h('label', null, h('input', { type: 'checkbox', 'aria-label': label, checked: draft.text === 'true', onChange: e => change({ ...draft, text: String(e.target.checked) }) }), '启用') :
      draft.type === 'null' ? h('span', null, '空值') :
      h(draft.type === 'string' ? 'textarea' : 'input', { 'aria-label': label, value: draft.text, inputMode: draft.type === 'number' ? 'decimal' : undefined, maxLength: 50000, onChange: e => change({ ...draft, text: e.target.value }) }));
}

function ProfileDisplay({ value, depth = 0 }) {
  const h = React.createElement;
  if (value === null) return h('small', null, '未设置');
  if (typeof value !== 'object') return h('p', null, typeof value === 'boolean' ? (value ? '是' : '否') : String(value));
  if (!Object.keys(value).length) return h('small', null, '未设置');
  if (depth > 8) return h('p', null, JSON.stringify(value));
  return Array.isArray(value) ? h('ul', { style: { margin: 0, paddingLeft: 20 } }, ...value.map((item, i) => h('li', { key: i }, h(ProfileDisplay, { value: item, depth: depth + 1 })))) :
    h('dl', { style: { margin: 0, display: 'grid', gap: 6 } }, ...Object.entries(value).map(([key, item]) => h('div', { key, style: { display: 'grid', gridTemplateColumns: 'minmax(60px, 25%) minmax(0, 1fr)', gap: 10 } }, h('dt', null, key), h('dd', { style: { margin: 0, minWidth: 0 } }, h(ProfileDisplay, { value: item, depth: depth + 1 })))));
}


return {inject:["remote","slots"],apply:async ctx=>{return mountUnifiedClient(ctx,"yunshuMemory",remoteSpec("yunshuMemory",z,createTypertRemoteInfo),[{id:"memory",label:"记忆",View:MemoryView},{id:"yunshu-workspace-services",group:"more",label:"自动化与存档",View:WorkspaceServicesView}],React)}};
}});
window.__ModuleLoader__.load({id:"@yunshu/dsh-desktop/internal-persona",factory:require=>{
const React=require("react");const ReactDOM=require("react-dom");const {z}=require("zod");
// One source of truth for both Host and browser Remote descriptions.
function remoteSpec(namespace, z, createTypertRemoteInfo) {
  // z.json() validates correctly but its parsed record strips __proto__ keys.
  // Preserve arbitrary user JSON as data after validation, including backups.
  const json = z.custom(value => z.json().safeParse(value).success, { message: 'Invalid JSON' });
  const codec = (type, schema, jsonSchema) => ({ mode: 'strict', typeSymbol: '@yunshu/' + namespace + '#' + type, create: () => schema, jsonSchema });
  const parameter = (name, schema, jsonSchema, extras = {}) => {
    const c = codec(name, schema, jsonSchema);
    if (extras.source === 'lookup') c.typeSymbol = '@deepseek-ai/dsh-session/types#SessionId';
    return { name, source: 'json', codec: c, strictCodec: c, ...extras };
  };
  return createTypertRemoteInfo({
    package: ({ yunshuMemory: '@yunshu/dsh-memory', yunshuVoice: '@yunshu/dsh-voice', yunshuPersona: '@yunshu/dsh-persona' })[namespace],
    methods: { [namespace + '/request']: {
      service: namespace, description: 'User-owned Yunshu plugin operation', invocation: { kind: 'direct' },
      parameters: [
        parameter('agent', z.string(), { type: 'string' }, { wire: 'agentId', source: 'lookup', lookup: 'agent' }),
        parameter('action', z.string(), { type: 'string' }),
        parameter('payload', json, {}),
      ],
      cancellation: { parameter: 'signal' },
      result: codec('result', json, {}),
      sourceLocation: { file: 'packages/shared/remote-spec.mjs', line: 1, column: 1 },
    } },
  }, z);
}

const entryChipStyles = ".ys-plugin button.ysu-chip{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 20%,transparent));background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1;white-space:nowrap;cursor:pointer;transition:background .15s ease}.ys-plugin button.ysu-chip:hover{background:var(--dsw-alias-bg-layer-2,color-mix(in srgb,currentColor 10%,transparent))}.ys-plugin button.ysu-chip:disabled{opacity:.45;cursor:default}.ys-plugin button.ysu-chip svg{width:14px;height:14px;flex:0 0 auto;opacity:.85}.ys-plugin .ysu-chip-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary,#888);flex:0 0 auto}.ys-plugin .ysu-chip-dot[data-s=\"ok\"]{background:var(--dsw-alias-state-success-primary,#2e6b53)}.ys-plugin .ysu-chip-dot[data-s=\"work\"]{background:var(--dsw-alias-brand-primary,#356e75)}.ys-plugin .ysu-chip-dot[data-s=\"late\"]{background:var(--dsw-alias-state-error-primary,#9a4a4e)}";
const styles = '.ys-plugin{position:relative;display:inline-flex;color:inherit;font:inherit}.ys-plugin button,.ys-plugin input,.ys-plugin textarea,.ys-plugin select{font:inherit;color:inherit}.ys-plugin button{padding:6px 10px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:9px;background:transparent;cursor:pointer}.ys-plugin button:hover{background:color-mix(in srgb,currentColor 8%,transparent)}.ys-plugin button:disabled{opacity:.45;cursor:default}.ys-panel{position:absolute;bottom:calc(100% + 10px);left:0;z-index:40;width:min(520px,80vw);max-height:65vh;overflow:auto;padding:16px;border:1px solid color-mix(in srgb,currentColor 22%,transparent);border-radius:14px;background:Canvas;color:CanvasText;box-shadow:0 12px 36px #0003;display:grid;gap:10px}.ys-panel h3{font-size:15px;margin:0}.ys-panel small{opacity:.72}.ys-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.ys-panel textarea,.ys-panel input,.ys-panel select{box-sizing:border-box;border:1px solid color-mix(in srgb,currentColor 22%,transparent);border-radius:8px;padding:8px;background:transparent}.ys-panel textarea{width:100%;min-height:72px}.ys-card{padding:10px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:10px;display:grid;gap:7px}.ys-card p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}.ys-error{color:#b74435;white-space:pre-wrap}.ys-muted{opacity:.6}.ys-primary{font-weight:600}.ys-panel :focus-visible{outline:2px solid #687cf6;outline-offset:2px}' + ".ys-plugin select,\n.ys-panel select,\n.ys-plugin select option,\n.ys-panel select option,\n.ys-plugin select optgroup,\n.ys-panel select optgroup {\n  background-color: Canvas;\n  color: CanvasText;\n}\n\n.ys-plugin select:disabled,\n.ys-panel select:disabled,\n.ys-plugin select option:disabled,\n.ys-panel select option:disabled,\n.ys-plugin select optgroup:disabled,\n.ys-panel select optgroup:disabled {\n  color: GrayText;\n}\n" + entryChipStyles;
function Panel({ anchor, label, onClose, children }) {
  const ref = React.useRef(null), [position, setPosition] = React.useState(null);
  React.useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.current?.getBoundingClientRect(); if (!rect) return;
      const width = Math.min(540, window.innerWidth - 32), height = Math.min(600, Math.max(160, rect.top - 80), window.innerHeight - 96);
      setPosition({ position: 'fixed', left: Math.max(16, Math.min(rect.left, window.innerWidth - width - 16)), bottom: Math.max(16, window.innerHeight - rect.top + 10), width, maxHeight: height, boxSizing: 'border-box', zIndex: 900, fontFamily: 'inherit', fontSize: 13, background: 'var(--dsw-alias-bg-base, Canvas)', color: 'var(--dsw-alias-label-primary, CanvasText)' });
    };
    place(); window.addEventListener('resize', place); window.addEventListener('scroll', place, true);
    const key = event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } };
    const outside = event => { if (!ref.current?.contains(event.target) && !anchor.current?.contains(event.target)) onClose(); };
    document.addEventListener('keydown', key); document.addEventListener('pointerdown', outside);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); document.removeEventListener('keydown', key); document.removeEventListener('pointerdown', outside); };
  }, []);
  return ReactDOM.createPortal(React.createElement('section', { ref, className: 'ys-plugin ys-panel', role: 'region', 'aria-label': label, style: position ?? { visibility: 'hidden' } }, children), document.body);
}
async function mountClient(ctx, namespace, info, View, React) {
  const disposeRemote = await ctx.remote.$mount(info);
  let ui;
  try {
    ui = ctx.inject(['remote.' + namespace, 'slots'], inner => {
      const style = document.createElement('style'); style.textContent = styles; document.head.append(style);
      inner.effect(() => () => style.remove());
      const call = async (sessionId, action, payload = {}, signal) => {
        const result = await inner.remote[namespace].request(sessionId, action, payload, signal);
        if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code, details: result.error.details });
        return result.value;
      };
      // 收进 dock 抽屉（embedded：只画面板、不画按钮）。dock 可能晚于本 bundle apply，先排队。
      const __dysEntry = { group: 'panel', id: namespace, label: ({ yunshuMemory: '记忆', yunshuPersona: '人格', yunshuVoice: '语音' })[namespace] || namespace, status: () => window.__yunshuHealth?.get(({ yunshuMemory: 'memory', yunshuPersona: 'persona', yunshuVoice: 'voice' })[namespace])?.state ?? 'unknown', describe: () => window.__yunshuHealth?.describe(({ yunshuMemory: 'memory', yunshuPersona: 'persona', yunshuVoice: 'voice' })[namespace]) ?? '健康状态未接通', render: dockProps => React.createElement(View, { sessionId: dockProps.sessionId, call, embedded: true }) };
      if (window.__yunshuDock?.register) { window.__yunshuDock.register(__dysEntry); } else { (window.__yunshuDockQueue = window.__yunshuDockQueue || []).push(__dysEntry); }
    });
    await ui;
  } catch (error) { await ui?.dispose(); await disposeRemote(); throw error; }
  return async () => { await ui.dispose(); await disposeRemote(); };
}


function createUnifiedHub() {
  const providers = new Map(), listeners = new Set();
  let snapshot = { owner: null, sections: [] }, epoch = 0;
  const publish = () => {
    const rows = [...providers.values()].sort((a, b) => (a.id === 'yunshuPersona' ? -1 : b.id === 'yunshuPersona' ? 1 : a.id.localeCompare(b.id)));
    const order = ['memory', 'persona', 'media', 'yunshu-workspace-services'];
    snapshot = { owner: rows[0]?.id ?? null, sections: rows.flatMap(row => row.sections.map(section => ({ ...section, provider: row.id, call: row.call, epoch: row.epoch }))).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)) };
    for (const listener of listeners) listener(snapshot);
  };
  return {
    snapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    register(id, sections, call) {
      const token = Symbol(id); providers.set(id, { id, sections, call, token, epoch: ++epoch }); publish();
      return () => { if (providers.get(id)?.token === token) { providers.delete(id); publish(); } };
    },
  };
}
function getUnifiedHub() {
  const key = Symbol.for('@yunshu/unified-panel/v1');
  return globalThis[key] ??= createUnifiedHub();
}
function EmbeddedPanel({ label, children }) {
  return React.createElement('section',{role:'region','aria-label':label,className:'ysq-module'},
    children);
}
function UnifiedView({ sessionId, providerId, hub, onActiveChange }) {
  const h = React.createElement, anchor = React.useRef(null);
  const [snapshot, setSnapshot] = React.useState(hub.snapshot()), [open, setOpen] = React.useState(false), [tab, setTab] = React.useState('memory');
  React.useEffect(() => { const off = hub.subscribe(setSnapshot); setSnapshot(hub.snapshot()); return off; }, [hub]);
  const owned = snapshot.owner === providerId, tabs = snapshot.sections;
  const selected = tabs.find(row => row.id === tab) ?? tabs[0];
  React.useEffect(() => { if (!owned) setOpen(false); }, [owned]);
  React.useEffect(() => { setOpen(false); setTab('memory'); }, [sessionId]);
  React.useEffect(() => { if (!owned) return; onActiveChange?.(open); return () => onActiveChange?.(false); }, [open, owned]);
  if (!owned) return null;
  const tabId = id => 'yunshu-' + providerId + '-tab-' + id, contentId = 'yunshu-' + providerId + '-content';
  const move = (event, index) => {
    const n = tabs.length; let next;
    if (event.key === 'ArrowRight') next = (index + 1) % n;
    else if (event.key === 'ArrowLeft') next = (index + n - 1) % n;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = n - 1;
    else return;
    event.preventDefault(); const id = tabs[next].id; setTab(id); document.getElementById(tabId(id))?.focus();
  };
  return h('div', { className: 'ys-plugin', ref: anchor },
    h('button', { type: 'button', className: 'ysu-chip', disabled: !sessionId, onClick: () => setOpen(value => !value), 'aria-expanded': open, 'aria-label': sessionId ? '云舒：会话已连接' : '云舒：未连接', title: sessionId ? '云舒：会话已连接' : '云舒：未连接', 'data-yunshu-entry': true },
      h('span', { className: 'ysu-chip-dot', 'data-s': sessionId ? 'ok' : 'idle', 'aria-hidden': true }),
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': true },
        h('path', { d: 'M7 18h10a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.1 9 4.5 4.5 0 0 0 7 18Z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' })),
      h('span', null, '云舒')),
    open && h(Panel, { anchor, label: '云舒', onClose: () => setOpen(false) },
      h('div', { className: 'ys-row', style: { justifyContent: 'space-between' } }, h('h3', null, '云舒'), h('button', { type: 'button', onClick: () => setOpen(false) }, '关闭')),
      h('div', { role: 'tablist', 'aria-label': '云舒功能', className: 'ys-row', style: { borderBottom: '1px solid color-mix(in srgb,currentColor 18%,transparent)', paddingBottom: 8 } },
        ...tabs.map((row, index) => h('button', { key: row.id, id: tabId(row.id), type: 'button', role: 'tab', 'aria-selected': row.id === selected?.id, 'aria-controls': contentId, tabIndex: row.id === selected?.id ? 0 : -1, onClick: () => setTab(row.id), onKeyDown: event => move(event, index), style: row.id === selected?.id ? { fontWeight: 600, background: 'color-mix(in srgb,currentColor 9%,transparent)' } : undefined }, row.label))),
      selected && h('div', { role: 'tabpanel', id: contentId, 'aria-labelledby': tabId(selected.id), style: { minWidth: 0 } },
        h(selected.View, { key: selected.id + ':' + sessionId + ':' + selected.epoch, sessionId, call: selected.call, embedded: true }))));
}
async function mountUnifiedClient(ctx, namespace, info, sections, React) {
  const disposeRemote = await ctx.remote.$mount(info), hub = getUnifiedHub(); let ui;
  try {
    ui = ctx.inject(['remote.' + namespace, 'slots'], inner => {
      const style = document.createElement('style'); style.textContent = styles; document.head.append(style);
      inner.effect(() => () => style.remove());
      const call = async (sessionId, action, payload = {}, signal) => {
        const result = await inner.remote[namespace].request(sessionId, action, payload, signal);
        if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code, details: result.error.details });
        return result.value;
      };
      const unregister = hub.register(namespace, sections, call); inner.effect(() => unregister);
      // UnifiedView 不能直接塞抽屉：它的面板由内部 open 状态控制，且非 hub owner 会 return null。
      // 改成把它手里的每个 section 摊成一个 dock 面板，直接渲染 section.View(embedded)。
      ownDockEntries(inner, sections.map(__dysSection => ({ group: __dysSection.group ?? 'panel', id: __dysSection.group === 'more' ? __dysSection.id : namespace + '/' + __dysSection.id, label: __dysSection.label, status: () => window.__yunshuHealth?.get(__dysSection.id)?.state ?? 'unknown', describe: () => window.__yunshuHealth?.describe(__dysSection.id) ?? '健康状态未接通', render: dockProps => React.createElement(__dysSection.View, { sessionId: dockProps.sessionId, call, embedded: true }) })));
    });
    await ui;
  } catch (error) { await ui?.dispose(); await disposeRemote(); throw error; }
  return async () => { await ui.dispose(); await disposeRemote(); };
}

function PersonaView({ sessionId, call, onActiveChange, embedded = false }) {
  const h = React.createElement, anchor = React.useRef(null), life = React.useRef(null), ruleSerial=React.useRef(0);
  const [open,setOpen] = React.useState(embedded), [data,setData] = React.useState(null), [error,setError] = React.useState(''), [busy,setBusy] = React.useState(false);
  const [draft,setDraft] = React.useState(null), [history,setHistory] = React.useState([]);
  const [pane,setPane]=React.useState('rules');
  const [standardDraft,setStandardDraft] = React.useState(null), [standardHistory,setStandardHistory] = React.useState([]);
  React.useEffect(() => {
    const abort = new AbortController(); life.current = abort; setPane('rules');setData(null); setDraft(null); setHistory([]); setStandardDraft(null); setStandardHistory([]); setError(''); setBusy(false);
    if (open && sessionId) call(sessionId,'persona-status',{},abort.signal).then(v=>{if(!abort.signal.aborted)setData(v);}).catch(e=>{if(!abort.signal.aborted)setError(e.message);});
    return () => abort.abort();
  },[sessionId,open]);
  React.useEffect(()=>{onActiveChange?.(open);return()=>onActiveChange?.(false);},[open]);
  const run=async task=>{const signal=life.current.signal;setBusy(true);setError('');try{await task(signal);if(!signal.aborted){const next=await call(sessionId,'persona-status',{},signal);if(!signal.aborted)setData(next);}}catch(e){if(!signal.aborted)setError(e.message);}finally{if(!signal.aborted)setBusy(false);}};
  const button=(label,action,disabled=false,attrs={})=>h('button',{type:'button',onClick:action,disabled:busy||disabled,...attrs},label);
  const standardStates={current:'当前',superseded:'已修订',withdrawn:'已撤回'};
  const limits=data?.rules?.limits??{nameChars:60,conventions:200,conventionChars:3000,contentChars:12000};
  const newRule=text=>({id:++ruleSerial.current,text});
  const draftRules=draft?.rows.map(row=>row.text.trim()).filter(Boolean)??[];
  const draftPayload=draft?{name:draft.name.trim(),conventions:draftRules}:null;
  const draftChars=draftPayload?JSON.stringify(draftPayload).length:0;
  const draftError=!draft?'':draftRules.length>limits.conventions?'协作约定最多'+limits.conventions+'条':draftRules.some(s=>s.length>limits.conventionChars)?'每条协作约定最多'+limits.conventionChars+'字':draftChars>limits.contentChars?'个人规则内容最多'+limits.contentChars+'字（含名称与格式）':'';
  const drivers=[['dopamine','奖励 / 新鲜感'],['cortisol','压力 / 修复'],['oxytocin','联结 / 信任'],['melatonin','疲劳 / 休息']];
  const rules=data?.identity?.content.conventions??[],standards=data?.standards??[];
  return h('div',{ className: 'ys-plugin', ref: anchor, style: embedded ? { display: 'contents' } : undefined }, !embedded && h('button',{type:'button',disabled:!sessionId,onClick:()=>setOpen(!open),'aria-expanded':open},'人格'),open&&h(embedded ? EmbeddedPanel : Panel,{anchor,label:'云舒人格',onClose:()=>setOpen(false)},
    !embedded && h('div',{className:'ys-row'},h('h3',null,'云舒人格'),button('关闭',()=>setOpen(false))),
    error&&h('div',{role:'alert',className:'ys-error'},error,button('重新读取',()=>run(async()=>{}))),!data&&!error&&h('small',null,'加载中…'),
    data&&h('div',{className:'yp-v35'},
      h('style',null,`
        .yp-v35{--yp-line:light-dark(#ded7c8,#4b4135);--yp-sheet:var(--ys-sheet-raised,light-dark(#fffdf9,#2d2924));--yp-muted:var(--desk-muted,light-dark(#665e51,#c2b7a6));--yp-jade:var(--desk-success,light-dark(#44755e,#9bc6ac));display:grid;gap:8px;min-width:0}
        .yp-v35 .yp-v35-profile,.yp-v35 .yp-line,.yp-v35 .yp-editor-actions,.yp-v35 .yp-signal{display:flex;align-items:center;gap:6px 9px;flex-wrap:wrap}
        .yp-v35 .yp-v35-profile{padding:0 1px 2px}
        .yp-v35 .yp-v35-profile .ys-module-switch{margin-inline-start:auto}
        .yp-v35 .yp-v35-profile strong,.yp-v35 .yp-feel strong{overflow-wrap:anywhere;font:var(--ys-weight-emphasis,600) var(--ys-type-title,16px)/1.35 var(--ys-type-ui,"Noto Serif SC","Songti SC","SimSun",serif)}
        .yp-v35 .yp-v35-monogram{display:grid;place-items:center;inline-size:30px;block-size:30px;flex:none;border:1px solid var(--yp-line);border-radius:7px;background:linear-gradient(135deg,light-dark(#fdfbf5,#302a23),light-dark(#f5efe2,#25221c));font:600 15px/1 "Songti SC","SimSun",serif}
        .yp-v35 .yp-sheet{padding:9px 11px;min-width:0;border:1px solid var(--yp-line);border-radius:6px;background:var(--yp-sheet)}
        .yp-v35 .yp-pane>section.yp-sheet{box-shadow:var(--ys-sheet-rim,0 0 transparent),var(--ys-sheet-shadow,0 1px 4px light-dark(#5e472012,#0002))}
        .yp-v35 .yp-line,.yp-v35 .yp-signal{justify-content:space-between}
        .yp-v35 :is(h3,p,ul,dl,dd){margin:0}
        .yp-v35 h3,.ysd-panel .ysd-pbody .yp-v35 h3{font-size:var(--ys-type-section,13px);margin:0;font-weight:var(--ys-weight-emphasis,650)}
        .yp-v35 .yp-plain{padding:3px 0;list-style:none}
        .yp-v35 .yp-plain li{padding:4px 0;overflow-wrap:anywhere}
        .yp-v35 .yp-plain li+li,.yp-v35 .yp-history,.yp-v35 .yp-signal{border-block-start:1px solid var(--yp-line)}
        .yp-v35 .yp-history,.yp-v35 .yp-signal{margin-block-start:5px;padding-block-start:5px}
        .yp-v35 summary{min-height:24px;cursor:pointer}
        .yp-v35 .yp-editor,.yp-v35 .yp-standards[open]{display:grid;gap:7px}
        .yp-v35 .yp-editor{margin-block:7px 4px}
        .yp-v35 .yp-editor label{display:grid;gap:3px}
        .yp-v35 .yp-edit-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px;align-items:start}
        .yp-v35 .yp-editor :is(input,textarea){box-sizing:border-box;inline-size:100%;min-inline-size:0}
        .yp-v35 .yp-editor textarea,.ysd-panel .ysd-pbody .yp-v35 .yp-editor textarea{min-height:34px;resize:vertical}
        .yp-v35 .yp-affect-card{border:1px solid var(--yp-line);border-radius:9px;padding:9px 11px;background:linear-gradient(125deg,light-dark(#e9ddc5,#393025),light-dark(#dbcdb3,#2b261f))}
        .yp-v35 .yp-affect-switch{display:flex;align-items:center;gap:5px}
        .yp-v35 .yp-affect-switch input{accent-color:var(--yp-jade)}
        .yp-v35 .yp-feel{display:flex;gap:8px;flex-wrap:wrap;align-items:baseline;margin:6px 0 8px}
        .yp-v35 .yp-feel strong{font-size:var(--ys-type-section,19px)}
        .yp-v35 .yp-feel span,.yp-v35 .yp-signal span{color:var(--yp-muted)}
        .yp-v35 .yp-drivers{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px 13px;padding:8px 9px;border-radius:6px;background:var(--yp-sheet)}
        .yp-v35 .yp-drivers dd{display:flex;gap:6px;align-items:center;color:var(--yp-muted)}
        .yp-v35 .yp-drivers progress{display:block;inline-size:100%;min-inline-size:0;block-size:4px;border:0;border-radius:10px;appearance:none;background:var(--yp-line);color:var(--yp-jade)}
        .yp-v35 .yp-drivers progress::-webkit-progress-bar{background:var(--yp-line);border-radius:10px}
        .yp-v35 .yp-drivers progress::-webkit-progress-value{background:var(--yp-jade);border-radius:10px}
        .yp-v35 .yp-drivers progress::-moz-progress-bar{background:var(--yp-jade);border-radius:10px}
        .yp-v35 .yp-drivers .yp-driver-value{min-inline-size:3ch;text-align:end;font-variant-numeric:tabular-nums}
        .yp-v35 .yp-paused{margin-block-start:7px;color:var(--yp-muted)}
      `),
      h('div',{className:'yp-v35-profile'},
        h('span',{className:'yp-v35-monogram','aria-hidden':true},Array.from(data.identity.content.name||'云')[0]),
        h('strong',null,data.identity.content.name),
        h('nav',{className:'ys-module-switch','aria-label':'人格分区'},...[['rules','个人规则'],['tone','情感']].map(([id,label])=>
          h('button',{key:id,type:'button','aria-pressed':pane===id,onClick:()=>setPane(id)},label)))),
      h('div',{className:'yp-pane',hidden:pane!=='rules'},
        h('section',{className:'yp-sheet','aria-label':'当前个人规则'},
          h('div',{className:'yp-line'},h('h3',null,'协作约定'),
            !draft&&button('编辑个人规则',()=>setDraft({name:data.identity.content.name,rows:rules.map(text=>newRule(text)),version:data.identity.version}))),
          draft?h('section',{className:'yp-editor',role:'group','aria-label':'编辑个人规则',onKeyDown:e=>{if(e.key==='Escape'){e.stopPropagation();setDraft(null);}}},
            h('label',null,'助手名称',h('input',{autoFocus:true,maxLength:limits.nameChars,value:draft.name,onChange:e=>{const name=e.target.value;setDraft(value=>({...value,name}));}})),
            ...draft.rows.map((row,index)=>h('div',{className:'yp-edit-row',key:row.id},
              h('textarea',{'aria-label':'协作约定 '+(index+1),rows:1,maxLength:limits.conventionChars,value:row.text,autoFocus:row.id===draft.focusId,
                onChange:e=>{const text=e.target.value;setDraft(value=>({...value,rows:value.rows.map(item=>item.id===row.id?{...item,text}:item)}));}}),
              button('移除',()=>setDraft(value=>({...value,rows:value.rows.filter(item=>item.id!==row.id)})),false,{'aria-label':'移除规则 '+(index+1)}))),
            draftError&&h('div',{role:'alert',className:'ys-error'},draftError),
            h('div',{className:'yp-editor-actions'},
              button('＋ 添加规则',()=>{const row=newRule('');setDraft(value=>({...value,rows:[...value.rows,row],focusId:row.id}));},draft.rows.length>=limits.conventions),
              button('保存个人规则',()=>{if(confirm('保存个人规则？'))void run(async signal=>{await call(sessionId,'identity-save',{content:draftPayload,version:draft.version,confirmed:true},signal);if(!signal.aborted)setDraft(null);});},!draft.name.trim()||Boolean(draftError)),
              button('取消编辑',()=>setDraft(null)))):
            rules.length?h('ul',{className:'yp-plain'},...rules.map((text,i)=>h('li',{key:i},text))):h('p',null,'暂无个人规则'),
          h('details',{className:'yp-history',onToggle:e=>{if(e.currentTarget.open)void run(async signal=>{const rows=await call(sessionId,'identity-history',{},signal);if(!signal.aborted)setHistory(rows);});}},
            h('summary',null,'规则历史'),history.length?history.map(row=>h('article',{className:'ys-card',key:row.version},
              h('strong',null,'v'+row.version+' · '+row.content.name),h('small',null,row.created_at),...row.content.conventions.map((rule,i)=>h('p',{key:i},rule)),
              row.version!==data.identity.version&&button('恢复此版本',()=>{if(confirm('恢复这个规则版本？'))void run(async signal=>{await call(sessionId,'identity-restore',{targetVersion:row.version,version:data.identity.version,confirmed:true},signal);if(!signal.aborted)setHistory(await call(sessionId,'identity-history',{},signal));});}))) : h('p',null,'暂无规则版本记录。'))),
      h('details',{className:'yp-sheet yp-standards'},h('summary',null,'个人标准'),
      ...standards.map(row=>h('article',{className:'ys-card',key:row.id},
        h('strong',null,(row.kind==='standard'?'标准':'倾向')+' · '+row.text),
        h('div',{className:'ys-row'},
          button('修订',()=>setStandardDraft({...row,mode:'revise'})),
          button('撤回',()=>setStandardDraft({...row,mode:'withdraw'}))))),
      standardDraft?h('article',{className:'ys-card'},
        standardDraft.mode==='withdraw'?h('strong',null,standardDraft.text):h(React.Fragment,null,
          h('textarea',{'aria-label':'标准内容',maxLength:120,value:standardDraft.text,onChange:e=>setStandardDraft({...standardDraft,text:e.target.value})}),
          h('label',null,'类型　',h('select',{value:standardDraft.kind,onChange:e=>setStandardDraft({...standardDraft,kind:e.target.value})},h('option',{value:'standard'},'标准'),h('option',{value:'tendency'},'倾向')))),
        h('input',{'aria-label':standardDraft.mode==='withdraw'?'撤回原因':'修订原因',maxLength:400,value:standardDraft.reason,onChange:e=>setStandardDraft({...standardDraft,reason:e.target.value}),placeholder:standardDraft.id?standardDraft.mode==='withdraw'?'撤回原因':'修订原因':'原因（可选）'}),
        standardDraft.mode!=='withdraw'&&h('input',{'aria-label':'依据',maxLength:600,value:standardDraft.evidence,onChange:e=>setStandardDraft({...standardDraft,evidence:e.target.value}),placeholder:'依据（可选）'}),
        h('div',{className:'ys-row'},button(standardDraft.mode==='withdraw'?'确认撤回':standardDraft.id?'保存修订':'添加标准',()=>{if(confirm(standardDraft.mode==='withdraw'?'撤回这条个人标准？':standardDraft.id?'保存标准修订？':'添加个人标准？'))void run(async signal=>{
          if(standardDraft.mode==='withdraw')await call(sessionId,'standards-withdraw',{id:standardDraft.id,version:standardDraft.version,reason:standardDraft.reason,confirmed:true},signal);
          else await call(sessionId,standardDraft.id?'standards-revise':'standards-create',{...(standardDraft.id?{id:standardDraft.id,version:standardDraft.version}:{}),standard:{text:standardDraft.text,kind:standardDraft.kind,reason:standardDraft.reason,evidence:standardDraft.evidence},confirmed:true},signal);
          if(!signal.aborted){setStandardDraft(null);setStandardHistory([]);}});},!standardDraft.text.trim()||Boolean(standardDraft.id&&!standardDraft.reason.trim())),button('取消',()=>setStandardDraft(null)))):
        button('添加个人标准',()=>setStandardDraft({text:'',kind:'standard',reason:'',evidence:''}),(data.standards??[]).length>=4),
      h('details',{className:'yp-history',onToggle:e=>{if(e.currentTarget.open)void run(async signal=>{const rows=await call(sessionId,'standards-history',{},signal);if(!signal.aborted)setStandardHistory(rows);});}},
        h('summary',null,'标准历史'),standardHistory.length?standardHistory.map(row=>h('article',{className:'ys-card',key:row.id+'-'+row.version},h('strong',null,'v'+row.version+' · '+(standardStates[row.state]??row.state)),h('p',null,row.text),row.reason&&h('small',null,row.reason))) : h('p',null,'暂无个人标准记录。')))),
      h('section',{className:'yp-pane',hidden:pane!=='tone','aria-label':'情感'},
        h('article',{className:'yp-affect-card','aria-label':'情感状态'},
          h('div',{className:'yp-line'},h('h3',null,'情感'),
            data.affect?.available&&h('label',{className:'yp-affect-switch'},h('input',{type:'checkbox',checked:data.affect.enabled,disabled:busy,onChange:e=>{const enabled=e.target.checked;void run(signal=>call(sessionId,'affect-enable',{enabled},signal));}}),'启用情感回应')),
          !data.affect?.available?h('p',{className:'yp-paused'},data.affect?.error??'情感状态未就绪'):
            !data.affect.enabled?h('p',{className:'yp-paused'},'情感回应已关闭'):
            h(React.Fragment,null,
              h('div',{className:'yp-feel','aria-live':'polite'},h('strong',null,data.affect.label??'未判断'),data.affect.toneLabel&&h('span',null,data.affect.toneLabel)),
              h('dl',{className:'yp-drivers','aria-label':'本地情感驱动力'},...drivers.map(([key,label])=>{
                const value=data.affect.hormones?.[key], valid=typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=100;
                return h('div',{key},h('dt',null,label),h('dd',null,
                  valid?h(React.Fragment,null,h('progress',{'aria-label':label,max:100,value}),h('span',{className:'yp-driver-value','aria-hidden':true},value)):h('span',null,'待核对')));
              })),
              h('div',{className:'yp-signal'},h('span',null,data.affect.signal||'当前会话暂无明确线索'),
                button('清除当前状态',()=>run(signal=>call(sessionId,'affect-reset',{},signal)),!data.affect.strength)),
              data.affect.quote&&h('p',null,'依据：'+data.affect.quote))))
    )));
}


async function uploadMediaFile({ file, sourceId, partIndex, mimeType, sessionId, call, signal, maxBytes, onProgress = () => {} }) {
  if (!file || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > maxBytes) throw new Error('文件为空或超出单文件上限');
  signal.throwIfAborted();
  const bytes = new Uint8Array(await file.arrayBuffer()); signal.throwIfAborted();
  if (bytes.length !== file.size) throw new Error('文件大小已变更，请重新选择');
  const digest = await crypto.subtle.digest('SHA-256', bytes); signal.throwIfAborted();
  const sha256 = [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('');
  let uploadId;
  try {
    const ticket = await call(sessionId, 'media-upload-begin', { sourceId, partIndex, bytes: bytes.length, sha256, mimeType: mimeType || file.type || 'application/octet-stream', confirmed: true }, signal);
    uploadId = ticket.uploadId; signal.throwIfAborted();
    if (!uploadId || !Number.isSafeInteger(ticket.chunkBytes) || ticket.chunkBytes <= 0 || ticket.chunkBytes > 256 * 1024) throw new Error('上传参数无效');
    onProgress({ received: 0, total: bytes.length });
    for (let offset = 0; offset < bytes.length; offset += ticket.chunkBytes) {
      signal.throwIfAborted(); const chunk = bytes.subarray(offset, offset + ticket.chunkBytes); let binary = '';
      for (let i = 0; i < chunk.length; i += 8192) binary += String.fromCharCode(...chunk.subarray(i, i + 8192));
      const progress = await call(sessionId, 'media-upload-chunk', { uploadId, offset, base64: btoa(binary) }, signal);
      signal.throwIfAborted();
      if (progress.received !== offset + chunk.length || progress.total !== bytes.length) throw new Error('上传进度不一致');
      onProgress({ received: progress.received, total: bytes.length });
    }
    const result = await call(sessionId, 'media-upload-commit', { uploadId }, signal);
    signal.throwIfAborted();
    if (result.status !== 'stored' || result.sha256 !== sha256 || result.bytes !== bytes.length) throw new Error('保存结果不一致，请检查附件状态');
    return result;
  } catch (error) {
    if (uploadId) try { await call(sessionId, 'media-upload-cancel', { uploadId }, AbortSignal.timeout(5000)); }
    catch { throw Object.assign(new Error(error.message + '；上传清理未确认，请重新打开附件检查状态'), { cause: error, code: error.code, details: { ...error.details, uploadCleanupConfirmed: false } }); }
    throw error;
  }
}

// Read and verify through the existing project-scoped attachment API.
async function readLibraryBlob(row,remote,signal,limit=Number.MAX_SAFE_INTEGER) {
  if(!Number.isSafeInteger(row.bytes)||row.bytes<1||row.bytes>limit||!/^[0-9a-f]{64}$/u.test(row.digest))throw Error('附件标识无效。');
  const parts=[];
  let offset=0;
  while(offset<row.bytes){
    signal.throwIfAborted();
    const chunk=await remote('media-library-read',{id:row.id,part:row.part,digest:row.digest,offset},signal);
    signal.throwIfAborted();
    const raw=atob(chunk.base64);
    if(!raw.length||raw.length>row.bytes-offset||chunk.total!==row.bytes||chunk.digest!==row.digest||chunk.next!==offset+raw.length)
      throw Error('附件读取不完整。');
    parts.push(Uint8Array.from(raw,c=>c.charCodeAt(0)));offset=chunk.next;
  }
  const blob=new Blob(parts,{type:row.mime});
  const actual=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer())),n=>n.toString(16).padStart(2,'0')).join('');
  signal.throwIfAborted();
  if(actual!==row.digest)throw Error('附件内容校验失败。');
  return blob;
}
function MediaLibrary({sessionId,call,maxBytes,onStored}) {
  const h=React.createElement, [items,setItems]=React.useState([]),[file,setFile]=React.useState(null),
    [busy,setBusy]=React.useState(false),[message,setMessage]=React.useState(''),[opened,setOpened]=React.useState(null);
  const [selected,setSelected]=React.useState(null),[loaded,setLoaded]=React.useState(false),[total,setTotal]=React.useState(0);
  const [query,setQuery]=React.useState(''),[visible,setVisible]=React.useState(6),[filter,setFilter]=React.useState('all');
  const [importOpen,setImportOpen]=React.useState(false);
  const life=React.useRef(null),preview=React.useRef(null),chooser=React.useRef(null),sending=React.useRef(false);
  const origin=React.useRef(null),detail=React.useRef(null),importButton=React.useRef(null),detailId=React.useId();
  const remote=(action,payload,signal)=>call(sessionId,action,payload,signal);
  const clear=()=>{if(preview.current)URL.revokeObjectURL(preview.current);preview.current=null;setOpened(null);setSelected(null);};
  const refresh=async signal=>{const r=await call(sessionId,'media-library-list',{},signal);signal.throwIfAborted();setItems(r.items);setLoaded(true);setTotal(r.total??r.items.length);onStored?.(r.total??r.items.length);};
  React.useEffect(()=>{const a=new AbortController();life.current=a;setFile(null);setItems([]);setMessage('');setBusy(false);sending.current=false;clear();
    setQuery('');setFilter('all');setVisible(6);setLoaded(false);setTotal(0);setImportOpen(false);
    refresh(a.signal).catch(e=>{if(!a.signal.aborted)setMessage(e.message);});
    return ()=>{a.abort();if(preview.current)URL.revokeObjectURL(preview.current);preview.current=null;};},[sessionId]);
  async function run(fn){if(sending.current)return;const signal=life.current.signal;sending.current=true;setBusy(true);setMessage('');
    try{await fn(signal);}catch(e){if(!signal.aborted)setMessage(e.message);}finally{if(!signal.aborted){sending.current=false;setBusy(false);}}}
  function closeImport(){
    setImportOpen(false);setFile(null);
    requestAnimationFrame(()=>importButton.current?.focus());
  }
  function upload(){void run(async signal=>{
    const requestId=crypto.randomUUID();
    const send=(sid,action,p,abort)=>action==='media-upload-begin'?call(sid,'media-library-begin',{...p,name:file.name,requestId},abort):call(sid,action,p,abort);
    await uploadMediaFile({file,partIndex:0,mimeType:file.type||'application/octet-stream',sessionId,call:send,signal,maxBytes});
    await refresh(signal);closeImport();setMessage('文件已保存。');
  });}
  function show(row,trigger){void run(async signal=>{
    clear();setImportOpen(false);setFile(null);origin.current=trigger;setSelected(row);
    const blob=await readLibraryBlob(row,remote,signal);
    preview.current=URL.createObjectURL(blob);setOpened({...row,url:preview.current});
  });}
  function closePreview(){
    clear();setMessage('');
    requestAnimationFrame(()=>origin.current?.focus());
  }
  React.useLayoutEffect(()=>{if(selected)detail.current?.focus();},[selected]);
  React.useLayoutEffect(()=>{if(importOpen)chooser.current?.focus();},[importOpen]);
  const button=(label,fn,extra={})=>h('button',{type:'button',disabled:busy,onClick:fn,...extra},label);
  const type=row=>['image','video','audio'].includes(row.mime?.split('/')[0])?row.mime.split('/')[0]:'file';
  const kinds=[['all','全部'],['image','图像'],['audio','音频'],['video','视频']];
  const rows=items.filter(row=>(filter==='all'||type(row)===filter)&&row.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const glyphs={
    search:'M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15z M16 16l5 5',plus:'M12 5v14 M5 12h14',
    image:'M4 4h16v16H4z M5 17l5-5 3 3 3-3 3 3 M8 8h.5',video:'M4 5h16v14H4z M10 9l5 3-5 3z',
    audio:'M4 11v2 M8 8v8 M12 5v14 M16 8v8 M20 11v2',file:'M6 3h8l4 4v14H6z M14 3v5h4 M9 12h6 M9 16h6'
  };
  const icon=name=>h('svg',{viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.5,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},
    h('path',{d:glyphs[name]}));
  const formatBytes=n=>n<1024?n+' B':n<1024*1024?Math.ceil(n/1024)+' KB':(n/(1024*1024)).toFixed(1)+' MB';
  const invalid=file&&(file.size<=0||file.size>maxBytes);
  const same=(a,b)=>a?.id===b.id&&a.part===b.part&&a.digest===b.digest;
  const remove=row=>void run(async signal=>{
    await call(sessionId,'media-library-remove',{id:row.id,part:row.part,digest:row.digest},signal);
    clear();await refresh(signal);importButton.current?.focus();setMessage('已从资料库移除。');
  });
  const source=row=>row.imported===true?'媒体页导入':row.role==='user'?'原聊天 · 用户':row.role==='assistant'?'原聊天 · 助手':'来源待核对';
  return h('section',{'aria-label':'工作区附件',className:'ys-media-library ys-media-v35'},
    h('style',null,`
      .ys-media-v35,.ysd-panel[data-scene=media] .ys-media-library.ys-media-v35{display:grid;gap:8px;border:0;border-radius:0;background:none;padding:0;min-width:0}
      .ys-media-v35 svg{inline-size:16px;block-size:16px;flex:none;color:var(--desk-muted,GrayText)}
      .ys-media-v35 .ys-media-tools{display:flex;flex-wrap:wrap;align-items:center;gap:7px}
      .ys-media-v35 .ys-media-search{display:flex;flex:1 1 145px;min-inline-size:0;gap:5px;align-items:center;padding-inline:8px 3px;border:1px solid var(--desk-edge,GrayText);border-radius:7px;background:var(--desk-card,Canvas)}
      .ys-media-v35 .ys-media-search:focus-within{outline:2px solid var(--desk-accent,Highlight);outline-offset:1px}
      .ys-media-v35 .ys-media-search input,.ysd-panel .ysd-pbody .ys-media-v35 input[type=search]{flex:1;inline-size:100%;min-inline-size:0;min-block-size:31px;background:none;border:0;outline:0;padding:4px}
      .ys-media-v35 .ys-media-tools button{display:flex;gap:5px;align-items:center;white-space:nowrap}
      .ys-media-v35 .ys-media-list{list-style:none;padding:0;margin:0}
      .ys-media-v35 .ys-media-list li{border-block-end:1px solid var(--desk-edge,GrayText)}
      .ys-media-v35 .ys-media-file-row,.ysd-panel .ysd-pbody .ys-media-v35 button.ys-media-file-row{display:flex;align-items:center;gap:7px;inline-size:100%;min-block-size:36px;border:0;border-radius:5px;background:none;padding:4px 6px;text-align:start}
      .ys-media-v35 .ys-media-file-row span{min-inline-size:0;overflow-wrap:anywhere}
      .ys-media-v35 .ys-media-file-row:is(:hover,[aria-expanded=true]),.ysd-panel .ysd-pbody .ys-media-v35 button.ys-media-file-row:is(:hover,[aria-expanded=true]){background:var(--desk-hover,ButtonFace)}
      .ys-media-v35 :is(.ys-media-import,.ys-media-preview){display:grid;gap:7px;border:1px solid var(--desk-edge,GrayText);border-radius:8px;background:var(--desk-card,Canvas);padding:9px}
      .ys-media-v35 .ys-media-import label{display:grid;gap:4px}
      .ys-media-v35 .ys-media-import input{max-inline-size:100%;box-sizing:border-box}
      .ys-media-v35 .ys-media-facts{display:flex;gap:5px 18px;flex-wrap:wrap;margin:0;overflow-wrap:anywhere}
      .ys-media-v35 .ys-media-facts div{display:flex;gap:5px}
      .ys-media-v35 .ys-media-facts dd{margin:0}
      .ys-media-v35 .ys-media-facts dt{color:var(--desk-muted,GrayText)}
    `),
    h('header',{className:'ys-media-tools'},
      h('label',{className:'ys-media-search'},icon('search'),h('input',{type:'search','aria-label':'按文件名查找',placeholder:'按文件名查找',autoComplete:'off',value:query,disabled:busy,
        onChange:e=>{setQuery(e.target.value);setVisible(6);clear();}})),
      button(h(React.Fragment,null,icon('plus'),'导入文件'),()=>{clear();setMessage('');setImportOpen(true);},{ref:importButton,'aria-expanded':importOpen})),
    h('div',{className:'ys-module-switch',role:'group','aria-label':'资产类型'},...kinds.map(([id,label])=>
      h('button',{key:id,type:'button','aria-pressed':filter===id,disabled:busy,onClick:()=>{setFilter(id);setVisible(6);clear();}},label))),
    !loaded&&!message&&h('p',{role:'status'},'正在读取附件…'),
    loaded&&!rows.length&&h('p',{role:'status'},items.length?'暂无匹配文件':'暂无附件'),
    !!rows.length&&h('ul',{className:'ys-media-list'},...rows.slice(0,visible).map(row=>h('li',{key:row.id+':'+row.part},
      button(h(React.Fragment,null,icon(type(row)),h('span',null,row.name)),
        event=>same(selected,row)?closePreview():show(row,event.currentTarget),
        {className:'ys-media-file-row','aria-label':'查看附件 '+row.name,'aria-expanded':same(selected,row),'aria-controls':same(selected,row)?detailId:undefined})))),
    rows.length>visible&&button('显示更多附件',()=>setVisible(n=>n+12)),
    total>items.length&&h('small',null,'列表显示最近 '+items.length+' 个附件。'),
    selected&&h('section',{className:'ys-media-preview',id:detailId,ref:detail,tabIndex:-1,'aria-label':'附件详情',onKeyDown:event=>{if(!busy&&event.key==='Escape'){event.stopPropagation();closePreview();}}},
      h('header',{className:'ys-row'},h('strong',null,selected.name),button('收起',closePreview)),
      h('dl',{className:'ys-media-facts'},
        h('div',null,h('dt',null,'来源'),h('dd',null,source(selected))),
        opened&&h('div',null,h('dt',null,'版本'),h('dd',{title:opened.digest},h('code',null,'SHA-256 '+opened.digest.slice(0,12))))),
      opened&&(/^image\/(?:png|jpeg|gif|webp)$/u.test(opened.mime)?h('img',{src:opened.url,alt:opened.name}):
        /^audio\//u.test(opened.mime)?h('audio',{src:opened.url,controls:true}):/^video\/(?:mp4|webm)$/u.test(opened.mime)?h('video',{src:opened.url,controls:true}):null),
      busy&&!opened&&h('small',{role:'status'},'正在读取文件…'),
      h('div',{className:'ys-row'},opened&&h('a',{href:opened.url,download:opened.name},'保存副本'),
        selected.imported===true&&button('移除导入附件',()=>{if(confirm('从当前附件库移除「'+selected.name+'」？'))remove(selected);},{'aria-label':'移除 '+selected.name}))),
    importOpen&&h('section',{className:'ys-media-import','aria-label':'导入文件',onKeyDown:event=>{if(!busy&&event.key==='Escape'){event.stopPropagation();closeImport();}}},
      h('label',null,'选择附件',h('input',{ref:chooser,type:'file',disabled:busy,onChange:e=>{setFile(e.target.files[0]??null);setMessage('');}})),
      file&&h('small',null,file.name+' · '+formatBytes(file.size)),
      invalid&&h('small',{role:'alert'},file.size<=0?'所选文件为空。':'文件超过 '+formatBytes(maxBytes)+' 上限。'),
      h('div',{className:'ys-row'},button('确认导入',upload,{disabled:busy||!file||Boolean(invalid)}),button('取消',closeImport))),
    message&&h('p',{role:'status'},message));
}

function MediaView({ sessionId, call, onActiveChange, embedded = false }) {
  const h = React.createElement, anchor = React.useRef(null), life = React.useRef(null), operation = React.useRef(null);
  const [open, setOpen] = React.useState(embedded), [data, setData] = React.useState(null), [error, setError] = React.useState(''), [message, setMessage] = React.useState(''), [busy, setBusy] = React.useState(false);
  const [loadError, setLoadError] = React.useState('');
  const [attachmentSource, setAttachmentSource] = React.useState(''), [attachments, setAttachments] = React.useState(null), [partIndex, setPartIndex] = React.useState('');
  const [file, setFile] = React.useState(null), [fileKey, setFileKey] = React.useState(0), [uploadProgress, setUploadProgress] = React.useState(null);
  const [backup, setBackup] = React.useState(''), [source, setSource] = React.useState(''), [destination, setDestination] = React.useState('');
  const [archiveMode,setArchiveMode]=React.useState('backup');
  React.useEffect(() => {
    const abort = new AbortController(); life.current = abort; let timer;
    setData(null); setError(''); setLoadError(''); setMessage(''); setBusy(false); setBackup(''); setSource(''); setDestination('');setArchiveMode('backup');
    setAttachmentSource(''); setAttachments(null); setPartIndex(''); setFile(null); setFileKey(n => n + 1); setUploadProgress(null);
    const refresh = async () => {
      try { const result = await call(sessionId, 'media-status', {}, abort.signal); if (!abort.signal.aborted) { setData(result); setLoadError(''); } }
      catch (e) { if (!abort.signal.aborted) setLoadError(e.message); }
      if (!abort.signal.aborted) timer = setTimeout(refresh, 2000);
    };
    if (open && sessionId) void refresh();
    return () => { abort.abort(); clearTimeout(timer); const pending = operation.current; pending?.abort(); if (operation.current === pending) operation.current = null; };
  }, [sessionId, open]);
  React.useEffect(() => { onActiveChange?.(open); return () => onActiveChange?.(false); }, [open]);
  const run = async (action, payload = {}, success = '已完成', execute) => {
    const scopeLife = life.current; if (!scopeLife || scopeLife.signal.aborted || operation.current) return;
    const abort = new AbortController(); operation.current = abort; const signal = AbortSignal.any([scopeLife.signal, abort.signal]);
    setBusy(true); setError(''); setMessage('');
    try {
      const result = execute ? await execute(signal) : await call(sessionId, action, payload, signal);
      if (!signal.aborted) setMessage(typeof success === 'function' ? success(result) : success);
    } catch (e) {
      if (!scopeLife.signal.aborted) {
        if (action === 'media-upload') setUploadProgress(null);
        if (e?.details?.cleanupComplete === false || e?.details?.incompleteDirectory || e?.details?.uploadCleanupConfirmed === false) {
          const leftover = e.details.incompleteDirectory;
          setError(e.message + (leftover && !e.message.includes(leftover) ? '；残留目录：' + leftover : ''));
        } else if (abort.signal.aborted) setMessage(['media-backup', 'media-restore'].includes(action) ? '已请求取消；请检查目标目录' : action === 'media-upload' ? '已请求取消；请检查附件状态' : '已请求取消');
        else setError(e.message);
      }
    } finally {
      if (operation.current === abort) operation.current = null;
      if (!scopeLife.signal.aborted) { setBusy(false); try { const result = await call(sessionId, 'media-status', {}, scopeLife.signal); if (!scopeLife.signal.aborted) setData(result); } catch (e) { if (!scopeLife.signal.aborted) setError(e.message); } }
    }
  };
  const loadParts = (id = attachmentSource, offset = 0) => run('media-parts', { sourceId: id, offset }, result => {
    setAttachmentSource(result.sourceId); setAttachments(result); setPartIndex(''); setFile(null); setFileKey(n => n + 1); setUploadProgress(null); return '附件已加载';
  });
  const selectedPart = attachments?.items.find(item => String(item.partIndex) === partIndex);
  const upload = () => {
    if (!file || !selectedPart?.canImport || !confirm('将所选文件补交到此附件？保留补交标记，不替换原始消息。')) return;
    return run('media-upload', {}, result => { setFile(null); setFileKey(n => n + 1); setAttachments(current => ({ ...current, items: current.items.map(item => item.partIndex === selectedPart.partIndex ? { ...item, origin: result.origin, retained: true, mimeType: result.mimeType } : item) })); return '文件已补交；请重新检查处理状态'; }, signal => uploadMediaFile({ file, sourceId: attachments.sourceId, partIndex: selectedPart.partIndex, mimeType: selectedPart.mimeType, sessionId, call, signal, maxBytes: data.limits.maxAssetBytes, onProgress: progress => { if (!signal.aborted) setUploadProgress(progress); } }));
  };
  const button = (label, fn, disabled = false) => h('button', { type: 'button', onClick: fn, disabled: busy || disabled }, label);
  const scanNames = { idle: '已完成', queued: '等待处理', scanning: '检查中', paused: '已暂停', attention: '需要处理', failed: '检查失败', closed: '已关闭' };
  const jobNames = { pending: '待处理', complete: '已保存', 'reference-only': '仅有引用', partial: '部分完成', failed: '处理失败', withdrawn: '来源已撤回' };
  const errors = { BATCH_LIMIT: '请继续补扫', MEDIA_MISSING: '请重新补交文件', INTEGRITY_ERROR: '文件损坏', PART_LIMIT: '附件数量超限', VAULT_BUSY: '媒体库正在使用', RECOVERY_BUSY: '补扫正在运行' };
  const counts = data?.progress.states ?? {};
  const pending = counts.pending ?? 0;
  const attention = (counts['reference-only'] ?? 0) + (counts.failed ?? 0) + (counts.partial ?? 0);
  const needsRepair = attention > 0 || !!data?.scan.error || (data?.scan.paused && data?.progress.undiscovered) || ['degraded', 'failed'].includes(data?.health?.state);
  const problemJobs = (data?.jobs ?? []).filter(job => ['pending', 'reference-only', 'partial', 'failed'].includes(job.state));
  const attachmentList = attachments && h('div', { className: 'ys-card', style: { minWidth: 0 } },
    h('select', { 'aria-label': '目标附件', style: { minWidth: 0, maxWidth: '100%' }, value: partIndex, disabled: busy, onChange: e => { setPartIndex(e.target.value); setFile(null); setFileKey(n => n + 1); setUploadProgress(null); } },
      h('option', { value: '' }, '选择附件'),
      ...attachments.items.map(item => h('option', { key: item.partIndex, value: String(item.partIndex) }, '附件 '+(item.partIndex + 1)+' · '+(item.name || ({ image: '图片', audio: '音频', video: '视频', file: '文件' }[item.type]))))),
    attachments.nextOffset !== null && button('下一页附件', () => loadParts(attachments.sourceId, attachments.nextOffset)),
    selectedPart && h('div', null,
      h('small', null, selectedPart.origin === 'owner-import' ? '用户补交' : selectedPart.canImport ? '仅有引用' : '内联附件'),
      button('检查文件', () => run('media-verify', { sourceId: attachments.sourceId, partIndex: selectedPart.partIndex }, result => ({ verified: '文件检查通过', missing: '文件缺失', corrupt: '文件损坏', 'not-retained': '尚未保存文件', 'source-unavailable': '来源已撤回', 'source-changed': '来源已变更' }[result.status] ?? '文件检查未完成'))),
      selectedPart.canImport && h(React.Fragment, null,
        h('input', { key: fileKey, type: 'file', 'aria-label': '补交文件', style: { width: '100%', minWidth: 0 }, disabled: busy, onChange: e => { setFile(e.target.files?.[0] ?? null); setUploadProgress(null); } }),
        file && h('small', { style: { overflowWrap: 'anywhere' } }, file.name+' · '+file.size+' 字节'),
        button('确认补交', upload, !file || file.size <= 0 || file.size > data.limits.maxAssetBytes),
        file && (file.size <= 0 || file.size > data.limits.maxAssetBytes) && h('small', { role: 'alert' }, '文件为空或超出单文件上限'),
        uploadProgress && h('div', { className: 'ys-row' }, h('progress', { 'aria-label': '上传进度', value: uploadProgress.received, max: uploadProgress.total }), h('small', null, Math.floor(uploadProgress.received / uploadProgress.total * 100)+'%'))),
      !selectedPart.canImport && h('small', null, '使用补扫保存内联附件')));
  const directoryField=(label,value,setValue)=>h('label',{style:{display:'grid',gap:4}},label,h('input',{'aria-label':label,value,onChange:e=>setValue(e.target.value),maxLength:3000}));
  const activeScan=['queued','scanning'].includes(data?.scan.state);
  return h('section', { className: 'ys-plugin', ref: anchor, style: embedded ? { minWidth: 0,width:'100%',overflowWrap:'anywhere' } : undefined, 'aria-label': '附件与备份' },
    !embedded && h('button', { type: 'button', disabled: !sessionId, onClick: () => setOpen(!open), 'aria-expanded': open }, '附件与备份'),
    open && h(embedded ? EmbeddedPanel : Panel, { anchor, label: '附件与备份', onClose: () => setOpen(false) },
      !embedded&&h('div', { className: 'ys-row' }, h('h3', null, '附件与备份'), button('关闭', () => setOpen(false))),
      (error || loadError) && h('div', { role: 'alert', className: 'ys-error' }, (error||loadError)==='请启用记忆和媒体功能'?'请在右上角「更多 → 功能开关」开启记忆和媒体。':(error || loadError)),
      message && h('div', { role: 'status' }, message),
      busy && h('div', { className: 'ys-row' }, h('span', null, '处理中…'), h('button', { type: 'button', onClick: () => operation.current?.abort() }, '取消操作')),
      !data && !error && !loadError && h('small', null, '读取附件状态…'),
      data && h(React.Fragment, null,
        h(MediaLibrary,{sessionId,call,maxBytes:data.limits.maxAssetBytes,onStored:stored=>setData(value=>value&&({...value,stored}))}),
        (pending>0||activeScan)&&h('p',{role:'status'},(activeScan?scanNames[data.scan.state]:'等待检查')+(pending?' · '+pending+' 条待处理':'')),
        needsRepair && h('details', { open: true }, h('summary', null, '附件需要处理'+(attention ? ' · '+attention+' 条' : '')),
          data.scan.error && h('small', { role: 'alert' }, errors[data.scan.error] ?? '检查失败，请重试'),
          h('div', { className: 'ys-row' },
            button(data.scan.paused ? '继续检查' : '补扫遗漏附件', () => run('media-scan', {}, '检查已启动'), ['queued', 'scanning'].includes(data.scan.state)),
            button('重新检查', () => { if (confirm('重新检查当前项目的全部附件？')) void run('media-recheck', { confirmed: true }, '检查已启动'); })),
          ...problemJobs.map(job => h('div', { className: 'ys-row', key: job.source_id }, h('small', null, (jobNames[job.state] ?? '待处理')+' · '+job.source_id.slice(0, 12)), button('检查来源附件', () => loadParts(job.source_id)))),
          h('details', null, h('summary', null, '按来源编号查找'), h('input', { 'aria-label': '附件来源编号', placeholder: '附件来源编号', value: attachmentSource, onChange: e => setAttachmentSource(e.target.value) }), button('查看附件', () => loadParts(), !attachmentSource.trim())),
          attachmentList),
        !needsRepair && h('details', null, h('summary', null, '检查历史消息中的附件'),
          button('开始检查', () => run('media-scan', {}, '检查已启动'), activeScan)),
        (data.observations>0||counts['reference-only']>0)&&h('small',null,'内容观察 '+(data.observations??0)+' 条 · 仅有引用 '+(counts['reference-only']??0)+' 条'),
        h('details', null, h('summary', null, '备份与恢复'),
          h('div',{style:{display:'grid',gap:8,maxWidth:'32rem',paddingBlock:'6px'}},
            h('label',null,'操作　',h('select',{value:archiveMode,disabled:busy,onChange:e=>setArchiveMode(e.target.value)},
              h('option',{value:'backup'},'创建备份'),h('option',{value:'restore'},'从备份恢复'))),
            archiveMode==='backup'?h(React.Fragment,null,directoryField('新备份目录',backup,setBackup),
              h('div',null,button('创建备份', () => run('media-backup', { directory: backup }, result => '备份已保存：'+result.directory), !backup.trim()))):
              h(React.Fragment,null,directoryField('备份来源目录',source,setSource),directoryField('新恢复目录',destination,setDestination),
                h('small', null, '数据恢复到新目录，随后可在「更多 → 自动化与存档」切换存档区。'),
                h('div',null,button('恢复备份', () => { if (confirm('将备份恢复到新目录？')) void run('media-restore', { directory: source, destination, confirmed: true }, result => '已恢复：'+result.directory); }, !source.trim() || !destination.trim()))))))));
}

function PersonaMediaView(props) {
  return React.createElement(React.Fragment, null, React.createElement(PersonaView, props), React.createElement(MediaView, props));
}

return {inject:["remote","slots"],apply:ctx=>mountUnifiedClient(ctx,"yunshuPersona",remoteSpec("yunshuPersona",z,createTypertRemoteInfo),[{id:"persona",label:"人格",View:PersonaView},{id:"media",label:"媒体",View:MediaView}],React)};
}});
// Generated by scripts/build.mjs. RemoteInfo implementation from the installed DeepSeek Harness SDK (MIT).
window.__ModuleLoader__.load({id:"@yunshu/dsh-desktop/internal-voice",factory:require=>{
const React=require("react");const ReactDOM=require("react-dom");const ReactDOMClient=require("react-dom/client");const {z}=require("zod");
// One source of truth for both Host and browser Remote descriptions.
function remoteSpec(namespace, z, createTypertRemoteInfo) {
  // z.json() validates correctly but its parsed record strips __proto__ keys.
  // Preserve arbitrary user JSON as data after validation, including backups.
  const json = z.custom(value => z.json().safeParse(value).success, { message: 'Invalid JSON' });
  const codec = (type, schema, jsonSchema) => ({ mode: 'strict', typeSymbol: '@yunshu/' + namespace + '#' + type, create: () => schema, jsonSchema });
  const parameter = (name, schema, jsonSchema, extras = {}) => {
    const c = codec(name, schema, jsonSchema);
    if (extras.source === 'lookup') c.typeSymbol = '@deepseek-ai/dsh-session/types#SessionId';
    return { name, source: 'json', codec: c, strictCodec: c, ...extras };
  };
  return createTypertRemoteInfo({
    package: ({ yunshuMemory: '@yunshu/dsh-memory', yunshuVoice: '@yunshu/dsh-voice', yunshuPersona: '@yunshu/dsh-persona' })[namespace],
    methods: { [namespace + '/request']: {
      service: namespace, description: 'User-owned Yunshu plugin operation', invocation: { kind: 'direct' },
      parameters: [
        parameter('agent', z.string(), { type: 'string' }, { wire: 'agentId', source: 'lookup', lookup: 'agent' }),
        parameter('action', z.string(), { type: 'string' }),
        parameter('payload', json, {}),
      ],
      cancellation: { parameter: 'signal' },
      result: codec('result', json, {}),
      sourceLocation: { file: 'packages/shared/remote-spec.mjs', line: 1, column: 1 },
    } },
  }, z);
}

const entryChipStyles = ".ys-plugin button.ysu-chip{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 20%,transparent));background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1;white-space:nowrap;cursor:pointer;transition:background .15s ease}.ys-plugin button.ysu-chip:hover{background:var(--dsw-alias-bg-layer-2,color-mix(in srgb,currentColor 10%,transparent))}.ys-plugin button.ysu-chip:disabled{opacity:.45;cursor:default}.ys-plugin button.ysu-chip svg{width:14px;height:14px;flex:0 0 auto;opacity:.85}.ys-plugin .ysu-chip-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary,#888);flex:0 0 auto}.ys-plugin .ysu-chip-dot[data-s=\"ok\"]{background:var(--dsw-alias-state-success-primary,#2e6b53)}.ys-plugin .ysu-chip-dot[data-s=\"work\"]{background:var(--dsw-alias-brand-primary,#356e75)}.ys-plugin .ysu-chip-dot[data-s=\"late\"]{background:var(--dsw-alias-state-error-primary,#9a4a4e)}";
const styles = ".ys-panel button[aria-pressed=\"true\"]{background:color-mix(in srgb,currentColor 12%,transparent);font-weight:600}.ys-panel .ys-primary{background:ButtonFace;color:ButtonText}" + '.ys-plugin{position:relative;display:inline-flex;color:inherit;font:inherit}.ys-plugin button,.ys-plugin input,.ys-plugin textarea,.ys-plugin select{font:inherit;color:inherit}.ys-plugin button{padding:6px 10px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:9px;background:transparent;cursor:pointer}.ys-plugin button:hover{background:color-mix(in srgb,currentColor 8%,transparent)}.ys-plugin button:disabled{opacity:.45;cursor:default}.ys-panel{position:absolute;bottom:calc(100% + 10px);left:0;z-index:40;width:min(520px,80vw);max-height:65vh;overflow:auto;padding:16px;border:1px solid color-mix(in srgb,currentColor 22%,transparent);border-radius:14px;background:Canvas;color:CanvasText;box-shadow:0 12px 36px #0003;display:grid;gap:10px}.ys-panel h3{font-size:15px;margin:0}.ys-panel small{opacity:.72}.ys-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.ys-panel textarea,.ys-panel input,.ys-panel select{box-sizing:border-box;border:1px solid color-mix(in srgb,currentColor 22%,transparent);border-radius:8px;padding:8px;background:transparent}.ys-panel textarea{width:100%;min-height:72px}.ys-card{padding:10px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:10px;display:grid;gap:7px}.ys-card p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}.ys-error{color:#b74435;white-space:pre-wrap}.ys-muted{opacity:.6}.ys-primary{font-weight:600}.ys-panel :focus-visible{outline:2px solid #687cf6;outline-offset:2px}' + ".ys-plugin select,\n.ys-panel select,\n.ys-plugin select option,\n.ys-panel select option,\n.ys-plugin select optgroup,\n.ys-panel select optgroup {\n  background-color: Canvas;\n  color: CanvasText;\n}\n\n.ys-plugin select:disabled,\n.ys-panel select:disabled,\n.ys-plugin select option:disabled,\n.ys-panel select option:disabled,\n.ys-plugin select optgroup:disabled,\n.ys-panel select optgroup:disabled {\n  color: GrayText;\n}\n" + entryChipStyles;
function Panel({ anchor, label, onClose, children }) {
  const ref = React.useRef(null), [position, setPosition] = React.useState(null);
  React.useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.current?.getBoundingClientRect(); if (!rect) return;
      const width = Math.min(540, window.innerWidth - 32), height = Math.min(600, Math.max(160, rect.top - 80), window.innerHeight - 96);
      setPosition({ position: 'fixed', left: Math.max(16, Math.min(rect.left, window.innerWidth - width - 16)), bottom: Math.max(16, window.innerHeight - rect.top + 10), width, maxHeight: height, boxSizing: 'border-box', zIndex: 900, fontFamily: 'inherit', fontSize: 13, background: 'var(--dsw-alias-bg-base, Canvas)', color: 'var(--dsw-alias-label-primary, CanvasText)' });
    };
    place(); window.addEventListener('resize', place); window.addEventListener('scroll', place, true);
    const key = event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } };
    const outside = event => { if (!ref.current?.contains(event.target) && !anchor.current?.contains(event.target)) onClose(); };
    document.addEventListener('keydown', key); document.addEventListener('pointerdown', outside);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); document.removeEventListener('keydown', key); document.removeEventListener('pointerdown', outside); };
  }, []);
  return ReactDOM.createPortal(React.createElement('section', { ref, className: 'ys-plugin ys-panel', role: 'region', 'aria-label': label, style: position ?? { visibility: 'hidden' } }, children), document.body);
}
async function mountClient(ctx, namespace, info, View, React) {
  const disposeRemote = await ctx.remote.$mount(info);
  let ui;
  try {
    ui = ctx.inject(['remote.' + namespace, 'slots'], inner => {
      const style = document.createElement('style'); style.textContent = styles; document.head.append(style);
      inner.effect(() => () => style.remove());
      const call = async (sessionId, action, payload = {}, signal) => {
        const result = await inner.remote[namespace].request(sessionId, action, payload, signal);
        if (!result.ok) { const error = new Error(result.error.message); error.code = result.error.code; throw error; }
        return result.value;
      };
      // 收进 dock 抽屉（embedded：只画面板、不画按钮）。dock 可能晚于本 bundle apply，先排队。
      const __dysEntry = { group: 'panel', id: namespace, label: ({ yunshuMemory: '记忆', yunshuPersona: '人格', yunshuVoice: '语音' })[namespace] || namespace, status: () => window.__yunshuHealth?.get(({ yunshuMemory: 'memory', yunshuPersona: 'persona', yunshuVoice: 'voice' })[namespace])?.state ?? 'unknown', describe: () => window.__yunshuHealth?.describe(({ yunshuMemory: 'memory', yunshuPersona: 'persona', yunshuVoice: 'voice' })[namespace]) ?? '健康状态未接通', render: dockProps => React.createElement(View, { sessionId: dockProps.sessionId, call, embedded: true }) };
      if (window.__yunshuDock?.register) { window.__yunshuDock.register(__dysEntry); } else { (window.__yunshuDockQueue = window.__yunshuDockQueue || []).push(__dysEntry); }
    });
    await ui;
  } catch (error) { await ui?.dispose(); await disposeRemote(); throw error; }
  return async () => { await ui.dispose(); await disposeRemote(); };
}

function pcmWave(samples, sampleRate, targetRate = 16000) {
  if (!(samples instanceof Float32Array) || !Number.isFinite(sampleRate) || sampleRate < targetRate) throw new Error('Invalid audio sample rate');
  const length = Math.floor(samples.length * targetRate / sampleRate);
  const out = new ArrayBuffer(44 + length * 2), view = new DataView(out);
  const ascii = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, 'RIFF'); view.setUint32(4, 36 + length * 2, true); ascii(8, 'WAVE'); ascii(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true); view.setUint32(28, targetRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  ascii(36, 'data'); view.setUint32(40, length * 2, true);
  // Average each input interval before downsampling, avoiding nearest-neighbour aliasing.
  for (let i = 0; i < length; i++) {
    const start = Math.floor(i * sampleRate / targetRate), end = Math.floor((i + 1) * sampleRate / targetRate);
    let sum = 0; for (let j = start; j < end; j++) sum += Number.isFinite(samples[j]) ? samples[j] : 0;
    const v = Math.max(-1, Math.min(1, sum / Math.max(1, end - start)));
    view.setInt16(44 + i * 2, Math.round(v * (v < 0 ? 32768 : 32767)), true);
  }
  return new Uint8Array(out);
}
function waveBase64(bytes) {
  let binary = ''; for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
class Recording {
  constructor({ onLimit = () => {}, onError = () => {}, autoStop = false, env = globalThis } = {}) {
    this.env = env; this.onLimit = onLimit; this.onError = onError; this.autoStop = autoStop;
    this.parts = []; this.frames = 0; this.cancelled = false; this.finished = false; this.voiced = 0; this.quiet = 0;
  }
  async start() {
    const e = this.env;
    if (!e.navigator?.mediaDevices?.getUserMedia || !e.AudioContext || !e.AudioWorkletNode) throw new Error('This desktop webview does not expose microphone AudioWorklet support');
    try {
      const stream = await e.navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (this.cancelled) { stream.getTracks().forEach(t => t.stop()); return; }
      this.stream = stream; this.context = new e.AudioContext();
      const source = "class YunshuCapture extends AudioWorkletProcessor { process(inputs) { const c=inputs[0]?.[0]; if(c) this.port.postMessage(c.slice()); return true; } } registerProcessor('yunshu-capture',YunshuCapture);";
      const url = e.URL.createObjectURL(new e.Blob([source], { type: 'text/javascript' }));
      try { await this.context.audioWorklet.addModule(url); } finally { e.URL.revokeObjectURL(url); }
      if (this.cancelled) { await this.dispose(); return; }
      this.sampleRate = this.context.sampleRate;
      this.node = new e.AudioWorkletNode(this.context, 'yunshu-capture');
      this.node.port.onmessage = event => {
        if (this.cancelled || this.finished) return;
        const part = new Float32Array(event.data); this.parts.push(part); this.frames += part.length;
        let energy = 0; for (const v of part) energy += v * v;
        if (Math.sqrt(energy / part.length) > 0.012) { this.voiced += part.length; this.quiet = 0; } else this.quiet += part.length;
        if (this.frames >= this.sampleRate * 60 || (this.autoStop && this.voiced > this.sampleRate * 0.25 && this.quiet > this.sampleRate * 1.1)) {
          this.finished = true; this.onLimit();
        }
      };
      this.node.onprocessorerror = () => { this.onError(new Error('Microphone audio processor failed')); void this.dispose(); };
      this.source = this.context.createMediaStreamSource(stream);
      this.gain = this.context.createGain(); this.gain.gain.value = 0;
      this.source.connect(this.node); this.node.connect(this.gain); this.gain.connect(this.context.destination);
      await this.context.resume();
    } catch (error) { await this.dispose(); throw error; }
  }
  async finish() {
    this.finished = true;
    const samples = new Float32Array(this.frames); let offset = 0;
    for (const part of this.parts) { samples.set(part, offset); offset += part.length; }
    const rate = this.sampleRate;
    await this.dispose();
    if (!rate || !samples.length) throw new Error('No audio recorded');
    return pcmWave(samples.subarray(0, rate * 60), rate);
  }
  async dispose() {
    this.cancelled = true;
    this.stream?.getTracks().forEach(t => t.stop()); this.stream = null;
    if (this.node) { this.node.port.onmessage = null; this.node.disconnect(); this.node = null; }
    this.source?.disconnect(); this.source = null; this.gain?.disconnect(); this.gain = null;
    const context = this.context; this.context = null;
    if (context && context.state !== 'closed') await context.close();
    this.parts = [];
  }
}
class LocalSpeaker {
  constructor(env = globalThis) { this.env = env; this.generation = 0; this.queue = []; this.speaking = false; this.owned = false; }
  stop() { this.generation++; this.queue = []; this.speaking = false; if (this.owned) this.env.speechSynthesis?.cancel(); this.owned = false; }
  speak(text) {
    const synth = this.env.speechSynthesis;
    const voices = synth?.getVoices().filter(v => v.localService) ?? [];
    const voice = voices.find(v => /^zh/i.test(v.lang)) ?? voices[0];
    if (!voice) throw new Error('No local system voice is available; install a Windows speech voice first');
    this.queue.push(...String(text).slice(0, 12000).match(/[^。！？.!?\n]{1,180}[。！？.!?\n]?/g) ?? []);
    if (this.queue.length > 150) this.queue = this.queue.slice(-150);
    const generation = this.generation;
    const next = () => {
      if (generation !== this.generation || !this.queue.length) { if (generation === this.generation) this.speaking = false; return; }
      const utterance = new this.env.SpeechSynthesisUtterance(this.queue.shift());
      utterance.voice = voice; utterance.lang = voice.lang;
      utterance.onend = next; utterance.onerror = () => this.stop();
      this.owned = true; this.speaking = true; synth.speak(utterance);
    };
    if (!this.speaking) next();
  }
}

// Browser-only orchestration primitives. Capture, VAD loading, transport and
// AudioContext scheduling are injected/owned by the host, not hidden here.
const VOICE_TIMING = Object.freeze({
  sampleRate: 16000, frameSamples: 320, frameMs: 20, preRollFrames: 20,
  activityIntervalMs: 50, speechThreshold: 0.025, bargeInThreshold: 0.06,
  speechStartFrames: 2, silenceMs: 650, minimumUtteranceMs: 180,
  maximumUtteranceMs: 20000, playbackGapMs: 2600,
  duckGain: 0.3, holdMs: 400, releaseAfterQuietMs: 300, rampSeconds: 0.03,
});

const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const generationValid = value => Number.isSafeInteger(value) && value >= 0;
const normalized = value => Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
const quantize = value => Math.round(normalized(value) * (value < 0 ? 32768 : 32767));

/** Stateful linear resampling: chunk boundaries cannot drop interpolation samples. */
class PcmFramer {
  constructor({ inputSampleRate = 16000, sampleRate = 16000, frameSamples = 320, maxInputSamples = 1048576 } = {}) {
    if (!Number.isFinite(inputSampleRate) || inputSampleRate < 8000 || inputSampleRate > 192000) throw new RangeError('Invalid input sample rate');
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000) throw new RangeError('Invalid output sample rate');
    if (!Number.isInteger(frameSamples) || frameSamples < 1 || frameSamples > 48000) throw new RangeError('Invalid frame size');
    if (!Number.isInteger(maxInputSamples) || maxInputSamples < 1) throw new RangeError('Invalid input bound');
    this.inputSampleRate = inputSampleRate; this.sampleRate = sampleRate;
    this.frameSamples = frameSamples; this.maxInputSamples = maxInputSamples;
    this.reset();
  }
  reset() {
    this.inputSamples = 0; this.outputSamples = 0; this.tail = 0;
    this.partial = new Int16Array(this.frameSamples); this.partialLength = 0;
  }
  push(samples) {
    if (!(samples instanceof Float32Array)) throw new TypeError('Expected Float32Array microphone samples');
    if (samples.length > this.maxInputSamples) throw new RangeError('Microphone chunk exceeds bound');
    if (!samples.length) return [];
    const before = this.inputSamples, end = before + samples.length, frames = [];
    const read = absolute => absolute < before ? this.tail : normalized(samples[absolute - before]);
    const ratio = this.inputSampleRate / this.sampleRate;
    while (true) {
      let position = this.outputSamples * ratio;
      const nearest = Math.round(position);
      if (Math.abs(position - nearest) < 1e-8) position = nearest;
      const left = Math.floor(position), fraction = position - left;
      if (left >= end || (fraction > 0 && left + 1 >= end)) break;
      const a = read(left), value = fraction ? a + (read(left + 1) - a) * fraction : a;
      this.partial[this.partialLength++] = quantize(value); this.outputSamples++;
      if (this.partialLength === this.frameSamples) {
        frames.push(this.partial); this.partial = new Int16Array(this.frameSamples); this.partialLength = 0;
      }
    }
    this.tail = normalized(samples[samples.length - 1]); this.inputSamples = end;
    return frames;
  }
  snapshot() { return { inputSamples: this.inputSamples, outputSamples: this.outputSamples, pendingSamples: this.partialLength }; }
}

/** Incremental text DELTAS, not cumulative transcript snapshots. */
class StreamingTextQueue {
  constructor({ maxSentence = 180, maxBuffered = 12000, maxQueued = 128 } = {}) {
    for (const value of [maxSentence, maxBuffered, maxQueued]) {
      if (!Number.isInteger(value) || value < 1) throw new RangeError('Invalid text queue bound');
    }
    this.maxSentence = maxSentence; this.maxBuffered = maxBuffered; this.maxQueued = maxQueued;
    this.clear();
  }
  clear() { this.buffer = ''; this.queue = []; this.closed = false; }
  push(delta, { final = false } = {}) {
    if (typeof delta !== 'string') throw new TypeError('Expected a text delta');
    if (this.closed) {
      if (!delta && final) return [];
      throw new Error('Speech text stream is already final');
    }
    const combined = this.buffer + delta, lastCode = combined.charCodeAt(combined.length - 1);
    const pendingSurrogate = !final && lastCode >= 0xd800 && lastCode <= 0xdbff ? combined.slice(-1) : '';
    const chars = Array.from(pendingSurrogate ? combined.slice(0, -1) : combined), produced = [];
    if (chars.length + pendingSurrogate.length > this.maxBuffered) throw new RangeError('Speech text buffer exceeds bound');
    let start = 0, i = 0;
    while (i < chars.length) {
      const ch = chars[i];
      let terminal = /[。！？!?；;\n]/u.test(ch);
      if (ch === '.') {
        const decimal = /[0-9]/u.test(chars[i - 1] || '') && /[0-9]/u.test(chars[i + 1] || '');
        terminal = !decimal && (i + 1 < chars.length || final);
      }
      if (terminal || i - start + 1 >= this.maxSentence) {
        let end = i + 1;
        if (terminal) {
          while (end < chars.length && /[。！？!?；;”’」』）)]/u.test(chars[end]) && end - start < this.maxSentence) end++;
        }
        const text = chars.slice(start, end).join('').trim();
        if (text) produced.push(text);
        start = end; i = end;
      } else i++;
    }
    let buffer = chars.slice(start).join('') + pendingSurrogate;
    if (final) { if (buffer.trim()) produced.push(buffer.trim()); buffer = ''; }
    if (this.queue.length + produced.length > this.maxQueued) throw new RangeError('Speech sentence queue exceeds bound');
    // Bounds fail atomically: existing text/queue is untouched until here.
    this.buffer = buffer; this.queue.push(...produced); this.closed = Boolean(final);
    return produced.slice();
  }
  shift() { return this.queue.shift(); }
  drain() { const result = this.queue; this.queue = []; return result; }
  snapshot() { return { bufferedCharacters: Array.from(this.buffer).length, queued: this.queue.length, closed: this.closed }; }
}

function copyPcmBytes(pcm) {
  if (pcm instanceof Int16Array) {
    const out = new Uint8Array(pcm.length * 2), view = new DataView(out.buffer);
    for (let i = 0; i < pcm.length; i++) view.setInt16(i * 2, pcm[i], true);
    return out;
  }
  if (pcm instanceof Uint8Array) return pcm.slice();
  if (pcm instanceof ArrayBuffer) return new Uint8Array(pcm.slice(0));
  throw new TypeError('Expected PCM bytes or Int16Array');
}

/** Validates order and ownership; does not itself schedule audible output. */
class OrderedPcmPlayback {
  constructor({ maxJobs = 256, maxSpeeches = 4096, maxChunkBytes = 1048576 } = {}) {
    for (const value of [maxJobs, maxSpeeches, maxChunkBytes]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('Invalid playback bound');
    }
    this.maxJobs = maxJobs; this.maxSpeeches = maxSpeeches; this.maxChunkBytes = maxChunkBytes;
    this.stop();
  }
  start({ sessionId, generation = 0 } = {}) {
    if (!identifier(sessionId) || !generationValid(generation)) throw new TypeError('Invalid playback session identity');
    this.stop(); this.sessionId = sessionId; this.generation = generation; this.running = true;
  }
  matches(meta) { return this.running && meta?.sessionId === this.sessionId && meta?.generation === this.generation; }
  acceptSpeech(meta) {
    if (!this.matches(meta) || !identifier(meta.speechId)) return false;
    if (meta.speechId === this.speechId) return true;
    if (this.retired.has(meta.speechId) || this.retired.size >= this.maxSpeeches) return false;
    if (this.speechId) this.retired.add(this.speechId);
    this.speechId = meta.speechId; this.jobs.clear(); this.activeJob = null;
    return true;
  }
  invalidateSpeech() {
    if (this.speechId) this.retired.add(this.speechId);
    this.speechId = null; this.jobs.clear(); this.activeJob = null;
  }
  stop() {
    this.running = false; this.sessionId = null; this.generation = null; this.speechId = null;
    this.jobs = new Map(); this.retired = new Set(); this.activeJob = null;
  }
  acceptAudio(meta) {
    if (!this.matches(meta)) return { accepted: false, reason: 'stale_session' };
    if (!this.speechId || meta.speechId !== this.speechId) return { accepted: false, reason: 'stale_speech' };
    const fail = reason => { this.invalidateSpeech(); return { accepted: false, reason, stop: true }; };
    if (!identifier(meta.speechJobId) || !Number.isSafeInteger(meta.sequence) || meta.sequence < 0) return fail('invalid_audio_identity');
    if (meta.encoding !== 'pcm_s16le' || meta.channels !== 1 || !Number.isInteger(meta.sampleRate) || meta.sampleRate < 8000 || meta.sampleRate > 48000) return fail('invalid_audio_format');
    const bytes = meta.pcm?.byteLength;
    if (!Number.isSafeInteger(bytes) || !bytes || bytes % 2 || bytes > this.maxChunkBytes) return fail('invalid_audio_size');
    let pcm;
    try { pcm = copyPcmBytes(meta.pcm); } catch { return fail('invalid_audio_format'); }
    const previous = this.jobs.get(meta.speechJobId);
    if (previous?.final) return fail('finalized_job');
    if (meta.sequence !== (previous?.nextSequence ?? 0)) return fail('audio_sequence');
    if (previous && previous.sampleRate !== meta.sampleRate) return fail('audio_format_changed');
    if (!previous && this.jobs.size >= this.maxJobs) return fail('audio_job_limit');
    if (this.activeJob && this.activeJob !== meta.speechJobId) return fail('audio_job_interleaving');
    const final = meta.final === true;
    this.jobs.set(meta.speechJobId, { nextSequence: meta.sequence + 1, sampleRate: meta.sampleRate, final });
    this.activeJob = final ? null : meta.speechJobId;
    const chunk = {
      sessionId: this.sessionId, generation: this.generation, speechId: this.speechId,
      speechJobId: meta.speechJobId, sequence: meta.sequence, sampleRate: meta.sampleRate,
      channels: 1, encoding: 'pcm_s16le', pcm, final,
    };
    return { accepted: true, chunk };
  }
  accept(meta) { return this.acceptAudio(meta); }
  snapshot() { return { running: this.running, speechId: this.speechId, jobs: this.jobs.size, retiredSpeeches: this.retired.size }; }
}

/**
 * Event-driven capture/turn/speech orchestration. VAD recognizes speech, not a
 * person's identity. With no VAD, RMS candidates require ASR confirmation to
 * interrupt playback. No provider, microphone, timer or network is created here.
 */
class StreamingVoiceEngine {
  constructor({ onEvent = () => {}, vad = null, clock = () => globalThis.performance?.now() ?? Date.now(), timing = {}, maxVadQueue = 256, maxPendingTurns = 8, playback = {} } = {}) {
    if (typeof onEvent !== 'function' || typeof clock !== 'function') throw new TypeError('Expected event callback and clock');
    if (vad !== null && typeof vad?.push !== 'function') throw new TypeError('VAD must expose push(Int16Array)');
    this.timing = Object.freeze({ ...VOICE_TIMING, ...timing });
    for (const value of Object.values(this.timing)) if (!Number.isFinite(value) || value < 0) throw new RangeError('Invalid voice timing');
    if (this.timing.sampleRate !== 16000 || this.timing.frameSamples !== 320 || this.timing.frameMs !== 20) throw new RangeError('Capture contract is 16 kHz / 320 samples / 20 ms');
    if (!Number.isInteger(this.timing.preRollFrames) || this.timing.preRollFrames < 1 || this.timing.preRollFrames > 200 || this.timing.activityIntervalMs < 20 || !Number.isInteger(this.timing.speechStartFrames) || this.timing.speechStartFrames < 1 || this.timing.maximumUtteranceMs < this.timing.minimumUtteranceMs || this.timing.duckGain > 1) throw new RangeError('Invalid segmentation timing');
    if (!Number.isSafeInteger(maxVadQueue) || maxVadQueue < 1 || !Number.isSafeInteger(maxPendingTurns) || maxPendingTurns < 1) throw new RangeError('Invalid VAD queue bound');
    this.onEvent = onEvent; this.vad = vad; this.clock = clock;
    this.maxVadQueue = maxVadQueue; this.maxPendingTurns = maxPendingTurns;
    this.playback = new OrderedPcmPlayback(playback); this.text = new StreamingTextQueue();
    this.running = false; this.sessionId = null; this.generation = null;
    this._epoch = 0; this._nextGeneration = 0; this._identities = new Set();
    this._cleanups = new Set(); this._vadQueue = []; this._vadBusy = null;
    this._preroll = []; this._turns = new Map(); this._recentTurns = new Map();
    this._turn = null; this._duck = null; this._playbackActive = false; this._lastPlaybackAt = null;
    this._capturedMs = 0; this._startAt = 0; this._frameCounter = 0;
  }
  _emit(type, data = {}) {
    const event = { type, sessionId: this.sessionId, generation: this.generation, ...data };
    // A UI exception must not corrupt capture ownership or leak resources.
    try { this.onEvent(event); } catch (error) { this.lastListenerError = error; }
    return event;
  }
  _now() {
    const value = this.clock();
    return Math.max(Number.isFinite(value) ? value : this._startAt, this._startAt + this._capturedMs);
  }
  _owned(turn) { return this.running && turn?.epoch === this._epoch && !turn.closed; }
  start({ sessionId, inputSampleRate = 16000, generation = this._nextGeneration } = {}) {
    if (!identifier(sessionId) || !generationValid(generation)) throw new TypeError('Invalid voice session identity');
    const key = JSON.stringify([sessionId, generation]);
    if (this._identities.has(key)) throw new Error('Cannot reuse a voice session generation');
    if (this._identities.size >= 4096) throw new RangeError('Session identity history exhausted; create a new engine');
    const framer = new PcmFramer({ inputSampleRate });
    const now = this.clock(); if (!Number.isFinite(now)) throw new TypeError('Clock must return finite milliseconds');
    if (this.running) void this.stop('restart');
    this._epoch++; this._identities.add(key); this._nextGeneration = Math.max(this._nextGeneration, generation + 1);
    this.sessionId = sessionId; this.generation = generation; this.running = true; this.framer = framer;
    this._startAt = now; this._capturedMs = 0; this._frameCounter = 0; this._turnCounter = 0;
    this._nextActivityAt = this.timing.activityIntervalMs; this._activityEnergy = 0; this._activitySamples = 0; this._loudStreak = 0;
    this._preroll = []; this._turns = new Map(); this._recentTurns = new Map(); this._turn = null;
    this._vadEnabled = Boolean(this.vad); this._vadQueue = [];
    this._duck = null; this._playbackActive = false; this._lastPlaybackAt = null;
    this._textSequence = 0; this._textEnded = false; this.text.clear();
    this.playback.start({ sessionId, generation });
    this._emit('session_start', { sampleRate: 16000, inputSampleRate, frameMs: 20, humanVad: this._vadEnabled });
    if (!this._vadEnabled) this._emit('warning', { code: 'vad_unavailable', message: 'RMS candidates use ASR confirmation; no human-speech VAD is loaded.' });
    return { sessionId, generation, sampleRate: 16000, frameMs: 20 };
  }
  push(samples) {
    if (!this.running) return 0;
    const epoch = this._epoch, frames = this.framer.push(samples); let count = 0;
    if (frames.length) {
      // A session may be opened for TTS long before microphone permission is
      // granted. Anchor capture at its first PCM frame, not at session creation.
      const wallNow = this.clock(), expected = this._startAt + this._capturedMs;
      if (Number.isFinite(wallNow) && !this._frameCounter) this._startAt = Math.max(this._startAt, wallNow);
      else if (Number.isFinite(wallNow) && wallNow - expected > 250) {
        // A suspended device cannot splice old preroll or a half-utterance into
        // a new live capture interval. Pending VAD remains owned by its old turn.
        this._endTurn('capture_gap'); this._preroll = [];
        this._loudStreak = 0; this._activityEnergy = 0; this._activitySamples = 0;
        this._startAt += wallNow - expected;
        this._emit('warning', { code: 'capture_gap', message: 'A capture gap ended the previous audio turn.' });
      }
    }
    for (const pcm of frames) {
      if (!this.running || epoch !== this._epoch) break;
      this._processFrame(pcm); count++;
    }
    return count;
  }
  _isAudible(now = this._now()) {
    return Boolean(this.playback.speechId && (this._playbackActive || (this._lastPlaybackAt !== null && now - this._lastPlaybackAt <= this.timing.playbackGapMs)));
  }
  setPlaybackActive(active) {
    if (!this.running) return;
    if (active || this._playbackActive) this._lastPlaybackAt = this._now();
    this._playbackActive = Boolean(active);
  }
  tick(now = this._now()) {
    if (!this.running || !Number.isFinite(now)) return;
    if (this._duck && now - this._duck.lastAt >= this.timing.releaseAfterQuietMs) this._restoreGain();
  }
  _processFrame(pcm) {
    const epoch = this._epoch; this._capturedMs += 20; this._frameCounter++;
    const at = this._startAt + this._capturedMs;
    let energy = 0; for (const sample of pcm) energy += (sample / 32768) ** 2;
    const rms = Math.sqrt(energy / pcm.length);
    const threshold = this._isAudible(at) ? this.timing.bargeInThreshold : this.timing.speechThreshold;
    const frame = { pcm, at, index: this._frameCounter, loud: rms >= threshold, pending: this._vadEnabled, human: false, turn: null };
    this.tick(at);
    if (!this.running || epoch !== this._epoch) return;
    if (this._turn) this._attachFrame(this._turn, frame);
    else {
      this._preroll.push(frame);
      if (this._preroll.length > this.timing.preRollFrames) this._preroll.shift();
    }
    this._activityEnergy += energy; this._activitySamples += pcm.length;
    if (this._capturedMs >= this._nextActivityAt) {
      const activityRms = Math.sqrt(this._activityEnergy / this._activitySamples);
      this._activityEnergy = 0; this._activitySamples = 0;
      while (this._nextActivityAt <= this._capturedMs) this._nextActivityAt += this.timing.activityIntervalMs;
      this._loudStreak = activityRms >= threshold ? this._loudStreak + 1 : 0;
      if (!this._turn && this._loudStreak >= this.timing.speechStartFrames) this._beginTurn();
    }
    if (!this.running || epoch !== this._epoch) return;
    if (this._vadEnabled) this._enqueueVad(frame);
    else frame.pending = false;
    const turn = this._turn;
    if (!this._owned(turn)) return;
    this._flushTurn(turn);
    const duration = at - turn.firstAt + 20;
    if (duration >= this.timing.maximumUtteranceMs) this._endTurn('max_duration');
    else if (at - turn.lastLoudAt >= this.timing.silenceMs) this._endTurn('silence');
  }
  _attachFrame(turn, frame) {
    frame.turn = turn; turn.held.push(frame); turn.frameCount++; turn.lastAt = frame.at;
    if (frame.pending) turn.pendingVad++;
    if (frame.loud) { turn.voicedMs += 20; turn.lastLoudAt = frame.at; }
  }
  _beginTurn() {
    if (this._turns.size >= this.maxPendingTurns) this._fallbackVad('vad_pending_turn_limit');
    const frames = this._preroll; this._preroll = [];
    const turn = {
      epoch: this._epoch, turnId: 'turn-' + this.generation + '-' + (++this._turnCounter),
      firstAt: frames[0]?.at ?? this._now(), lastAt: this._now(), lastLoudAt: this._now(),
      frameCount: 0, voicedMs: 0, sequence: 0, held: [], pendingVad: 0,
      confirmed: false, fallback: !this._vadEnabled, ended: false, closed: false,
      interruptSpeechId: this._isAudible() ? this.playback.speechId : null,
    };
    this._turn = turn; this._turns.set(turn.turnId, turn);
    for (const frame of frames) this._attachFrame(turn, frame);
    this._emit('turn_start', { turnId: turn.turnId, sampleRate: 16000, frameMs: 20, preRollFrames: frames.length, humanVad: false });
    if (!this._owned(turn)) return;
    const humanFrame = frames.find(frame => frame.human);
    if (humanFrame) this._confirmVad(turn, humanFrame);
    this._flushTurn(turn);
  }
  _flushTurn(turn) {
    if (!this._owned(turn) || (!turn.confirmed && !turn.fallback)) return;
    while (turn.held.length && this._owned(turn)) {
      const frame = turn.held.shift();
      this._emit('audio_frame', {
        turnId: turn.turnId, sequence: turn.sequence++, pcm: frame.pcm.slice(),
        sampleRate: 16000, channels: 1, encoding: 'pcm_s16le', frameMs: 20, humanVad: turn.confirmed,
      });
    }
  }
  _endTurn(reason) {
    const turn = this._turn;
    if (!this._owned(turn)) return;
    this._turn = null; this._loudStreak = 0; turn.ended = true; turn.reason = reason;
    this._tryFinalize(turn);
  }
  _tryFinalize(turn) {
    if (!this._owned(turn) || !turn.ended) return;
    if (turn.voicedMs < this.timing.minimumUtteranceMs) return this._finalize(turn, 'too_short');
    if (turn.confirmed || turn.fallback) { this._flushTurn(turn); return this._finalize(turn); }
    if (!turn.pendingVad) this._finalize(turn, 'no_human_speech');
  }
  _finalize(turn, discarded = null) {
    if (!this._owned(turn)) return;
    turn.closed = true; turn.held = []; this._turns.delete(turn.turnId);
    this._recentTurns.set(turn.turnId, { ...turn, discarded, held: [] });
    while (this._recentTurns.size > 16) this._recentTurns.delete(this._recentTurns.keys().next().value);
    this._emit(discarded ? 'turn_discarded' : 'turn_end', {
      turnId: turn.turnId, frameCount: turn.frameCount, emittedFrames: turn.sequence,
      durationMs: turn.lastAt - turn.firstAt + 20, voicedMs: turn.voicedMs,
      reason: discarded || turn.reason, humanVad: turn.confirmed,
    });
  }
  _enqueueVad(frame) {
    if (this._vadQueue.length >= this.maxVadQueue) { this._fallbackVad('vad_backlog'); return; }
    this._vadQueue.push({ frame, epoch: this._epoch }); this._pumpVad();
  }
  _pumpVad() {
    if (this._vadBusy || !this.running || !this._vadEnabled) return;
    while (this._vadQueue.length && !this._vadBusy && this.running && this._vadEnabled) {
      const job = this._vadQueue.shift();
      if (job.epoch !== this._epoch || !job.frame) continue;
      let result;
      try { result = this.vad.push(job.frame.pcm.slice()); }
      catch { this._fallbackVad('vad_failed'); return; }
      if (result && typeof result.then === 'function') {
        this._vadBusy = job;
        Promise.resolve(result).then(value => this._settleVad(job, value), () => {
          if (this.running && job.epoch === this._epoch) this._fallbackVad('vad_failed');
        }).finally(() => {
          if (this._vadBusy === job) this._vadBusy = null;
          this._pumpVad();
        });
      } else this._settleVad(job, result);
    }
  }
  _settleVad(job, result) {
    if (!this.running || job.epoch !== this._epoch || !job.frame || !this._vadEnabled) return;
    if (result != null && (typeof result !== 'object' || typeof result.speech !== 'boolean')) { this._fallbackVad('vad_invalid_result'); return; }
    const frame = job.frame, turn = frame.turn;
    frame.pending = false; frame.human = result?.speech === true;
    frame.score = Number.isFinite(result?.score) ? result.score : null;
    if (turn && !turn.closed) {
      turn.pendingVad = Math.max(0, turn.pendingVad - 1);
      if (frame.human) this._confirmVad(turn, frame);
      this._tryFinalize(turn);
    }
  }
  _confirmVad(turn, frame) {
    if (!this._owned(turn)) return;
    if (!turn.confirmed) {
      turn.confirmed = true;
      this._emit('turn_confirmed', { turnId: turn.turnId, source: 'human_vad', score: frame.score ?? null, humanVad: true });
      this._flushTurn(turn);
    }
    // Delayed or ended-turn classifications may authorize ASR buffering, never
    // stop a newer response. A decision > 250 ms behind capture is not live.
    const now = this._now();
    if (!this._owned(turn) || turn !== this._turn || turn.ended || now - frame.at > 250 || !turn.interruptSpeechId || turn.interruptSpeechId !== this.playback.speechId || !this._isAudible(now)) return;
    if (!this._duck || this._duck.turnId !== turn.turnId || now - this._duck.lastAt >= this.timing.releaseAfterQuietMs) {
      this._restoreGain();
      this._duck = { turnId: turn.turnId, speechId: this.playback.speechId, firstAt: now, lastAt: now };
      this._emit('playback_gain', { gain: this.timing.duckGain, rampSeconds: this.timing.rampSeconds, speechId: this.playback.speechId });
    } else this._duck.lastAt = now;
    if (this._duck && now - this._duck.firstAt >= this.timing.holdMs) this._interruptPlayback('human_speech', turn.interruptSpeechId);
  }
  _fallbackVad(code) {
    if (!this._vadEnabled) return;
    this._vadEnabled = false; this._vadQueue = [];
    this._restoreGain();
    this._emit('warning', { code, message: 'Human-speech VAD unavailable; using ASR-confirmed candidates.', humanVad: false });
    for (const turn of [...this._turns.values()]) {
      turn.pendingVad = 0; turn.fallback = true;
      this._flushTurn(turn); this._tryFinalize(turn);
    }
  }
  _restoreGain() {
    if (!this._duck) return;
    const speechId = this._duck.speechId; this._duck = null;
    this._emit('playback_gain', { gain: 1, rampSeconds: this.timing.rampSeconds, speechId });
  }
  _interruptPlayback(reason, speechId = this.playback.speechId, notifyRemote = true) {
    if (!speechId || speechId !== this.playback.speechId) return false;
    this.playback.invalidateSpeech(); this.text.clear(); this._textSequence = 0; this._textEnded = false;
    this._playbackActive = false; this._lastPlaybackAt = null;
    this._emit('playback_stop', { reason, speechId, intent: 'stop_playback', notifyRemote });
    this._restoreGain(); return true;
  }
  stopPlayback(reason = 'user_stop') {
    if (!this.running) return false;
    return this._interruptPlayback(reason, this.playback.speechId, false);
  }
  confirmTranscript({ sessionId, generation, turnId, text } = {}) {
    if (!this.running || sessionId !== this.sessionId || generation !== this.generation || typeof text !== 'string' || !text.trim()) return false;
    const turn = this._turns.get(turnId) || this._recentTurns.get(turnId);
    if (!turn || turn.epoch !== this._epoch || turn.discarded) return false;
    this._emit('transcript_confirmed', { turnId, source: 'asr', humanVad: turn.confirmed });
    if (turn.interruptSpeechId === this.playback.speechId && this._isAudible()) this._interruptPlayback('asr_confirmed', turn.interruptSpeechId);
    return true;
  }
  acceptSpeech(meta) {
    if (!this.running) return false;
    const previous = this.playback.speechId;
    if (!this.playback.acceptSpeech(meta)) return false;
    if (previous === meta.speechId) return true;
    this.text.clear(); this._textSequence = 0; this._textEnded = false;
    this._playbackActive = false; this._lastPlaybackAt = null; this._restoreGain();
    if (previous) this._emit('playback_stop', { reason: 'speech_replaced', speechId: previous, intent: 'stop_playback', notifyRemote: false });
    return true;
  }
  acceptAudio(meta) {
    if (!this.running) return { accepted: false, reason: 'session_stopped' };
    const speechId = this.playback.speechId, result = this.playback.acceptAudio(meta);
    if (result.accepted) {
      this._lastPlaybackAt = this._now();
      this._emit('playback_audio', { ...result.chunk, pcm: result.chunk.pcm.slice() });
    } else if (result.stop) {
      this._playbackActive = false; this._lastPlaybackAt = null; this.text.clear(); this._restoreGain();
      this._emit('playback_stop', { reason: result.reason, speechId, intent: 'stop_playback', notifyRemote: false });
    }
    return result;
  }
  pushText(delta, { final = false, sessionId = this.sessionId, generation = this.generation, speechId = this.playback.speechId } = {}) {
    if (!this.running || sessionId !== this.sessionId || generation !== this.generation || !speechId || speechId !== this.playback.speechId) return [];
    const sentences = this.text.push(delta, { final }); this.text.drain();
    const epoch = this._epoch, events = [];
    for (let i = 0; i < sentences.length; i++) {
      if (!this.running || epoch !== this._epoch || speechId !== this.playback.speechId) break;
      events.push(this._emit('speech_text', { speechId, sequence: this._textSequence++, text: sentences[i], final: Boolean(final && i === sentences.length - 1) }));
    }
    if (final && !this._textEnded && this.running && epoch === this._epoch && speechId === this.playback.speechId) {
      this._textEnded = true; this._emit('speech_text_end', { speechId, sentenceCount: this._textSequence });
    }
    return events;
  }
  ownCleanup(fn) {
    if (typeof fn !== 'function') throw new TypeError('Expected cleanup function');
    this._cleanups.add(fn); return () => this._cleanups.delete(fn);
  }
  stop(reason = 'stopped') {
    const wasRunning = this.running, sessionId = this.sessionId, generation = this.generation, speechId = this.playback.speechId;
    this.running = false; this._epoch++;
    this._preroll = []; this._vadQueue = [];
    if (this._vadBusy) this._vadBusy.frame = null;
    for (const turn of this._turns.values()) { turn.closed = true; turn.held = []; }
    this._turns.clear(); this._recentTurns.clear(); this._turn = null;
    this.framer?.reset(); this.text.clear(); this.playback.stop();
    this._vadEnabled = false; this._capturedMs = 0; this._frameCounter = 0;
    this._activityEnergy = 0; this._activitySamples = 0; this._loudStreak = 0;
    this._playbackActive = false; this._lastPlaybackAt = null; this._restoreGain();
    if (wasRunning) {
      this._emit('playback_stop', { reason, speechId, intent: 'stop_playback', notifyRemote: false });
      this._emit('session_stop', { reason });
    }
    const cleanups = [...this._cleanups]; this._cleanups.clear();
    return Promise.allSettled(cleanups.map(fn => Promise.resolve().then(fn))).then(results => {
      for (const result of results) if (result.status === 'rejected') this._emit('warning', { sessionId, generation, code: 'cleanup_failed', message: 'An owned resource failed to clean up.' });
      return results;
    });
  }
  snapshot() {
    return {
      running: this.running, sessionId: this.sessionId, generation: this.generation,
      capturedFrames: this._frameCounter, preRollFrames: this._preroll.length,
      activeTurnId: this._turn?.turnId ?? null, pendingTurns: this._turns.size,
      vadEnabled: this._vadEnabled === true, queuedVadFrames: this._vadQueue.length,
      vadInFlight: Boolean(this._vadBusy?.epoch === this._epoch),
      gain: this._duck ? this.timing.duckGain : 1,
      text: this.text.snapshot(), playback: this.playback.snapshot(),
    };
  }
}

class StreamingMicrophone {
  constructor({ onSamples, onError = () => {}, env = globalThis, context = null }) { this.onSamples = onSamples; this.onError = onError; this.env = env; this.sharedContext = context; this.stopped = false; }
  async start() {
    const e = this.env;
    if (!e.navigator?.mediaDevices?.getUserMedia || !e.AudioContext || !e.AudioWorkletNode) throw new Error('无法使用麦克风');
    try {
      const stream = await e.navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (this.stopped) { stream.getTracks().forEach(track => track.stop()); return null; }
      this.echoCancellation = stream.getAudioTracks?.()[0]?.getSettings?.().echoCancellation === true;
      this.trackCleanups = [];
      for (const track of stream.getTracks()) {
        const ended = () => { if (!this.stopped) { this.onError(new Error('麦克风已断开')); void this.stop(); } };
        const muted = () => { if (!this.stopped) { this.onError(new Error('麦克风已静音')); void this.stop(); } };
        track.addEventListener?.('ended', ended); track.addEventListener?.('mute', muted);
        this.trackCleanups.push(() => { track.removeEventListener?.('ended', ended); track.removeEventListener?.('mute', muted); });
      }
      this.stream = stream; const context = this.context = this.sharedContext ?? new e.AudioContext();
      const source = "class YunshuStream extends AudioWorkletProcessor { process(inputs) { const samples=inputs[0]?.[0]; if(samples) this.port.postMessage(samples.slice()); return true; } } registerProcessor('yunshu-stream',YunshuStream);";
      const url = e.URL.createObjectURL(new e.Blob([source], { type: 'text/javascript' }));
      try { await context.audioWorklet.addModule(url); } finally { e.URL.revokeObjectURL(url); }
      if (this.stopped) { await this.stop(); return null; }
      this.input = context.createMediaStreamSource(stream); this.node = new e.AudioWorkletNode(context, 'yunshu-stream');
      this.node.port.onmessage = event => { if (!this.stopped) this.onSamples(new Float32Array(event.data), context.sampleRate); };
      this.node.onprocessorerror = () => { this.onError(new Error('麦克风处理失败')); void this.stop(); };
      this.mute = context.createGain(); this.mute.gain.value = 0;
      this.input.connect(this.node); this.node.connect(this.mute); this.mute.connect(context.destination);
      await context.resume(); return context.sampleRate;
    } catch (error) { await this.stop(); throw error; }
  }
  async stop() {
    this.stopped = true; for (const cleanup of this.trackCleanups ?? []) cleanup(); this.trackCleanups = [];
    this.stream?.getTracks().forEach(track => track.stop()); this.stream = null;
    if (this.node) { this.node.port.onmessage = null; this.node.disconnect(); this.node = null; }
    this.input?.disconnect(); this.input = null; this.mute?.disconnect(); this.mute = null;
    const context = this.context; this.context = null;
    if (context && !this.sharedContext && context.state !== 'closed') await context.close();
  }
}
class PcmOutput {
  constructor({ env = globalThis, onActive = () => {} } = {}) { this.env = env; this.onActive = onActive; this.sources = new Set(); this.context = null; this.nextTime = 0; this.generation = 0; }
  async ready() {
    if (!this.env.AudioContext) throw new Error('无法使用扬声器');
    if (!this.context) { this.context = new this.env.AudioContext(); this.gain = this.context.createGain(); this.gain.connect(this.context.destination); }
    await this.context.resume();
  }
  setGain(gain, seconds = 0.03) {
    if (!this.context) return;
    this.gain.gain.cancelScheduledValues(this.context.currentTime);
    this.gain.gain.setTargetAtTime(Math.max(0, Math.min(1, gain)), this.context.currentTime, seconds);
  }
  play(bytes, sampleRate) {
    if (!this.context || this.context.state === 'closed') throw new Error('扬声器未就绪');
    if (!(bytes instanceof Uint8Array) || bytes.byteLength % 2 || sampleRate < 8000 || sampleRate > 48000) throw new Error('播放音频格式无效');
    if (!bytes.length) return;
    const context = this.context, start = Math.max(context.currentTime + 0.02, this.nextTime);
    if (start - context.currentTime > 45) throw new Error('播放队列已满');
    const audio = context.createBuffer(1, bytes.length / 2, sampleRate), channel = audio.getChannelData(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < channel.length; i++) channel[i] = view.getInt16(i * 2, true) / 32768;
    const source = context.createBufferSource(), generation = this.generation;
    source.buffer = audio; source.connect(this.gain); this.sources.add(source); this.onActive(true);
    source.onended = () => { source.disconnect(); this.sources.delete(source); if (generation === this.generation && !this.sources.size) this.onActive(false); };
    source.start(start); this.nextTime = start + audio.duration;
  }
  stop() {
    this.generation++; for (const source of this.sources) { source.onended = null; try { source.stop(); } catch {} source.disconnect(); }
    this.sources.clear(); this.nextTime = 0; this.setGain(1); this.onActive(false);
  }
  async close() { this.stop(); const context = this.context; this.context = null; if (context && context.state !== 'closed') await context.close(); }
}
function base64Pcm(value) {
  const binary = atob(value), bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Browser-compatible Silero v6 stateful inference. Model/runtime are injected;
// input is 16 kHz signed PCM, not a speaker identity or biometric embedding.
const SILERO_INPUT = Object.freeze({ sampleRate: 16000, frameSamples: 512, contextSamples: 64, stateShape: [2, 1, 128] });
class SileroVad {
  static async create({ ort, model, speechThreshold = 0.5, confirmFrames = 2, signal } = {}) {
    if (!ort?.Tensor || !ort?.InferenceSession || !(model instanceof Uint8Array)) throw new TypeError('人声检测资源无效');
    if (!Number.isFinite(speechThreshold) || speechThreshold <= 0 || speechThreshold >= 1 || !Number.isInteger(confirmFrames) || confirmFrames < 1 || confirmFrames > 10) throw new TypeError('人声检测参数无效');
    signal?.throwIfAborted();
    const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    if (signal?.aborted) { await session.release(); signal.throwIfAborted(); }
    if (!['input', 'state', 'sr'].every(name => session.inputNames.includes(name)) || !['output', 'stateN'].every(name => session.outputNames.includes(name))) { await session.release(); throw new Error('人声检测模型接口不匹配'); }
    const detector = new SileroVad(ort, session, speechThreshold, confirmFrames);
    if (signal) { detector.abortHandler = () => { void detector.dispose().catch(() => {}); }; detector.signal = signal; signal.addEventListener('abort', detector.abortHandler, { once: true }); }
    return detector;
  }
  constructor(ort, session, threshold, confirmFrames) {
    this.ort = ort; this.session = session; this.threshold = threshold; this.confirmFrames = confirmFrames;
    this.queue = Promise.resolve(); this.queuedSamples = 0; this.epoch = 0; this.disposed = false;
    this._clear();
  }
  _clear() { this.state = new Float32Array(256); this.context = new Float32Array(64); this.pending = []; this.voicedRun = 0; }
  reset() { this.epoch++; this._clear(); }
  push(samples) {
    if (this.disposed) return Promise.resolve(null);
    if (!(samples instanceof Int16Array) || samples.length > 16000 || this.queuedSamples + samples.length > 16000 * 2) return Promise.reject(new Error('人声检测队列已满'));
    const epoch = this.epoch, copy = samples.slice(); this.queuedSamples += copy.length;
    const job = this.queue.then(async () => {
      if (this.disposed || epoch !== this.epoch) return null;
      for (const sample of copy) this.pending.push(sample / 32768);
      let result = null;
      while (this.pending.length >= 512 && !this.disposed && epoch === this.epoch) {
        const frame = Float32Array.from(this.pending.splice(0, 512));
        const input = new Float32Array(576); input.set(this.context); input.set(frame, 64);
        const tensors = { input: new this.ort.Tensor('float32', input, [1, 576]), state: new this.ort.Tensor('float32', this.state, [2, 1, 128]), sr: new this.ort.Tensor('int64', BigInt64Array.from([16000n]), []) };
        let output;
        try {
          output = await this.session.run(tensors);
          if (this.disposed || epoch !== this.epoch) return null;
          const score = Number(output.output?.data[0]);
          if (!Number.isFinite(score) || score < 0 || score > 1 || output.stateN?.data.length !== 256) throw new Error('人声检测结果无效');
          this.state = new Float32Array(output.stateN.data); this.context = frame.slice(-64);
          this.voicedRun = score >= this.threshold ? this.voicedRun + 1 : 0;
          result = { speech: this.voicedRun >= this.confirmFrames, score };
        } finally { for (const tensor of [...Object.values(tensors), ...Object.values(output ?? {})]) tensor.dispose?.(); }
      }
      return result;
    }).finally(() => { this.queuedSamples -= copy.length; });
    this.queue = job.catch(() => {}); return job;
  }
  dispose() {
    if (this.disposal) return this.disposal;
    this.disposed = true; this.reset(); this.signal?.removeEventListener('abort', this.abortHandler);
    this.disposal = this.queue.then(() => this.session.release()); return this.disposal;
  }
}

let yunshuVadResources = null;
const vadFileNames = ['silero_vad.onnx', 'ort.wasm.min.js', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'];
async function loadVadResources(request, { signal, env = globalThis } = {}) {
  signal?.throwIfAborted();
  if (!yunshuVadResources) {
    const entry = { urls: [], env, abort: new AbortController() }; yunshuVadResources = entry;
    const lifetime = signal ? AbortSignal.any([signal, entry.abort.signal]) : entry.abort.signal;
    entry.promise = (async () => {
      const manifest = await request('vad-manifest');
      if (manifest.schema !== 1 || manifest.runtimeVersion !== '1.27.0' || manifest.modelVersion !== '6.2.3' || manifest.chunkBytes !== 524288) throw new Error('人声检测资源版本不匹配');
      const read = async name => {
        const info = manifest.files?.[name];
        if (!info || !Number.isSafeInteger(info.bytes) || info.bytes <= 0 || info.bytes > 20000000 || !/^[a-f0-9]{64}$/.test(info.sha256)) throw new Error('人声检测资源格式无效');
        const bytes = new Uint8Array(info.bytes);
        for (let offset = 0; offset < bytes.length; offset += manifest.chunkBytes) {
          lifetime.throwIfAborted(); const packet = await request('vad-asset', { name, offset });
          if (packet.offset !== offset || packet.total !== bytes.length || packet.name !== name) throw new Error('人声检测资源片段不匹配');
          const size = Math.min(manifest.chunkBytes, bytes.length - offset);
          if (typeof packet.base64 !== 'string' || packet.base64.length > Math.ceil(size / 3) * 4) throw new Error('人声检测资源片段无效');
          const binary = env.atob(packet.base64);
          if (binary.length !== size) throw new Error('人声检测资源不完整');
          for (let i = 0; i < size; i++) bytes[offset + i] = binary.charCodeAt(i);
        }
        const digest = Array.from(new Uint8Array(await env.crypto.subtle.digest('SHA-256', bytes))).map(v => v.toString(16).padStart(2, '0')).join('');
        if (digest !== info.sha256) throw new Error('人声检测资源校验失败');
        return bytes;
      };
      const [model, script, module, wasm] = await Promise.all(vadFileNames.map(read));
      lifetime.throwIfAborted();
      const url = (bytes, type) => { const value = env.URL.createObjectURL(new env.Blob([bytes], { type })); entry.urls.push(value); return value; };
      const slot = '__yunshuVadRuntime_' + Math.random().toString(36).slice(2);
      const wrapped = '(()=>{' + new TextDecoder().decode(script) + '\n;globalThis[' + JSON.stringify(slot) + ']=ort;})();';
      const scriptUrl = url(wrapped, 'text/javascript'), moduleUrl = url(module, 'text/javascript');
      const element = env.document.createElement('script');
      try {
        await new Promise((resolve, reject) => {
          const finish = error => { clearTimeout(timer); lifetime.removeEventListener('abort', abort); element.onload = null; element.onerror = null; error ? reject(error) : resolve(); };
          const abort = () => finish(lifetime.reason ?? new Error('人声检测已取消'));
          const timer = setTimeout(() => finish(new Error('人声检测加载超时')), 15000);
          lifetime.addEventListener('abort', abort, { once: true });
          element.src = scriptUrl; element.onload = () => finish(); element.onerror = () => finish(new Error('人声检测运行时加载失败'));
          env.document.head.appendChild(element);
        });
        lifetime.throwIfAborted();
        const ort = env[slot];
        if (!ort?.InferenceSession) throw new Error('人声检测运行时不可用');
        ort.env.wasm.wasmPaths = { mjs: moduleUrl }; ort.env.wasm.wasmBinary = wasm;
        ort.env.wasm.numThreads = 1; ort.env.wasm.proxy = false; ort.env.logLevel = 'error';
        return { ort, model, manifest };
      } finally { element.remove(); delete env[slot]; }
    })().catch(error => { entry.abort.abort(); if (yunshuVadResources === entry) yunshuVadResources = null; for (const url of entry.urls.splice(0)) env.URL.revokeObjectURL(url); throw error; });
  }
  const result = await yunshuVadResources.promise; signal?.throwIfAborted(); return result;
}
function disposeVadResources() { const entry = yunshuVadResources; yunshuVadResources = null; if (!entry) return; entry.abort.abort(); for (const url of entry.urls.splice(0)) entry.env.URL.revokeObjectURL(url); }

let lastStandaloneGeneration=0;
class StandaloneTts {
  constructor({ remote, update }) {
    this.remote=remote;this.update=update;this.abort=new AbortController();this.queue=[];this.closed=false;this.pumping=false;
    this.generation=lastStandaloneGeneration=Math.max(lastStandaloneGeneration+1,Date.now()*1000+Math.floor(Math.random()*1000));this.cursor=0;this.epoch=0;
  }
  call(action,payload={}) { return this.remote(action,{generation:this.generation,...payload},this.abort.signal); }
  async start() {
    if(!this.starting)this.starting=this.call('tts-start');
    await this.starting;this.abort.signal.throwIfAborted();
  }
  enqueue(text) {
    if(this.closed)return;
    const chunks=new StreamingTextQueue().push(text,{final:true}).map(p=>typeof p==='string'?p:p.text).filter(Boolean);
    if(this.queue.length+chunks.length>100)throw new Error('朗读队列已满');
    this.queue.push(...chunks);void this.pump();
  }
  async pump() {
    if(this.pumping || this.closed)return;this.pumping=true;
    try {
      await this.start();
      while(this.queue.length && !this.closed){
        this.update('正在合成','');
        const epoch=this.epoch;const result=await this.call('tts-synthesize',{text:this.queue.shift()});this.abort.signal.throwIfAborted();
        if(epoch!==this.epoch)continue;
        this.update('正在朗读',result.notice||'');await this.play(result);
      }
      if(!this.closed)this.update('朗读完成',null);
    }catch(error){if(!this.closed){this.update('朗读失败',error.message);this.queue=[];}}
    finally{this.pumping=false;}
  }
  play(result) {
    return new Promise((resolve,reject)=>{
      const bytes=Uint8Array.from(atob(result.audioBase64),c=>c.charCodeAt(0));
      const url=URL.createObjectURL(new Blob([bytes],{type:result.mimeType})),audio=new Audio(url);this.audio=audio;
      let done=false;
      const finish=error=>{if(done)return;done=true;clearTimeout(timer);audio.onended=null;audio.onerror=null;audio.pause();audio.removeAttribute('src');URL.revokeObjectURL(url);if(this.audio===audio)this.audio=null;this.cancelPlayback=null;error?reject(error):resolve();};
      const timer=setTimeout(()=>finish(new Error('音频播放超时')),180000);
      this.cancelPlayback=()=>finish();audio.onended=()=>finish();audio.onerror=()=>finish(new Error('音频播放失败，请检查输出设备'));
      audio.play().catch(()=>finish(new Error('播放未启动，请点击试听或检查输出设备')));
    });
  }
  async watch() {
    await this.start();const current=await this.call('tts-watch');this.cursor=current.seq;
    const poll=async()=>{
      if(this.closed)return;
      try{
        const data=await this.call('tts-poll',{after:this.cursor});if(this.closed)return;
        if(data.expired)throw new Error('朗读连接已中断，请重新开启自动朗读');
        this.cursor=data.seq;
        if(data.gap){this.epoch++;this.queue=[];this.cancelPlayback?.();}
        for(const event of data.events??[]){
          if(event.type==='cancel'){this.epoch++;this.queue=[];this.cancelPlayback?.();}
          else if(event.type==='sentence'&&!data.gap)this.enqueue(event.text);
        }
      }catch(error){if(!this.closed){this.update('连接中断',error.message);this.stop();}return;}
      if(!this.closed)this.timer=setTimeout(poll,200);
    };
    void poll();
  }
  stop() {
    if(this.closed)return;this.closed=true;this.abort.abort();this.queue=[];clearTimeout(this.timer);this.cancelPlayback?.();
    const cleanup=()=>this.remote('tts-stop',{generation:this.generation}).catch(()=>{});
    void cleanup();void this.starting?.finally(cleanup).catch(()=>{});
  }
}
function TtsPanel({sessionId,call,control,beforeStart,onConfigured,onServiceChange}) {
  const h=React.createElement,life=React.useRef(null),player=React.useRef(null),sequence=React.useRef(0),working=React.useRef(false);
  const defaultEndpoint='https://dashscope.aliyuncs.com/api/v1';
  const [settings,setSettings]=React.useState(null),[draft,setDraft]=React.useState(null),[key,setKey]=React.useState(''),[localVoices,setLocalVoices]=React.useState([]);
  const [models,setModels]=React.useState(null),[voiceList,setVoiceList]=React.useState(null),[catalogError,setCatalogError]=React.useState(''),[refresh,setRefresh]=React.useState(0);
  const [message,setMessage]=React.useState(''),[state,setState]=React.useState('待朗读'),[busy,setBusy]=React.useState(false),[auto,setAuto]=React.useState(false);
  const [text,setText]=React.useState('你好，我是云舒。我们把事情一件一件做好。');
  const halt=()=>{sequence.current++;player.current?.stop();player.current=null;setAuto(false);setState('已停止');};
  React.useEffect(()=>{
    const abort=new AbortController();life.current=abort;control.current={stop:halt};
    call(sessionId,'voice-profile',{},abort.signal).then(value=>{if(!abort.signal.aborted){setSettings(value);setDraft(value);}}).catch(e=>{if(!abort.signal.aborted)setMessage(e.message);});
    call(sessionId,'tts-voices',{},abort.signal).then(value=>{if(!abort.signal.aborted)setLocalVoices(value.voices);}).catch(e=>{if(!abort.signal.aborted)setMessage(e.message);});
    return()=>{abort.abort();sequence.current++;player.current?.stop();player.current=null;control.current=null;};
  },[sessionId]);
  const reuseKey=!!(settings?.mode==='bailian'&&settings.hasKey&&settings.endpoint===draft?.endpoint&&!key);
  const hasCredential=!!key.trim()||reuseKey;
  // This identity is in-memory only; it is never rendered, logged or persisted.
  const signature=JSON.stringify([sessionId,draft?.mode,draft?.endpoint,key,reuseKey,refresh]);
  const modelsReady=models?.signature===signature;
  const voicesReady=voiceList?.signature===signature&&voiceList?.model===draft?.model;
  React.useEffect(()=>{
    setModels(null);setVoiceList(null);setCatalogError('');
    if(draft?.mode!=='bailian'||!hasCredential)return;
    const abort=new AbortController();
    const timer=setTimeout(()=>{
      call(sessionId,'tts-models',{endpoint:draft.endpoint,apiKey:key,keepKey:reuseKey},abort.signal).then(result=>{
        if(abort.signal.aborted)return;setModels({...result,signature});
        setDraft(prev=>{const model=result.models.some(row=>row.id===prev.model)?prev.model:result.models[0]?.id||'';return {...prev,model,voice:model===prev.model?prev.voice:''};});
      }).catch(error=>{if(!abort.signal.aborted)setCatalogError(error.message);});
    },key?650:0);
    return()=>{clearTimeout(timer);abort.abort();};
  },[signature]);
  React.useEffect(()=>{
    setVoiceList(null);
    if(draft?.mode!=='bailian'||!modelsReady||!models.models.some(row=>row.id===draft.model))return;
    const abort=new AbortController();
    call(sessionId,'tts-catalog-voices',{endpoint:draft.endpoint,apiKey:key,keepKey:reuseKey,model:draft.model},abort.signal).then(result=>{
      if(abort.signal.aborted)return;setVoiceList({...result,signature});
      setDraft(prev=>{const recommended=['yeqinghe_v3.1','longanlingxin_v3.1','Cherry','longanwenrou','longanhuan'];const id=recommended.find(v=>result.voices.some(row=>row.id===v));return {...prev,voice:result.voices.some(row=>row.id===prev.voice)?prev.voice:id||result.voices[0]?.id||''};});
    }).catch(error=>{if(!abort.signal.aborted){setVoiceList({signature,model:draft.model,voices:[],warnings:[error.message],notice:'音色列表读取失败'});}});
    return()=>abort.abort();
  },[signature,modelsReady,draft?.model]);
  React.useEffect(()=>{onServiceChange?.(draft?.mode??'bailian');},[draft?.mode]);
  const run=async(fn)=>{if(working.current)return false;working.current=true;const signal=life.current.signal;setBusy(true);setMessage('');try{return await fn(signal);}catch(e){if(!signal.aborted)setMessage(e.message);return false;}finally{working.current=false;if(!signal.aborted)setBusy(false);}};
  const configure=(close=true)=>run(async signal=>{
    halt();await beforeStart();
    await call(sessionId,'voice-save',{...draft,apiKey:key,keepKey:!key&&settings?.mode===draft.mode&&settings?.endpoint===draft.endpoint,persist:!!settings.keyStorage?.canSave},signal);
    const value=await call(sessionId,'voice-profile',{},signal);
    if(!signal.aborted){setSettings(value);setDraft(value);setKey('');setMessage('语音设置已连接');await onConfigured?.(value,{close});return true;}
    return false;
  });
  const launch=async automatic=>{
    halt();const epoch=sequence.current;const signal=life.current.signal;setMessage('');
    try{
      await beforeStart();signal.throwIfAborted();if(epoch!==sequence.current)return;
      const current=new StandaloneTts({remote:(action,payload,innerSignal)=>call(sessionId,action,payload,innerSignal),update:(value,error)=>{if(!signal.aborted&&player.current===current){setState(value);if(error!==null)setMessage(error);if(value==='连接中断')setAuto(false);}}});
      player.current=current;
      if(automatic){await current.watch();if(!signal.aborted&&!current.closed&&player.current===current){setAuto(true);setState('等待回复');}}else current.enqueue(text);
    }catch(error){if(!signal.aborted&&epoch===sequence.current){setAuto(false);setMessage(error.message);}}
  };
  const button=(label,fn,disabled=false)=>h('button',{type:'button',onClick:fn,disabled:busy||disabled},label);
  if(!draft)return h('section',{'aria-label':'语音配置'},h('p',{role:'status'},message||'加载中…'));
  const isBailian=draft.mode==='bailian',isRemote=draft.mode!=='system';
  const customMissing=draft.mode==='custom'&&(!draft.endpoint?.trim()?'填写接口地址后可保存。':!draft.model?.trim()?'填写服务商提供的朗读模型。':!draft.voice?.trim()?'填写服务商提供的音色 ID。':'');
  const ready=isBailian?modelsReady&&voicesReady&&models.models.some(v=>v.id===draft.model)&&voiceList.voices.some(v=>v.id===draft.voice):!customMissing;
  const dirty=['mode','endpoint','model','voice','systemVoice','rate','fallback'].some(k=>draft[k]!==settings[k])||!!key||settings.activeMode!==draft.mode;
  const fieldStyle={display:'grid',gap:5,marginBottom:10,minWidth:0},controlStyle={width:'100%',minWidth:0,boxSizing:'border-box'};
  const input=(name,field,placeholder)=>h('label',{style:fieldStyle},name,h('input',{'aria-label':name,style:controlStyle,value:draft[field],placeholder,onChange:e=>setDraft({...draft,[field]:e.target.value})}));
  const catalogStatus=!hasCredential?'填写百炼密钥后可选择音色。':catalogError||(!modelsReady?'正在读取模型…':!draft.model?models.notice:!voicesReady?'正在读取音色…':voiceList.notice);
  const preview=async()=>{if((!dirty||await configure(false))&&!life.current.signal.aborted)await launch(false);};
  const sampling=state==='正在合成'||state==='正在朗读';
  const endpointField=h('label',{style:fieldStyle},'接口地址',h('input',{'aria-label':'语音接口地址',type:'url',style:controlStyle,value:draft.endpoint,onChange:e=>{setKey('');setDraft({...draft,endpoint:e.target.value,model:isBailian?'':draft.model,voice:isBailian?'':draft.voice});}}));
  const localFields=h(React.Fragment,null,
    h('label',{style:fieldStyle},'本地音色',h('select',{'aria-label':'系统音色',style:controlStyle,value:draft.systemVoice,onChange:e=>setDraft({...draft,systemVoice:e.target.value})},h('option',{value:''},'默认音色'),...localVoices.map(v=>h('option',{key:v.name,value:v.name},(v.displayName||v.name)+' · '+v.language)))),
    h('label',{style:fieldStyle},'本地语速 · '+draft.rate,h('input',{'aria-label':'系统语速',type:'range',min:-5,max:5,value:draft.rate,onChange:e=>setDraft({...draft,rate:Number(e.target.value)})})));
  return h('fieldset',{role:'region','aria-label':'语音配置',disabled:busy,style:{border:0,margin:0,padding:0,minWidth:0,display:'grid',gap:8}},
    h('label',{style:fieldStyle},'朗读服务',h('select',{'aria-label':'朗读服务选择',value:draft.mode,style:controlStyle,onChange:e=>{halt();setKey('');const mode=e.target.value;setDraft({...draft,mode,endpoint:mode==='bailian'?defaultEndpoint:'',model:'',voice:''});}},h('option',{value:'bailian'},'阿里云百炼'),h('option',{value:'system'},'本地朗读'),h('option',{value:'custom'},'自定义 TTS'))),
    draft.mode==='custom'&&h(React.Fragment,null,endpointField,input('朗读模型','model','模型 ID'),input('自定义音色','voice','音色 ID')),
    draft.mode==='system'&&localFields,
    isRemote&&h('label',{style:fieldStyle},'API Key',h('input',{type:'password',autoComplete:'off','aria-label':'语音 API Key',style:controlStyle,value:key,placeholder:settings.hasKey&&settings.mode===draft.mode&&settings.endpoint===draft.endpoint?'已保存，留空继续使用':isBailian?'填写一次，用于识别和朗读':'服务 API Key（可选）',onChange:e=>setKey(e.target.value)})),
    isBailian&&voicesReady&&voiceList.voices.length>0&&h('label',{style:fieldStyle},'音色',h('select',{'aria-label':'语音音色',style:controlStyle,value:draft.voice,onChange:e=>setDraft({...draft,voice:e.target.value})},...['system','account'].map(source=>h('optgroup',{key:source,label:source==='system'?'系统音色':'我的音色'},voiceList.voices.filter(v=>v.source===source).map(v=>h('option',{key:v.id,value:v.id},v.label.replace(/_v[0-9.]+$/,''))))))),
    isBailian&&h('small',{role:'status','aria-label':'百炼列表状态'},catalogStatus),
    isBailian&&voicesReady&&voiceList.warnings.map((s,i)=>h('small',{key:i,role:'status'},s)),
    customMissing&&h('small',{role:'status'},customMissing),
    h('div',{className:'ys-row'},button(busy?'保存中…':'保存设置',()=>void configure(true),!ready),
      sampling?button('停止试听',halt):ready&&button(dirty?'保存并试听':'试听音色',()=>void preview(),!text.trim())),
    message&&h('p',{role:'status','aria-label':'语音配置提示',style:{overflowWrap:'anywhere'}},message),
    h('details',null,h('summary',null,isBailian?'模型、接口与试听选项':'更多朗读选项'),
      isBailian&&endpointField,
      isBailian&&h('label',{style:fieldStyle},'朗读模型',h('select',{'aria-label':'语音模型',style:controlStyle,value:modelsReady?draft.model:'',disabled:!modelsReady||!models.models.length,onChange:e=>setDraft({...draft,model:e.target.value,voice:''})},h('option',{value:''},'请选择模型'),...(modelsReady?models.models:[]).map(v=>h('option',{key:v.id,value:v.id},v.label)))),
      isBailian&&h('small',{style:{display:'block',margin:'8px 0'}},'识别：qwen3-asr-flash-realtime'),
      isBailian&&h('div',{className:'ys-row'},button('刷新模型和音色',()=>setRefresh(v=>v+1),!hasCredential)),
      isBailian&&h('small',{style:{display:'block',margin:'8px 0'}},'系统音色：官方目录；我的音色：当前账号。'),
      isRemote&&h('label',{style:fieldStyle},h('span',null,h('input',{type:'checkbox',checked:draft.fallback,onChange:e=>setDraft({...draft,fallback:e.target.checked})}),' 朗读失败时使用本地语音')),
      isRemote&&draft.fallback&&localFields,
      h('label',{style:fieldStyle},'试听文字',h('textarea',{'aria-label':'朗读内容',value:text,maxLength:2000,onChange:e=>setText(e.target.value)})),
      h('small',{'aria-label':'朗读状态',style:{display:'block',margin:'8px 0'}},state),
      settings.keyStorage?.canDelete&&button('清除语音设置',()=>{if(confirm('清除已保存的语音设置与密钥，并停止语音？'))void run(async signal=>{halt();await beforeStart();await call(sessionId,'voice-delete',{},signal);const value=await call(sessionId,'voice-profile',{},signal);if(!signal.aborted){setSettings(value);setDraft(value);setKey('');await onConfigured?.(value,{close:false});setMessage('语音设置已清除');return true;}});})
    ),
    h('small',null,isRemote?'连接检查不上传录音；开始对话、听写或试听后使用服务额度。':'本地朗读无需 Key。'));
}

function* decodedPcmFrames(decoded) {
  const rate = decoded.sampleRate, count = decoded.numberOfChannels;
  if (!Number.isInteger(rate) || rate < 8000 || rate > 192000 || !Number.isInteger(count) || count < 1 || count > 8 || decoded.length <= 0 || decoded.length > rate * 60) throw new Error('单句朗读音频格式或时长无效');
  const sampleRate = Math.min(rate, 48000), ratio = rate / sampleRate;
  const channels = Array.from({ length: count }, (_, i) => decoded.getChannelData(i));
  const length = Math.floor(decoded.length / ratio);
  let sequence = 0;
  for (let offset = 0; offset < length; offset += 6400) {
    const size = Math.min(6400, length - offset), pcm = new Uint8Array(size * 2), view = new DataView(pcm.buffer);
    for (let i = 0; i < size; i++) {
      const start = (offset + i) * ratio, end = Math.min(decoded.length, start + ratio);
      let value = 0;
      for (let j = Math.floor(start); j < Math.ceil(end); j++) {
        const weight = Math.min(end, j + 1) - Math.max(start, j);
        for (const channel of channels) value += channel[j] * weight;
      }
      value = Math.max(-1, Math.min(1, value / ((end - start) * count)));
      if (!Number.isFinite(value)) throw new Error('朗读音频采样无效');
      view.setInt16(i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
    }
    yield { sequence: sequence++, sampleRate, channels: 1, encoding: 'pcm_s16le', pcm };
  }
}

function VoiceWorkbench({React,mode,selectMode,active,phase,micStatus,startMic,canStart,readReplies,toggleRead,stopRead,sessionReady,
  provider,settingsOpen,setSettingsOpen,settings,checkVad,vadStatus,canCheck,draft,changeDraft,insertDraft,canInsert,insertNotice,error,localPrepare,reply}) {
  const h=React.createElement;
  const icon=kind=>h('svg',{viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.65,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},
    h('path',{d:kind==='mic'?'M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z M6 11v1a6 6 0 0 0 12 0v-1 M12 18v3m-3 0h6':
      kind==='headphones'?'M3 13v-2a9 9 0 0 1 18 0v2M6 11a3 3 0 0 0-3 3v3a2 2 0 0 0 2 2h2v-8H6Zm12 0a3 3 0 0 1 3 3v3a2 2 0 0 1-2 2h-2v-8h1Z':'m6 9 6 6 6-6'}));
  const button=(label,onClick,disabled=false,props={})=>h('button',{type:'button',onClick,disabled,...props},label);
  const disclosure=(name,content,props={})=>h('details',{className:'ys-v35-voice-disclosure',...props},
    h('summary',null,name,icon('down')),content&&h('div',{className:'ys-v35-voice-disclosure-body'},content));
  return h('div',{className:'ys-voice-v35'},
    h('style',null,`
      .ys-voice-v35{--yuv-sheet:var(--ys-sheet-raised,light-dark(#fffdf9,#2e2b25));--yuv-line:light-dark(#dfd9cc,#4c4438);--yuv-muted:var(--desk-muted,light-dark(#686056,#c7bdae));--yuv-wash:light-dark(#ebe6dc,#383328);--yuv-ink:var(--desk-ink,light-dark(#302b25,#f2ece1));display:grid;gap:8px;min-width:0}
      .ys-voice-v35 .ys-v35-voice-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
      .ys-voice-v35 :is(.ys-v35-voice-sheet,.ys-v35-voice-disclosure){box-sizing:border-box;min-width:0;background:var(--yuv-sheet);border:1px solid var(--yuv-line);border-radius:8px}
      .ys-voice-v35 .ys-v35-voice-pair>.ys-v35-voice-sheet{box-shadow:var(--ys-sheet-rim,0 0 transparent),var(--ys-sheet-shadow,0 0 transparent)}
      .ys-voice-v35 .ys-v35-voice-sheet{padding:10px}
      .ys-voice-v35 .ys-v35-voice-head,.ys-voice-v35 .ys-v35-voice-actions,.ys-voice-v35 .ys-v35-voice-provider{display:flex;align-items:center;gap:5px 8px;flex-wrap:wrap}
      .ys-voice-v35 .ys-v35-voice-head,.ys-voice-v35 .ys-v35-voice-provider{justify-content:space-between;margin-bottom:8px}
      .ys-voice-v35 .ys-v35-voice-head h3,.ysd-panel .ysd-pbody .ys-voice-v35 .ys-v35-voice-head h3{display:flex;align-items:center;gap:6px;margin:0;font-size:var(--ys-type-section,13px);font-weight:var(--ys-weight-emphasis,650);line-height:1.4}
      .ys-voice-v35 :is(.ys-v35-voice-head,summary)>svg,.ys-voice-v35 h3>svg{flex:none;width:14px;height:14px;color:var(--yuv-muted)}
      .ys-voice-v35 :is([role="status"],dd){color:var(--yuv-muted);font-size:var(--ys-type-caption,12px);overflow-wrap:anywhere}
      .ys-voice-v35 .ys-v35-voice-provider{justify-content:flex-start;margin:2px 0;font-size:var(--ys-type-caption,12px)}
      .ys-voice-v35 .ys-v35-voice-provider dd{margin:0}
      .ys-voice-v35 .ys-v35-voice-modes{display:inline-flex;gap:2px;width:max-content;max-width:100%;padding:2px;border:1px solid var(--yuv-line);border-radius:8px;background:var(--yuv-wash)}
      .ys-voice-v35 .ys-v35-voice-modes button,.ysd-panel .ysd-pbody .ys-voice-v35 .ys-v35-voice-modes button{padding:2px 8px;min-height:25px;border:1px solid transparent;border-radius:5px;background:transparent;color:var(--yuv-muted)}
      .ys-voice-v35 .ys-v35-voice-modes button[aria-pressed="true"],.ysd-panel .ysd-pbody .ys-voice-v35 .ys-v35-voice-modes button[aria-pressed="true"]{background:var(--yuv-sheet);border-color:var(--yuv-line);color:var(--yuv-ink)}
      .ys-voice-v35 .ys-v35-voice-plan{display:block;margin-top:9px}
      .ys-voice-v35 .ys-v35-voice-primary,.ysd-panel .ysd-pbody .ys-voice-v35 .ys-v35-voice-primary{color:var(--yuv-sheet);background:var(--yuv-ink);border-color:var(--yuv-ink)}
      .ys-voice-v35 button.ys-v35-voice-switch,.ysd-panel .ysd-pbody .ys-voice-v35 button.ys-v35-voice-switch{position:relative;width:34px;height:19px;min-height:19px;padding:0;border:1px solid var(--yuv-line);border-radius:100px;background:var(--yuv-wash)}
      .ys-voice-v35 button.ys-v35-voice-switch::after{content:'';position:absolute;left:2px;top:2px;width:13px;height:13px;border-radius:50%;background:light-dark(#fffbf5,#efe8d9);box-shadow:0 1px 2px #0004}
      .ys-voice-v35 button.ys-v35-voice-switch[aria-checked="true"],.ysd-panel .ysd-pbody .ys-voice-v35 button.ys-v35-voice-switch[aria-checked="true"]{background:light-dark(#527c65,#4c7860);border-color:light-dark(#527c65,#4c7860)}
      .ys-voice-v35 button.ys-v35-voice-switch[aria-checked="true"]::after{left:17px}
      .ys-voice-v35 .ys-v35-voice-result label{display:grid;gap:4px;font-size:var(--ys-type-body,12px);font-weight:var(--ys-weight-emphasis,550)}
      .ys-voice-v35 .ys-v35-voice-result textarea,.ysd-panel .ysd-pbody .ys-voice-v35 .ys-v35-voice-result textarea{box-sizing:border-box;width:100%;min-height:48px;border-radius:7px;resize:vertical}
      .ys-voice-v35 .ys-v35-voice-actions{margin-top:8px}
      .ys-voice-v35 .ys-v35-voice-disclosure>summary{display:flex;justify-content:space-between;align-items:center;gap:7px;list-style:none;box-sizing:border-box;min-height:34px;padding:6px 10px;cursor:pointer;font-weight:550}
      .ys-voice-v35 .ys-v35-voice-disclosure>summary::-webkit-details-marker{display:none}
      .ys-voice-v35 .ys-v35-voice-disclosure[open]>summary svg{transform:rotate(180deg)}
      .ys-voice-v35 .ys-v35-voice-disclosure-body{padding:3px 10px 9px;overflow-wrap:anywhere}
      .ys-voice-v35 .ys-v35-voice-diagnostic{display:flex;align-items:center;gap:5px 8px;flex-wrap:wrap}
      @container(max-width:465px){.ys-voice-v35 .ys-v35-voice-pair{grid-template-columns:minmax(0,1fr)}}
      @media(max-width:465px){.ys-voice-v35 .ys-v35-voice-pair{grid-template-columns:minmax(0,1fr)}}
    `),
    h('div',{className:'ys-v35-voice-pair'},
      h('section',{className:'ys-v35-voice-sheet','aria-label':'语音输入'},
        h('header',{className:'ys-v35-voice-head'},h('h3',null,icon('mic'),'语音输入'),h('span',{role:'status','aria-label':'语音状态'},micStatus)),
        h('div',{className:'ys-v35-voice-modes',role:'group','aria-label':'语音模式'},
          button('听写',()=>selectMode('dictation'),active,{'aria-pressed':mode==='dictation'}),
          button('对话',()=>selectMode('conversation'),active,{'aria-pressed':mode==='conversation'})),
        button(active?(phase==='requesting'?'停止启动':'停止输入'):'开始'+(mode==='dictation'?'听写':'对话'),startMic,!canStart,
          {className:'ys-v35-voice-plan ys-v35-voice-primary','aria-pressed':active}),
        localPrepare),
      h('section',{className:'ys-v35-voice-sheet','aria-label':'朗读回复'},
        h('header',{className:'ys-v35-voice-head'},
          h('h3',null,icon('headphones'),'朗读回复'),
          button(null,toggleRead,!sessionReady,{className:'ys-v35-voice-switch',role:'switch','aria-label':'朗读回复','aria-checked':readReplies})),
        h('dl',{className:'ys-v35-voice-provider'},h('dt',null,'朗读服务'),h('dd',null,provider)),
        button('停止朗读',stopRead,!sessionReady,{className:'ys-v35-voice-plan'}))),
    h('section',{className:'ys-v35-voice-sheet ys-v35-voice-result'},
      h('label',null,'识别结果',h('textarea',{rows:2,value:draft,maxLength:12000,placeholder:'识别文本',onChange:e=>changeDraft(e.target.value)})),
      h('div',{className:'ys-v35-voice-actions'},button('放入原输入框',insertDraft,!canInsert),
        insertNotice&&h('span',{role:'status'},insertNotice))),
    error&&h('div',{className:'ys-error',role:'alert'},error),
    disclosure('识别与朗读设置',settings,{open:settingsOpen,onToggle:e=>setSettingsOpen(e.currentTarget.open)}),
    disclosure('诊断',h('div',{className:'ys-v35-voice-diagnostic'},
      button('检查人声检测',checkVad,!canCheck),h('span',{role:'status','aria-label':'检测状态'},vadStatus))),
    reply&&disclosure('最近一次语音回复',h('p',{'aria-label':'聊天回复',style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}},reply)));
}

function VoiceView({ sessionId, call, locked, onActiveChange, target, insertDraft }) {
  const embedded = !!target?.closest('.ysd-embedded-voice');
  const h = React.createElement, anchor = React.useRef(null), runtime = React.useRef(null), life = React.useRef(null);
  const [open, setOpen] = React.useState(false), [status, setStatus] = React.useState(null), [phase, setPhase] = React.useState('idle');
  const [error, setError] = React.useState(''), [draft, setDraft] = React.useState(''), [readReplies, setReadReplies] = React.useState(false);
  const [autoSend, setAutoSend] = React.useState(false), [apiKey, setApiKey] = React.useState(''), [region, setRegion] = React.useState('beijing');
  const [vadStatus, setVadStatus] = React.useState('未启动');
  const [reply, setReply] = React.useState(''); const replyAttempt = React.useRef(null);
  const [settingsOpen,setSettingsOpen]=React.useState(false),[selectedMode,setVoiceMode]=React.useState(''),[serviceMode,setServiceMode]=React.useState('bailian');
  const voiceMode=selectedMode||(embedded?'dictation':'conversation');
  const [voiceProfile,setVoiceProfile]=React.useState(null),[insertNotice,setInsertNotice]=React.useState('');
  const currentProfileEpoch=React.useRef(0);
  const showTtsProfile=(value,profileSession)=>setVoiceProfile({sessionId:profileSession,mode:value?.mode});
  React.useEffect(()=>{
    if(!embedded||!sessionId)return;
    const abort=new AbortController(),epoch=++currentProfileEpoch.current;
    call(sessionId,'voice-profile',{},abort.signal).then(value=>{
      if(!abort.signal.aborted&&epoch===currentProfileEpoch.current)showTtsProfile(value,sessionId);
    }).catch(()=>{if(!abort.signal.aborted&&epoch===currentProfileEpoch.current)showTtsProfile(null,sessionId);});
    return()=>abort.abort();
  },[sessionId,embedded]);
  const [busy, setBusy] = React.useState(false), [sending, setSending] = React.useState(false), [uncertain, setUncertain] = React.useState(false);
  const cleanup = React.useRef(Promise.resolve()), settingsBusy = React.useRef(false), submission = React.useRef(null), generation = React.useRef(0);
  const startEpoch = React.useRef(0), ttsControl = React.useRef(null);
  const preferences = React.useRef({}); preferences.current = { readReplies, autoSend, locked };
  const localMic=React.useRef(null), talkback=React.useRef(null), talkEpoch=React.useRef(0);
  const localStatus=status?.catalog?.providers?.find(p=>p.id===status?.catalog?.selection?.providerId)??status?.catalog?.providers?.find(p=>p.location==='host-local');
  const localMode=!!status && status.asrMode!=='bailian';
  const prepared=localStatus?.preparation?.phase==='ready'||localStatus?.ready===true;
  const [preparing,setPreparing]=React.useState(false);
  function endSpeaker(){
    talkEpoch.current++;
    talkback.current?.stop();talkback.current=null;
    if(runtime.current)runtime.current.stopPlayback?.();
    preferences.current={...preferences.current,readReplies:false};setReadReplies(false);
  }
  async function beginSpeaker(){
    if(runtime.current && !localMode){preferences.current={...preferences.current,readReplies:true};setReadReplies(true);return;}
    if(talkback.current)return;
    const epoch=++talkEpoch.current;
    const signal=life.current.signal;
    const current=new StandaloneTts({remote:(action,payload,abort)=>call(sessionId,action,payload,abort),
      update:(value,notice)=>{if(signal.aborted || current!==talkback.current)return;
        if(notice)setError(notice);if(value==='连接中断'||value==='朗读失败'){endSpeaker();}}});
    talkback.current=current;
    try{await current.watch();if(epoch===talkEpoch.current&&!signal.aborted){preferences.current={...preferences.current,readReplies:true};setReadReplies(true);}}
    catch(e){if(epoch===talkEpoch.current&&!signal.aborted){endSpeaker();setError(e.message);}}
  }
  async function discardMic(){
    const r=localMic.current;localMic.current=null;
    if(r){r.abort.abort();clearTimeout(r.timer);await r.mic.stop().catch(()=>{});}
  }
  async function finishMic(){
    const r=localMic.current;if(!r||r.finishing)return;r.finishing=true;clearTimeout(r.timer);
    setPhase('transcribing');
    try{
      await r.mic.stop();r.abort.signal.throwIfAborted();
      if(!r.length||!r.rate)throw Error('没有收到录音，请检查麦克风。');
      const joined=new Float32Array(r.length);let at=0;
      for(const part of r.parts){joined.set(part,at);at+=part.length;}
      const data=await call(sessionId,'transcribe',{audioBase64:waveBase64(pcmWave(joined,r.rate))},r.abort.signal);
      r.abort.signal.throwIfAborted();const words=data.text?.trim();
      if(!words)throw Error('未辨认出文字，可以重新听写。');
      setDraft(words);
      if(r.conversation){
        r.abort.signal.throwIfAborted();
        await sendText(words,(a,v)=>call(sessionId,a,v,r.abort.signal),r.abort.signal,{fresh:true});
      }
      if(!r.abort.signal.aborted)setPhase('idle');
    }catch(e){if(!r.abort.signal.aborted){setError(e.message);setPhase('interrupted');}}
    finally{if(localMic.current===r)localMic.current=null;}
  }
  async function startMic(){
    if(!prepared){setError('请先在语音页准备本地识别模型。');return;}
    if(localMic.current || locked)return;
    const r={abort:new AbortController(),parts:[],length:0,rate:0,finishing:false,conversation:voiceMode==='conversation'};
    r.mic=new StreamingMicrophone({onSamples:(samples,rate)=>{
      if(localMic.current!==r||r.finishing)return;
      const n=Math.max(0,Math.min(samples.length,Math.floor(rate*59)-r.length));r.rate=rate;
      if(n){r.parts.push(samples.slice(0,n));r.length+=n;}
      if(n<samples.length)void finishMic();
    },onError:e=>{if(localMic.current===r){setError(e.message);void discardMic();setPhase('interrupted');}}});
    localMic.current=r;setError('');setPhase('requesting');
    try{await r.mic.start();if(localMic.current!==r)return;setPhase('listening');r.timer=setTimeout(()=>void finishMic(),58000);}
    catch(e){if(!r.abort.signal.aborted){setError(e.message);await discardMic();setPhase('interrupted');}}
  }
  React.useEffect(()=>{
    const check=()=>{const p=window.__yunshuControlUI.snapshot().preferences;if(p&&(!p.master||!p.voice))void stop();};
    return window.__yunshuControlUI.subscribe(check);
  },[sessionId]);
  async function prepareLocal(){
    const signal=life.current.signal;
    if(!localStatus?.id)return;
    try{
      setPreparing(true);setError('');
      await call(sessionId,'prepare',{providerId:localStatus.id},signal);
      for(;;){
        const next=await call(sessionId,'status',{},signal);signal.throwIfAborted();setStatus(next);
        const item=next.catalog?.providers?.find(p=>p.id===localStatus.id);
        if(item?.preparation?.phase==='ready')break;
        if(['error','failed','unprepared','cancelled'].includes(item?.preparation?.phase))throw Error('本地模型未准备成功，请检查网络后重试。');
        await new Promise(resolve=>setTimeout(resolve,800));signal.throwIfAborted();
      }
    }catch(e){if(!signal.aborted)setError(e.message);}finally{if(!signal.aborted)setPreparing(false);}
  }

  const stop = async ({ interrupted = false } = {}) => {
    endSpeaker();await discardMic();
    startEpoch.current++;
    const state = runtime.current; runtime.current = null;
    setPhase(interrupted ? 'interrupted' : 'idle'); setReadReplies(false); setVadStatus('未启动');
    if (interrupted) { setAutoSend(false); preferences.current = { ...preferences.current, autoSend: false, readReplies: false }; }
    if (state) {
      state.abort.abort(); clearTimeout(state.timer); state.speechQueue = [];
      void call(state.sessionId, 'voice-stop', { generation: state.generation }).catch(() => {});
      void call(state.sessionId, 'unwatch', { generation: state.generation }).catch(() => {});
      cleanup.current = Promise.allSettled([cleanup.current, state.mic?.stop(), state.player.close(), state.engine.stop('closed'), state.vad?.dispose()]);
    }
    await cleanup.current;
  };
  React.useEffect(() => {
    const abort = new AbortController(); life.current = abort;
    void stop(); submission.current = null; settingsBusy.current = false; setBusy(false); setSending(false); setUncertain(false);
    setDraft(''); setInsertNotice(''); setReply(''); replyAttempt.current = null;
    setError(''); setStatus(null); setApiKey(''); setReadReplies(false); setAutoSend(false);
    if (sessionId) call(sessionId, 'status', {}, abort.signal).then(value => { if (!abort.signal.aborted) { setStatus(value); setRegion(value.region ?? 'beijing');setSettingsOpen(false); } }).catch(e => { if (!abort.signal.aborted) setError(e.message); });
    return () => { abort.abort(); void stop(); };
  }, [sessionId]);
  React.useEffect(() => { onActiveChange?.(!['idle','interrupted'].includes(phase)); }, [phase]);
  React.useEffect(() => { if (locked) void stop(); }, [locked]);
  React.useEffect(() => { const close = () => { void stop(); }; window.addEventListener('pagehide', close); return () => window.removeEventListener('pagehide', close); }, []);
  React.useEffect(() => {
    const onQuickVoiceAction = event => {
      if (event.detail?.sessionId===sessionId) handleVoiceAction(event.detail.action);
    };
    window.addEventListener('yunshu:voice-action', onQuickVoiceAction);
    return () => window.removeEventListener('yunshu:voice-action', onQuickVoiceAction);
  }, [sessionId, locked, phase, status, voiceMode]);
  React.useEffect(() => {
    window.__yunshuLakeMicActive = !['idle','interrupted'].includes(phase);
    const snapshot = {sessionId,mic:window.__yunshuLakeMicActive,output:readReplies,phase};
    window.__yunshuVoiceState = snapshot;
    window.dispatchEvent(new CustomEvent('yunshu:voice-state',{detail:snapshot}));
    return () => {
      if(window.__yunshuVoiceState===snapshot) delete window.__yunshuVoiceState;
    };
  }, [sessionId, phase, readReplies]);
  const sendText = async (text, remote, signal, { fresh = false } = {}) => {
    const viewSignal = life.current?.signal;
    if (submission.current?.pending) throw new Error('正在发送');
    signal?.throwIfAborted(); viewSignal?.throwIfAborted();
    if (submission.current?.pending) throw new Error('正在发送');
    const previous = submission.current;
    const job = !fresh && previous?.text === text && !previous.completed ? previous : { text, requestId: globalThis.crypto?.randomUUID?.() ?? String(Date.now()) + '-' + Math.random().toString(36).slice(2) };
    job.pending = true; submission.current = job; setSending(true);
    try {
      await remote('send', { text, requestId: job.requestId });
      job.completed = true;
      if (!viewSignal?.aborted && submission.current === job) { setDraft(current => current === text ? '' : current); setUncertain(false); }
    } catch (error) {
      if (!viewSignal?.aborted && submission.current === job) setUncertain(true);
      throw new Error('发送结果未确认，请先核对会话');
    } finally { job.pending = false; if (!viewSignal?.aborted && submission.current === job) setSending(false); }
  };
  const ready = async ({ recovering = false } = {}) => {
    if (phase === 'interrupted' && !recovering) throw new Error('请先恢复连接');
    const lifeSignal = life.current?.signal, requestedEpoch = startEpoch.current;
    await cleanup.current; lifeSignal?.throwIfAborted();
    if (requestedEpoch !== startEpoch.current) throw new Error('语音启动已取消');
    if (runtime.current) { const existing = runtime.current; await existing.ready; return existing; }
    if (!status?.available || status.asrMode !== 'bailian') throw new Error('请先设置百炼 API Key');
    generation.current = Math.max(generation.current + 1, Date.now() * 1000 + Math.floor(Math.random() * 1000));
    const state = { sessionId, generation: generation.current, abort: new AbortController(), sequence: 0, replySequence: 0, outbound: Promise.resolve(), queued: 0, turns: new Map(), speechQueue: [], speaking: false, mic: null, speechComplete: false, speechEpoch: 0 };
    runtime.current = state;
    const alive = () => runtime.current === state && !state.abort.signal.aborted;
    const remote = (action, payload = {}) => call(sessionId, action, { generation: state.generation, ...payload }, state.abort.signal).catch(error => { const labels = { 'voice-start': '启动语音', 'asr-start': '连接百炼识别', 'asr-append': '上传录音', 'asr-finish': '完成识别', speak: '连接百炼朗读', watch: '订阅回复', poll: '接收回复', 'audio-poll': '接收语音' }; const wrapped = new Error((labels[action] ?? action) + '：' + error.message); wrapped.code = error?.code; throw wrapped; });
    const fail = e => { if (alive()) { setError(e.message); void stop({ interrupted: true }); } };
    const enqueue = operation => {
      if (!alive()) return;
      if (++state.queued > 100) { fail(new Error('上传队列已满，请重试')); return; }
      state.outbound = state.outbound.then(async () => { if (alive()) await operation(); }).catch(fail).finally(() => state.queued--);
    };
    const flush = turn => {
      if (!turn?.frames.length) return;
      const bytes = new Uint8Array(turn.frames.length * 640), view = new DataView(bytes.buffer);
      turn.frames.forEach((frame, frameIndex) => { for (let i = 0; i < frame.length; i++) view.setInt16(frameIndex * 640 + i * 2, frame[i], true); });
      turn.frames = []; const sequence = turn.sequence++;
      enqueue(() => remote('asr-append', { turnId: turn.id, sequence, audioBase64: waveBase64(bytes) }));
    };
    const nextSpeech = async () => {
      if (!alive() || state.speaking || !state.speechQueue.length) return;
      state.speaking = true; state.speechComplete = false; state.encoded = null;
      const speechEpoch = ++state.speechEpoch;
      try {
        if (state.playbackStopped) await state.playbackStopped;
        if (!alive() || speechEpoch !== state.speechEpoch) return;
        if (!state.speechQueue.length) { state.speaking = false; return; }
        state.activeSpeech = state.speechQueue.shift();
        state.speechRequest = remote('speak', { text: state.activeSpeech.text });
        const job = await state.speechRequest;
        if (alive() && speechEpoch === state.speechEpoch) { state.speechId = job.speechId; state.engine.acceptSpeech({ sessionId, generation: state.generation, speechId: job.speechId }); }
      } catch (e) { if (speechEpoch === state.speechEpoch) { state.speaking = false; fail(e); } }
      finally { if (speechEpoch === state.speechEpoch) state.speechRequest = null; }
    };
    state.say = (text, metadata = {}) => {
      const pieces = new StreamingTextQueue().push(text, { final: true });
      const sentences = pieces.map(piece => typeof piece === 'string' ? piece : piece.text).filter(Boolean);
      if (state.speechQueue.length + sentences.length > 100) throw new Error('朗读队列已满');
      state.speechQueue.push(...sentences.map(text => ({ text, attemptId: metadata.attemptId ?? null, turn: metadata.turn ?? null }))); void nextSpeech();
    };
    state.stopPlayback = ({ notifyReply = true, keepQueue = false } = {}) => {
      state.speechEpoch++;
      state.engine.stopPlayback('user_stop');
      if (!keepQueue) state.speechQueue = [];
      state.speaking = false; state.speechComplete = false; state.encoded = null; state.speechId = null; state.activeSpeech = null; state.player.stop();
      const pending = state.speechRequest; state.speechRequest = null;
      state.playbackStopped = (async () => {
        await remote('stop-playback', { cancelReply: notifyReply });
        if (pending) { const job = await pending.catch(() => null); if (job && alive()) await remote('stop-playback', { speechId: job.speechId }); }
      })().catch(e => { if (alive()) setError(e.message); }).finally(() => { if (keepQueue && alive()) void nextSpeech(); });
    };
    state.cancelReply = event => {
      const matches = value => !!value && (event.attemptId ? value.attemptId === event.attemptId : event.turn != null ? value.turn === event.turn : true);
      state.speechQueue = state.speechQueue.filter(value => !matches(value));
      if (matches(state.activeSpeech)) state.stopPlayback({ notifyReply: false, keepQueue: true });
    };
    state.player = new PcmOutput({ onActive: value => { state.engine?.setPlaybackActive(value); if (!value && state.speechComplete) { state.speaking = false; void nextSpeech(); } } });
    state.engine = new StreamingVoiceEngine({ onEvent: event => {
      if (!alive()) return;
      if (event.type === 'turn_start') {
        const turn = { id: event.turnId, sequence: 0, frames: [] }; state.turns.set(turn.id, turn);
        enqueue(() => remote('asr-start', { turnId: turn.id }));
      } else if (event.type === 'audio_frame') {
        const turn = state.turns.get(event.turnId); if (!turn) return; turn.frames.push(event.pcm); if (turn.frames.length >= 5) flush(turn);
      } else if (event.type === 'turn_end') {
        const turn = state.turns.get(event.turnId); flush(turn); state.turns.delete(event.turnId);
        enqueue(async () => {
          const result = await remote('asr-finish', { turnId: event.turnId }); if (!alive()) return;
          state.engine.confirmTranscript?.({ sessionId, generation: state.generation, turnId: event.turnId, text: result.text });
          setDraft(result.text);
          if (result.text.trim() && preferences.current.autoSend && !preferences.current.locked) await sendText(result.text, remote, state.abort.signal);
        });
      } else if (event.type === 'turn_discarded') {
        const turn = state.turns.get(event.turnId); if (turn) { state.turns.delete(event.turnId); enqueue(() => remote('asr-cancel', { turnId: event.turnId })); }
      } else if (event.type === 'playback_gain') state.player.setGain(event.gain, event.rampSeconds);
      else if (event.type === 'playback_stop') { if (event.notifyRemote) state.stopPlayback(); else state.player.stop(); }
      else if (event.type === 'playback_audio') { try { state.player.play(event.pcm, event.sampleRate); } catch (e) { fail(e); } }
      else if (event.type === 'warning' && event.code?.startsWith('vad_')) setVadStatus('识别确认');
    } });
    state.ready = (async () => {
      await state.player.ready();
      state.abort.signal.throwIfAborted();
      if (!alive()) throw new Error('语音启动已取消');
      setVadStatus('加载中');
      try {
        const resources = await loadVadResources(remote, { signal: state.abort.signal });
        state.vad = await SileroVad.create({ ...resources, signal: state.abort.signal });
        state.engine.vad = state.vad;
        if (alive()) setVadStatus('人声检测');
      } catch (error) {
        state.abort.signal.throwIfAborted();
        if (alive()) { setVadStatus('识别确认'); setError('人声检测不可用，已切换识别确认'); }
      }
      state.abort.signal.throwIfAborted();
      state.engine.start({ sessionId, generation: state.generation, inputSampleRate: state.player.context.sampleRate });
      await remote('voice-start'); const watch = await remote('watch'); state.replySequence = watch.seq;
      const poll = async () => {
        try {
          const result = await remote('audio-poll', { after: state.sequence });
          if (state.speechRequest) await state.speechRequest;
          if (!alive()) return; state.sequence = result.seq;
          for (const event of result.events) {
            if (event.type === 'transcript-partial') setDraft(event.text);
            else if (event.type === 'audio' && event.speechId === state.speechId) state.engine.acceptAudio({ ...event, sessionId, generation: state.generation, pcm: base64Pcm(event.audioBase64) });
            else if (event.type === 'encoded-audio' && event.speechId === state.speechId) {
              const bytes=Uint8Array.from(atob(event.audioBase64),c=>c.charCodeAt(0));
              const encoded=state.encoded??{parts:[],bytes:0,next:0,mimeType:event.mimeType};
              if(event.sequence!==encoded.next||encoded.bytes+bytes.length>8*1024*1024||!['audio/wav','audio/mpeg'].includes(event.mimeType)||encoded.mimeType!==event.mimeType)throw new Error('朗读音频片段无效');
              encoded.parts.push(bytes);encoded.bytes+=bytes.length;encoded.next++;state.encoded=encoded;
            }
            else if (event.type === 'audio-notice' && event.speechId === state.speechId) setError(event.message);
            else if (event.type === 'audio-error' && event.speechId === state.speechId) { fail(new Error(event.message)); return; }
            else if (event.type === 'audio-end' && event.speechId === state.speechId) {
              if(state.encoded){
                const encoded=state.encoded;state.encoded=null;
                if(event.sequence!==encoded.next)throw new Error('朗读音频不完整');
                const bytes=new Uint8Array(encoded.bytes);let at=0;for(const part of encoded.parts){bytes.set(part,at);at+=part.length;}
                const decodingEpoch=state.speechEpoch;
                let decoded;
                try { decoded=await state.player.context.decodeAudioData(bytes.buffer); }
                catch(error) {
                  if(!alive()||event.speechId!==state.speechId||decodingEpoch!==state.speechEpoch)continue;
                  throw error;
                }
                if(!alive()||event.speechId!==state.speechId||decodingEpoch!==state.speechEpoch)continue;
                for(const frame of decodedPcmFrames(decoded)) {
                  state.engine.acceptAudio({sessionId,generation:state.generation,speechId:event.speechId,speechJobId:event.speechId,...frame});
                }
              }
              state.speechComplete = true; if (!state.player.sources.size) { state.speaking = false; void nextSpeech(); }
            }
          }
          const replies = await remote('poll', { after: state.replySequence }); if (!alive()) return;
          if (replies.expired) { state.stopPlayback({ notifyReply: false }); throw new Error('回复连接已结束，请重新开启语音'); }
          else {
            state.replySequence = replies.seq;
            if (replies.gap) state.stopPlayback({ notifyReply: false });
            for (const event of replies.events ?? []) {
              if (event.type === 'error') setError(event.message);
              else if (event.type === 'cancel') state.cancelReply(event);
              else if (event.type === 'sentence' && !replies.gap) {
                if (replyAttempt.current !== event.attemptId) { replyAttempt.current = event.attemptId; setReply(event.text); }
                else setReply(value => (value + event.text).slice(-12000));
                if (preferences.current.readReplies) state.say(event.text, event);
              }
            }
          }
        } catch (e) { fail(e); }
        if (alive()) { state.engine.tick(); state.timer = setTimeout(poll, 160); }
      };
      if (alive()) void poll();
    })();
    try { await state.ready; return state; } catch (e) { fail(e); throw e; }
  };
  const start = async ({recovering=false}={}) => {
    if (locked || (phase !== 'idle' && !(recovering && phase==='interrupted'))) return;
    if(localMode){await startMic();return;}
    const conversation=voiceMode==='conversation';setAutoSend(conversation);preferences.current={...preferences.current,autoSend:conversation};
    ttsControl.current?.stop();
    const attempt = ++startEpoch.current, lifeSignal = life.current?.signal; let state;
    const current = () => attempt === startEpoch.current && !lifeSignal?.aborted && (!state || runtime.current === state && !state.abort.signal.aborted);
    setError(''); setPhase('requesting');
    try {
      state = await ready({recovering}); if (!state || !current()) return;
      state.stopPlayback();
      state.mic = new StreamingMicrophone({ context: state.player.context, onSamples: samples => {
        if (!current()) return;
        if (!state.mic.echoCancellation && state.player.sources.size) return;
        try { state.engine.push(samples); } catch (e) { if (current()) { setError(e.message); void stop({ interrupted: true }); } }
      }, onError: e => { if (current()) { setError(e.message); void stop({ interrupted: true }); } } });
      await state.mic.start(); if (current()) { setPhase('listening'); if (!state.mic.echoCancellation) setError('回声消除未启用，朗读期间暂停采音'); }
    } catch (e) { if (current()) { setError(e.message); void stop({ interrupted: true }); } }
  };
  const recover = async () => {
    const signal = life.current.signal; setError('');
    const stopped = stop({ interrupted: true }), attempt = startEpoch.current;
    setPhase('recovering');
    try {
      await stopped; signal.throwIfAborted(); if (attempt !== startEpoch.current) return;
      const state = await ready({ recovering: true });
      if (attempt === startEpoch.current && runtime.current === state && !signal.aborted) setPhase('idle');
    } catch (error) { if (attempt === startEpoch.current && !signal.aborted) { setError(error.message); setPhase('interrupted'); } }
  };
  const command = async (action, payload = {}) => {
    const signal = life.current.signal; setError('');
    try {
      if (action === 'send') await sendText(payload.text, (action, value) => call(sessionId, action, value, signal), signal, { fresh: payload.fresh === true });
      else await call(sessionId, action, payload, signal);
    }
    catch (e) { if (!signal.aborted) setError(e.message); }
  };
  const configure = async (persist = false, remove = false) => {
    if (settingsBusy.current) return;
    settingsBusy.current = true; setBusy(true);
    const signal = life.current.signal; setError('');
    try {
      await stop(); await call(sessionId, remove ? 'delete-bailian-key' : 'configure-bailian', remove ? {} : { apiKey, region, persist }, signal);
      const value = await call(sessionId, 'status', {}, signal); if (!signal.aborted) { setStatus(value); setApiKey(''); }
    } catch (e) { if (!signal.aborted) setError(e.message); }
    finally { if (!signal.aborted) { settingsBusy.current = false; setBusy(false); } }
  };
  const checkVad = async () => {
    const signal = life.current.signal; setError(''); setVadStatus('检查中'); let detector;
    try {
      const resources = await loadVadResources((action, payload = {}) => call(sessionId, action, payload, signal), { signal });
      detector = await SileroVad.create({ ...resources, signal });
      await detector.push(new Int16Array(512));
      if (!signal.aborted) setVadStatus('人声检测就绪');
    } catch (error) { if (!signal.aborted) { setVadStatus('不可用'); setError(error.message); } }
    finally { await detector?.dispose(); }
  };
  const configured=async(profile,{close=false}={})=>{
    if(embedded){currentProfileEpoch.current++;showTtsProfile(profile,sessionId);}
    const signal=life.current.signal;
    const value=await call(sessionId,'status',{},signal);
    if(!signal.aborted){setStatus(value);setRegion(value.region??'beijing');setError('');if(close)setSettingsOpen(false);}
  };
  function handleVoiceAction(action) {
    if (!sessionId || locked) return;
    if(action==='mic'){
      if(['idle','interrupted'].includes(phase))void start({recovering:phase==='interrupted'});
      else if(localMic.current)void finishMic();else void stop();
    }else if(action==='output'){
      if(preferences.current.readReplies||talkback.current)endSpeaker();else void beginSpeaker();
    }
  }
  const voiceGlyph=kind=>h('svg',{viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.55,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},
    h('path',{d:kind==='mic'?'M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z M6 11v1a6 6 0 0 0 12 0v-1 M12 18v3M9 21h6':'M5 10h3l4-4v12l-4-4H5z M15 9a4 4 0 0 1 0 6 M18 6a8 8 0 0 1 0 12'}));
  const button = (label, onClick, disabled = false, props={}) => h('button', { type: 'button', onClick, disabled, ...props }, label);
  const active=!['idle','interrupted'].includes(phase);
  const micStatus={requesting:'正在准备麦克风',listening:'正在聆听',transcribing:'正在本地识别',recovering:'正在恢复会话',interrupted:'连接已中断'}[phase]||
    (!status?(error?'状态未读出':'正在读取状态…'):localMode?(prepared?'本地识别已就绪':localStatus?'待准备本地模型':'本地识别服务未就绪'):status.available?'百炼识别已配置':'待连接百炼识别');
  const entryState = !sessionId ? 'idle' : error || phase === 'interrupted' ? 'late' : active ? 'work' : status?.available ? 'ok' : 'idle';
  const entryLabel = phase === 'requesting' ? '语音：准备中' : phase === 'listening' ? '语音：聆听中' : entryState === 'late' ? '语音：异常' : '语音';
  const settings=(settingsOpen&&h(React.Fragment,null,
    h(TtsPanel,{sessionId,call,control:ttsControl,beforeStart:()=>stop(),onConfigured:configured,onServiceChange:setServiceMode}),
    serviceMode!=='bailian'&&h('details',null,h('summary',null,'百炼识别设置'),
      h('label',null,'地域',h('select',{'aria-label':'识别地域',value:region,onChange:e=>setRegion(e.target.value)},h('option',{value:'beijing'},'北京'),h('option',{value:'singapore'},'新加坡'))),
      h('label',null,'识别 API Key　',h('input',{type:'password',autoComplete:'off','aria-label':'识别 API Key',value:apiKey,onChange:e=>setApiKey(e.target.value)})),
      button('保存识别设置',()=>void configure(true),busy||!apiKey.trim()||!status?.keyStorage?.canSave))));
  if(embedded){
    const sessionReady=!!sessionId&&!locked;
    const profileMode=voiceProfile?.sessionId===sessionId?voiceProfile?.mode:null;
    const provider=readReplies&&runtime.current&&!localMode?'阿里云百炼':
      ({system:'本地朗读',bailian:'阿里云百炼',custom:'自定义朗读'})[profileMode]??'未读取';
    const canInsert=sessionReady&&typeof insertDraft==='function'&&!active&&!sending&&!!draft.trim();
    return ReactDOM.createPortal(h('div',{className:'ys-plugin',ref:anchor},
      h('section',{className:'sr-voice','aria-label':'云舒语音'},
        h(VoiceWorkbench,{React,mode:voiceMode,selectMode:setVoiceMode,active,phase,
          micStatus:micStatus,startMic:()=>handleVoiceAction('mic'),canStart:sessionReady&&(active||(localMode?prepared:status?.available)),
          readReplies,toggleRead:()=>handleVoiceAction('output'),stopRead:()=>{endSpeaker();ttsControl.current?.stop?.();},
          sessionReady,provider,settingsOpen,setSettingsOpen,settings,checkVad:()=>void checkVad(),vadStatus,canCheck:sessionReady&&!runtime.current&&vadStatus!=='检查中',
          draft,changeDraft:value=>{setDraft(value);setInsertNotice('');if(submission.current?.text!==value)setUncertain(false);},
          insertDraft:()=>{if(!canInsert)return;if(insertDraft(draft)){setDraft('');setInsertNotice('已放入原输入框');}else setInsertNotice('原输入框已变化，识别结果已保留。');},
          canInsert,insertNotice,error,reply,
          localPrepare:localMode&&!prepared&&localStatus&&button(preparing?'正在准备模型…':'准备本地语音模型',()=>void prepareLocal(),preparing)}))),target);
  }
  return ReactDOM.createPortal(h('div', { className: 'ys-plugin', ref: anchor }, button(
    h(React.Fragment, null,
      h('span', { className: 'ysu-chip-dot', 'data-s': entryState, 'aria-hidden': true }),
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': true },
        h('path', { d: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 }),
        h('path', { d: 'M6 11v1a6 6 0 0 0 12 0v-1M12 18v3m-4 0h8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' })),
      h('span', null, '语音')),
    () => setOpen(!open), !sessionId, { className: 'ysu-chip', 'aria-label': entryLabel, 'aria-pressed': active, title: entryLabel }), open && h(Panel, { anchor, label: '云舒语音', onClose: () => setOpen(false) },
    h('header',{className:'ys-voice-top'},
      h('strong',{role:'status','aria-label':'语音状态'},micStatus),
      button(settingsOpen?'完成':'语音设置',()=>setSettingsOpen(value=>!value),active,{'aria-expanded':settingsOpen})),
    !settingsOpen&&h('div',{className:'ys-voice-controls'},
      h('div',{className:'ys-voice-control'},
        button(h(React.Fragment,null,voiceGlyph('mic'),h('span',null,active?'停止输入':'开始语音输入')),()=>handleVoiceAction('mic'),
          !sessionId||locked||(!active&&!(localMode?prepared:status?.available)),{className:'ys-voice-action','aria-pressed':active,'data-channel':'mic'}),
        h('label',null,'麦克风用途',h('select',{'aria-label':'麦克风模式',value:voiceMode,disabled:active,onChange:e=>setVoiceMode(e.target.value)},
          h('option',{value:'conversation'},'对话'),h('option',{value:'dictation'},'听写')))),
      h('div',{className:'ys-voice-control'},
        button(h(React.Fragment,null,voiceGlyph('output'),h('span',null,readReplies?'停止朗读':'朗读回复')),()=>handleVoiceAction('output'),
          !sessionId||locked,{className:'ys-voice-action','aria-pressed':readReplies,'data-channel':'output'}),
        h('span',{className:'ys-voice-label'},readReplies?'已开启':'已关闭'))),
    localMode && !prepared && localStatus && button(preparing?'正在准备模型…':'准备本地语音模型',()=>void prepareLocal(),preparing),
    error && h('div', { className: 'ys-error', role: 'alert' }, error),
    settings,
    (voiceMode==='dictation'||draft||uncertain)&&h(React.Fragment,null,
      h('textarea', { 'aria-label': '识别结果', value: draft, maxLength: 12000, placeholder: '识别文本', onChange: e => { setDraft(e.target.value); if (submission.current?.text !== e.target.value) setUncertain(false); } }),
      uncertain ? button('核对后重新发送', () => { if (confirm('会话中没有这条消息，重新发送？')) void command('send', { text: draft, fresh: true }); }, sending || !draft.trim() || locked)
        :button('发送文字',()=>void command('send',{text:draft}),sending||!draft.trim()||locked)),
    reply && h('details',null,h('summary',null,'最近一次语音回复'),h('p', {'aria-label':'聊天回复',style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}, reply)),
    h('details',null,h('summary',null,'人声检测'),h('small',{'aria-label':'检测状态'},vadStatus),button('检查人声检测',()=>void checkVad(),!!runtime.current||vadStatus==='检查中'))
  )), target);
}

async function mountVoiceClient(ctx, info) {
  const disposeRemote = await ctx.remote.$mount(info);
  let ui;
  try {
    ui = ctx.inject(['remote.yunshuVoice', 'slots'], inner => {
      const container = document.createElement('div'), fallback = document.createElement('div');
      fallback.style.cssText = 'position:fixed;right:24px;bottom:24px;z-index:850;background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-primary,CanvasText);border-radius:12px';
      document.body.append(container, fallback);
      const style = document.createElement('style'); style.textContent = styles; document.head.append(style);
      const root = ReactDOMClient.createRoot(container);
      let selected = {}, active = false, pinned = null, target = fallback, closed = false;
      const call = async (sessionId, action, payload = {}, signal) => {
        const result = await inner.remote.yunshuVoice.request(sessionId, action, payload, signal);
        if (!result.ok) { const error = new Error(result.error.message); error.code = result.error.code; throw error; }
        return result.value;
      };
      const render = () => {
        if (closed) return;
        fallback.hidden = true;
        root.render(React.createElement(VoiceView, { sessionId: active ? pinned : selected.sessionId, locked: selected.locked, call, target,
          insertDraft: target!==fallback&&(!active||pinned===selected.sessionId)?selected.insertDraft:undefined,
          onActiveChange: value => { if (active === value) return; if (value) pinned = selected.sessionId; active = value; render(); } }));
      };
      function Entry(props) {
        const element = React.useRef(null);
        React.useLayoutEffect(() => {
          const node = element.current; selected = { sessionId: props.sessionId, locked: props.locked, insertDraft:props.insertDraft }; target = node; render();
          return () => { if (target === node) { target = fallback; render(); } };
        }, [props.sessionId, props.locked,props.insertDraft]);
        return React.createElement('span', { ref: element });
      }
      const bindDockSession = event => {
        const context=event.detail||{}
        selected={...context,...(target!==fallback&&selected.sessionId===context.sessionId&&selected.insertDraft?{insertDraft:selected.insertDraft}:{})}
        render()
      }
      selected = window.__yunshuLakeSession || {}
      window.addEventListener('yunshu:dock-session', bindDockSession)
      inner.effect(() => () => window.removeEventListener('yunshu:dock-session', bindDockSession))
      // 语音控件移入抽屉，原 Entry 继续管理录音、状态与 portal 目标。
      const voiceDockEntry = {
        group: 'panel', id: 'yunshuVoice', label: '语音',
        status: () => window.__yunshuHealth?.get('voice')?.state ?? 'unknown', describe: () => window.__yunshuHealth?.describe('voice') ?? '健康状态未接通',
        render: dockProps => React.createElement('div', { className: 'ysd-embedded-voice ysq-module' },
          React.createElement(Entry, { sessionId: dockProps.sessionId, locked:dockProps.locked, insertDraft:dockProps.insertDraft })),
      };
      ownDockEntries(inner, [voiceDockEntry]);
      render();
      inner.effect(() => () => { closed = true; root.unmount(); container.remove(); fallback.remove(); style.remove(); });
    });
    await ui;
  } catch (error) { await ui?.dispose(); await disposeRemote(); throw error; }
  return async () => { await ui.dispose(); await disposeRemote(); };
}

return {inject:["remote","slots"],apply:ctx=>{ctx.effect(()=>()=>disposeVadResources());return mountVoiceClient(ctx,remoteSpec("yunshuVoice",z,createTypertRemoteInfo))}};
}});
window.__ModuleLoader__.load({id:"@yunshu/dsh-desktop",factory:require=>({inject:["remote","slots"],apply:ctx=>{const health=window.__yunshuHealth;ctx.effect(()=>()=>health?.dispose?.());ctx.plugin(require("@yunshu/dsh-dock"));ctx.plugin(require("@yunshu/dsh-desktop/internal-memory"));ctx.plugin(require("@yunshu/dsh-desktop/internal-persona"));ctx.plugin(require("@yunshu/dsh-desktop/internal-voice"));ctx.plugin(require("@yunshu/dsh-desktop/file-receipts"));}})});

})();
