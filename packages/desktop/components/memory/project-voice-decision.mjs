// Deliberately a closed vocabulary: a quote, question, private aside or pasted
// transcript must never become an instruction shared with external members.
export function decisionHeader(session,event){
  const h=session?.header;
  if(!h || h.isSeeded || h.parentSession!=null || !session.isOwnSeq?.(event.seq) ||
     session.eventAt?.(event.seq)!==event)return null;
  // SDK v4 omits origin for a newly created root session. Do not grant this
  // default to raw headers, inherited events, unknown formats or delegated work.
  return h.origin===undefined && h.version===4 && h.isSeeded===false ? {...h,origin:'main'} : h;
}
export function voiceDecision(header,event){
  if(!header?.cwd || !['main','primary','user'].includes(header.origin) ||
     (header.delegationDepth??0)!==0 || event?.type!=='user/message' ||
     event.data?.source?.kind!=='user' || String(event.data.source.rpcId??'').startsWith('ys-task:'))return null;
  const parts=event.data.content;
  if(!Array.isArray(parts)||parts.length!==1||parts[0]?.type!=='text'||typeof parts[0].text!=='string')return null;
  const m=/^(?:这个项目|本项目|这个系列)(?:的)?[，, ]?(配音(?:统一|以后|一律)?(?:不用|不要用|不使用|改用|使用)(?:活泼童声|童声|成年女声|成年男声|成人声线))[。！!]?$/u.exec(parts[0].text.trim());
  return m?.[1]??null;
}

const toneEnding=/(?:活泼童声|童声|成年女声|成年男声|成人声线)$/u;

function olderThanKnownDecision(store,scope,sourceId,subject,overlaps){
  const incoming=store.evidence.source(scope,sourceId);
  const at=incoming?.payload.timestamp;
  if(!at)return false; // A capture time alone does not order different chats.
  // A withdrawn choice must not allow a previously unseen older chat message to
  // restore that slot. Read source metadata only; never re-share a retired value.
  const rows=store.db.prepare(`SELECT o.subject,o.value FROM yunshu_observations o
    JOIN yunshu_sources s ON s.scope=o.scope AND s.id=o.source_id
    WHERE o.scope=? AND o.predicate='成员共享约定' AND o.kind='fact' AND o.source_mode='user_report'
      AND (o.state IN ('confirmed','withdrawn') OR o.state='superseded' AND o.version>1)
      AND s.role='user' AND s.session_id<>?
      AND (o.subject='项目选用音色' OR o.subject LIKE '项目禁用音色:%')
      AND julianday(json_extract(s.payload,'$.timestamp')) >= julianday(?)`).iterate(scope,incoming.session_id,at);
  // For equal cross-chat times there is no trusted tie-breaker. Keep the known
  // decision; the incoming source still goes into the archive. In one chat the
  // caller already enforces native sequence rather than inferring order by time.
  for(const row of rows)if(row.subject===subject||overlaps(row))return true;
  return false;
}

// Called inside the archive event transaction after replay/order checks.
export function recordVoiceDecision(store,scope,sourceId,value){
  const denied=/不用|不要用|不使用/u.test(value);
  const tone=value.match(toneEnding)[0];
  const subject=denied?'项目禁用音色:'+tone:'项目选用音色',predicate='成员共享约定';
  // Selecting an adult voice does not revoke a separate prohibition on child voices.
  const conflicts=(selected,excluded)=>selected===excluded ||
    (excluded==='童声' && selected==='活泼童声') ||
    (excluded==='成人声线' && ['成年女声','成年男声'].includes(selected));
  const overlaps=row=>{
    const oldTone=JSON.parse(row.value).match(toneEnding)?.[0];
    return denied && row.subject==='项目选用音色' && conflicts(oldTone,tone) ||
      !denied && row.subject.startsWith('项目禁用音色:') && conflicts(tone,oldTone);
  };
  const input={subject,predicate,value,quote:value,kind:'fact',modality:'text',source_mode:'user_report',source_id:sourceId};
  if(olderThanKnownDecision(store,scope,sourceId,subject,overlaps)){
    // Keep the original source readable, but link its non-current status so
    // ordinary recall cannot smuggle the rejected decision back as history.
    // A version-1 superseded row never held the slot or replaced another row.
    store.evidence._insert(scope,{...store.evidence._validate(scope,input,false),state:'superseded'});
    return;
  }
  const others=store.db.prepare("SELECT id,subject,value FROM yunshu_observations WHERE scope=? AND predicate=? AND state='confirmed' AND (subject='项目选用音色' OR subject LIKE '项目禁用音色:%')").all(scope,predicate);
  for(const row of others)if(overlaps(row))
    store.db.prepare("UPDATE yunshu_observations SET state='superseded',version=version+1 WHERE scope=? AND id=?").run(scope,row.id);
  const prior=store.db.prepare(`SELECT o.id,o.version,o.value FROM yunshu_observations o
    JOIN yunshu_sources s ON s.id=o.source_id AND s.scope=o.scope
    WHERE o.scope=? AND o.subject=? AND o.predicate=? AND o.state='confirmed' AND s.withdrawn=0`).all(scope,subject,predicate);
  if(prior.length>1)throw Error('项目音色已有多项有效约定，请核对来源。');
  if(prior[0] && JSON.parse(prior[0].value)===value)return;
  if(!prior.length){store.evidence.addInTransaction(scope,input,{confirmed:true});return;}
  // Replacement and archival must commit together; do not open a nested transaction.
  const old=prior[0], clean=store.evidence._validate(scope,input,true);
  store.evidence._insert(scope,clean,old.id);
  store.db.prepare("UPDATE yunshu_observations SET state='superseded',version=version+1 WHERE scope=? AND id=?").run(scope,old.id);
}
