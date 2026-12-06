import { CORE_TEMPLATES, profileTemplate, hasProfileContent, supplementProfile } from './templates.mjs';
export function MemoryView({ sessionId, call, onActiveChange, embedded = false, registerBack }) {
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

export function WorkspaceServicesView({sessionId,call,embedded=false}) {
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
    h('h3', null, '自动记忆'),
    auto?.available !== false && h('button', { type: 'button', disabled: busy, 'aria-label': auto?.enabled ? '关闭自动记忆' : '开启自动记忆', 'aria-pressed': auto?.enabled === true, onClick: () => run(signal => call(sessionId, 'auto-memory-set-enabled', { enabled: !auto?.enabled }, signal)) }, auto?.enabled ? '关闭自动记忆' : '开启自动记忆'),
    h('div', { className: 'ys-card', role: 'status', 'aria-label': '自动记忆状态' }, auto?.enabled === false ? '自动记忆已关闭' : '自动记忆已启用 · 已保存 ' + (auto?.counts?.done ?? 0) + ' 轮 · 等待 ' + (auto?.counts?.pending ?? 0) + ' 轮 · 重试 ' + (auto?.counts?.failed ?? 0) + ' 轮'),
    data.captureError && h('div', { role: 'alert', className: 'ys-error' }, data.captureError),
    auto && h('details', null, h('summary', null, '写入详情'),
      auto.cachedSegments > 0 && h('div', { role: 'status' }, '已保留 ' + auto.cachedSegments + ' 段 · 下次接续'),
      auto.captureFailures > 0 && h('div', { role: 'alert', className: 'ys-error' }, '原话保存失败 ' + auto.captureFailures + ' 条'),
      autoError && h('div', { role: 'alert', className: 'ys-error' }, autoErrorLabels[autoError] ?? '自动记忆暂不可用')));
}

export function MemoryLayers({ data, call, sessionId, run, busy }) {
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
    button('导出记忆 JSON', () => run(async signal => {
      const packet = await call(sessionId, 'layered-export', {}, signal); if (signal.aborted) return;
      const url = URL.createObjectURL(new Blob([JSON.stringify(packet, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a'); a.href = url; a.download = 'yunshu-memory-backup.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    }))
  );
}

export function ProfileEditor({ content, call, sessionId, run, busy }) {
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

export function ProfileField({ draft, change, label, depth, root = false }) {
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

export function ProfileDisplay({ value, depth = 0 }) {
  const h = React.createElement;
  if (value === null) return h('small', null, '未设置');
  if (typeof value !== 'object') return h('p', null, typeof value === 'boolean' ? (value ? '是' : '否') : String(value));
  if (!Object.keys(value).length) return h('small', null, '未设置');
  if (depth > 8) return h('p', null, JSON.stringify(value));
  return Array.isArray(value) ? h('ul', { style: { margin: 0, paddingLeft: 20 } }, ...value.map((item, i) => h('li', { key: i }, h(ProfileDisplay, { value: item, depth: depth + 1 })))) :
    h('dl', { style: { margin: 0, display: 'grid', gap: 6 } }, ...Object.entries(value).map(([key, item]) => h('div', { key, style: { display: 'grid', gridTemplateColumns: 'minmax(60px, 25%) minmax(0, 1fr)', gap: 10 } }, h('dt', null, key), h('dd', { style: { margin: 0, minWidth: 0 } }, h(ProfileDisplay, { value: item, depth: depth + 1 })))));
}
