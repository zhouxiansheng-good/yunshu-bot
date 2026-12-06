import {decimalNet,decimalFigure} from './goal-decimal.mjs';
// Read-only arithmetic from one replayed contract and version. A balance is not authority to run.
// Do not sum individual goal_call entries into usage: open calls are covered by the operation hold.
const dims=[['modelCalls','maxModelCalls'],['tokens','maxTokens'],['costUsd','maxCostUsd']];
const amount=(n,key)=>typeof n==='number'&&Number.isFinite(n)&&n>=0&&(key==='costUsd'||Number.isSafeInteger(n));
export function goalBudgetView({contract,state,frozenRead}){
 const cap=contract?.budget,used=state?.usage,op=state?.operation,res=state?.reservation;
 if(!cap||!used||state.contractDigest!==contract.contractDigest||!Number.isSafeInteger(state.version)||
   (!op?op!==null||res!==null:!res||!op.id||op.id!==res.operationId||!['prepared','unknown','usage_unknown'].includes(op.status)))return null;
 // Each admitted operation consumes one step at prepare; it is not another billable hold.
 const limit=cap.maxAttempts,spent=used.attempts;
 const attempts=Number.isSafeInteger(limit)&&limit>0&&Number.isSafeInteger(spent)&&spent>=0&&spent<=limit?
   {limit,used:spent,remaining:limit-spent}:null;
 const rows=[];
 for(const [key,k] of dims){
   const limit=cap[k],settled=used[key],reserved=res?res[key]:0;
   if(![limit,settled,reserved].every(n=>amount(n,key)||(key!=='modelCalls'&&n===null)))return null;
   const carry=key==='costUsd'?state.costUsdExact:null,spent=carry??settled;
   const delta=[limit,spent,reserved].includes(null)?null:decimalNet([limit],[spent,reserved]);
   const over=delta?.startsWith('-'),balance=delta===null?null:decimalFigure(over?'0':delta),excess=over?decimalFigure(delta.slice(1)):null;
   const exact={...(carry?{settled:carry}:{}),...(balance?.text?{available:balance.text}:{}),...(excess?.text?{overrun:excess.text}:{})};
   rows.push({key,limit,settled,reserved,available:balance?.value??null,overrun:excess?excess.value:0,...(Object.keys(exact).length?{exact}:{})});
 }
 return {schema:'goal-budget-view/v1',runId:contract.source.rootRunId,objectiveId:contract.objectiveId,version:state.version,
   hold:op?.status??'none',attempts,rows,...(op&&frozenRead?.operationId===op.id?{frozenRead}:{})};
}
