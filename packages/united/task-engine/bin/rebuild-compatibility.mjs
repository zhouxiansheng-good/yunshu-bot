import { reduce, REDUCER_REV } from './reducer.mjs'

// Per-run projection preflight only: it never signs off on host or outbox rollback.
const stop=(verdict,issues)=>({failure:{verdict,issues}})
export function inspectRebuild(frames,actual,present){
  // This contract describes this reader, not an authorization to roll back the whole host.
  const frameFields=new Set(['seq','run_id','op_id','req_digest','op','payload','at','prev_hash','hash','receipt'])
  const receiptFields=new Set(['op_id','run_id','seq','at','result'])
  for(const f of frames){
    if(Object.keys(f).some(k=>!frameFields.has(k)))return stop('INCOMPATIBLE_REPLAY',[{code:'UNSUPPORTED_FRAME_FIELDS',seq:f.seq}])
    if(!f.receipt || f.receipt.result!=='committed' || Object.keys(f.receipt).some(k=>!receiptFields.has(k)))
      return stop('INCOMPATIBLE_REPLAY',[{code:'UNSUPPORTED_RECEIPT',seq:f.seq}])
  }
  if(present && (!actual || typeof actual!=='object' || Array.isArray(actual)))return stop('INCOMPLETE_REPLAY',[{code:'INVALID_PROJECTION'}])
  if(actual && Object.hasOwn(actual,'reducer_rev') && !(Number.isSafeInteger(actual.reducer_rev)&&actual.reducer_rev>=1&&actual.reducer_rev<=REDUCER_REV))
    return stop('INCOMPATIBLE_REPLAY',[{code:'UNSUPPORTED_REDUCER_REV'}])
  if(actual && (Object.hasOwn(actual,'source_seq')||Object.hasOwn(actual,'source_hash')) && !frames.some(f=>f.seq===actual.source_seq&&f.hash===actual.source_hash))
    return stop('INCOMPATIBLE_REPLAY',[{code:'PROJECTION_FROM_DIFFERENT_HISTORY'}])
  const { state: replayed, unreconstructable, unsupported, source_seq, source_hash } = reduce(frames)
  if(unsupported?.length)return stop('INCOMPATIBLE_REPLAY',unsupported)
  if(unreconstructable.length)return stop('INCOMPLETE_REPLAY',unreconstructable.map(reason=>({code:'PARTIAL_REPLAY',reason})))
  if(actual && Object.keys(actual).some(k=>!Object.hasOwn(replayed,k)&&!['veto','_watch','revisions'].includes(k)))
    return stop('INCOMPATIBLE_REPLAY',[{code:'UNSUPPORTED_PROJECTION_FIELDS'}])
  return {state:replayed,source_seq,source_hash}
}
