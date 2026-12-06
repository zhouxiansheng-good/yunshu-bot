// Durable evidence of a desktop owner's explicit workspace dispatch, separate from chat messages.
import {createHash, randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,linkSync,unlinkSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {canonical} from './task-engine/bin/ledger-v2.mjs';
export function boardReceipts(dir=join(homedir(),'.dsh','yunshu','goal-panel-receipts')){
  const digest=v=>createHash('sha256').update(canonical(v)).digest('hex');
  const file=ref=>join(dir,digest(ref)+'.json');
  // Historical receipts retain their original digest; they never gain a member grant.
  const binding=(env,ref,source,criteria,budget,scope,routes,backups,grant)=>digest([env.root,env.workspace,ref,source.objectiveId,source.sourceDigest,criteria,budget,scope,...(routes===undefined?[]:[routes]),...(backups===undefined?[]:[backups]),...(grant===undefined?[]:[grant])]);
  function matches(...args){let data;try{data=JSON.parse(readFileSync(file(args[1]),'utf8'));}catch{return false;}return data?.binding===binding(...args);}
  function verify(...args){if(!matches(...args))throw Error('目标授权与原工作区、预算或验收条件不一致。');}
  function record(...args){mkdirSync(dir,{recursive:true,mode:0o700});const dest=file(args[1]),tmp=dest+'.'+randomUUID();writeFileSync(tmp,JSON.stringify({binding:binding(...args)}),{flag:'wx',mode:0o600});try{try{linkSync(tmp,dest);}catch(e){if(e.code!=='EEXIST')throw e;}verify(...args);}finally{unlinkSync(tmp);}}
  return {matches,verify,record};
}
