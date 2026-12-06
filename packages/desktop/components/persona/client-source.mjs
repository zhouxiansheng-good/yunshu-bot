export function PersonaView({ sessionId, call, onActiveChange, embedded = false }) {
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
