import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {dirname,join} from 'node:path';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const json=value=>JSON.stringify(value,null,2)+'\n';
const pathId='config/yunshu-directory/modules.json';
const clean=value=>typeof value==='string'&&value.length<=200&&!/[\u0000-\u001f\u007f]/u.test(value);
function readConfig(file){
  if(!existsSync(file))return {revision:0,modules:[],channels:[],switches:{}};
  const body=readFileSync(file);const value=JSON.parse(body.toString('utf8'));
  if(!value||typeof value!=='object'||Array.isArray(value)||!Array.isArray(value.channels))throw Error('云舒渠道目录不是有效 JSON。');
  return {value,body};
}
function channel(value){return value&&typeof value==='object'&&!Array.isArray(value)&&
  clean(value.id)&&clean(value.moduleId)&&clean(value.name)&&clean(value.purpose)&&
  (value.binding===null||clean(value.binding));
}
function normalize(config){
  const next=structuredClone(config),comm=next.modules.find(row=>row.id==='communications')||next.modules.find(row=>row.name==='即时通讯');
  if(!comm)throw Error('云舒渠道目录缺少即时通讯模块。');
  const current=next.channels.filter(channel),moduleId=comm.id;
  const add=(binding,name,purpose)=>{
    if(!current.some(row=>row.binding===binding)){
      const row={id:'channel-'+randomUUID(),moduleId,name,purpose,binding};next.channels.push(row);current.push(row);
    }
  };
  add('bridge.qq.send','QQ 外部发送','通过 OneBot v11 发送纯文本，回执由 QQ 桥提供。');
  add('bridge.wechat.send','微信外部发送','通过本地微信 sidecar 发送纯文本，回执由微信桥提供。');
  next.revision=Number.isSafeInteger(next.revision)?next.revision+1:1;
  return next;
}
export function createBuiltinMaintenanceRepairers({directoryFile,rollbackRoot}={}){
  if(typeof directoryFile!=='string'||typeof rollbackRoot!=='string')return [];
  const backup=token=>join(rollbackRoot,token+'.json');
  return [{
    id:'sync-communication-bindings',
    match:(diagnosis,proposal)=>diagnosis.component==='channel'&&proposal.scopePaths.includes(pathId)&&
      /^同步云舒通讯目录/u.test(proposal.changeSummary),
    async apply({proposal,signal}){
      signal?.throwIfAborted();const before=readConfig(directoryFile),next=normalize(before.value),token=randomUUID();
      mkdirSync(rollbackRoot,{recursive:true});writeFileSync(backup(token),before.body,{flag:'wx'});
      const tmp=directoryFile+'.'+randomUUID()+'.tmp';writeFileSync(tmp,json(next),{flag:'wx'});renameSync(tmp,directoryFile);
      signal?.throwIfAborted();return {changedPaths:[pathId],rollbackToken:token};
    },
    async validate(){
      const {value}=readConfig(directoryFile);return value.channels.some(row=>row.binding==='bridge.qq.send')&&
        value.channels.some(row=>row.binding==='bridge.wechat.send');
    },
    async rollback({execution}){
      const token=execution.rollbackToken;if(typeof token!=='string'||!/^[a-f0-9-]{36}$/u.test(token))return false;
      const file=backup(token);if(!existsSync(file))return false;const body=readFileSync(file);const parsed=JSON.parse(body.toString('utf8'));
      if(!parsed||!Array.isArray(parsed.channels))return false;const tmp=directoryFile+'.'+randomUUID()+'.tmp';writeFileSync(tmp,body,{flag:'wx'});renameSync(tmp,directoryFile);return true;
    },
  }];
}
export {pathId};
