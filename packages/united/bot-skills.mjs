import {createHash} from 'node:crypto';
import {action,need} from './bot-authority.mjs';

export const operations={inspect_skill:['name','catalogRef']};
const fields=['name','source','path','description','version'];
const text=value=>typeof value==='string'&&value.length?value:null;
const snapshot=row=>Object.fromEntries(fields.map(k=>[k,text(row[k])]));
// This binds the catalog descriptor and its session, NOT skill bytes, installation or adoption.
const catalogRef=(sid,cwd,row)=>createHash('sha256').update(JSON.stringify(['skill-directory-v1',sid,cwd,row])).digest('hex');

export async function handle(catalog,{agent,p,signal}) {
  const session=agent.session,sid=session.id,cwd=session.header.cwd,options={cwd,scope:agent,signal};
  const current=()=>{signal?.throwIfAborted();need(agent.session===session&&session.id===sid&&session.header.cwd===cwd,'原会话或工作区已切换，请刷新技能目录。');};
  const entries=await catalog.list(options);current();
  const groups=new Map();
  for(const raw of entries){
    if(!raw||typeof raw!=='object')continue;
    const row=snapshot(raw);if(!row.name)continue;
    const group=groups.get(row.name)??[];group.push(row);groups.set(row.name,group);
  }
  const items=[];let detail=null;
  for(const [name,group] of groups){
    const row=group[0],unique=group.length===1;
    items.push({id:name,kind:'skill',title:name,status:unique?'目录可见':'同名待核对',
      lines:unique?[row.description].filter(Boolean):['目录返回了多个同名条目，暂不按名称打开。'],
      actions:unique?[action('inspect_skill','查看技能详情',{name,catalogRef:catalogRef(sid,cwd,row)})]:[]});
  }
  if(p.operation){
    const group=groups.get(p.name),row=group?.[0];
    need(group?.length===1&&p.catalogRef===catalogRef(sid,cwd,row),'目录条目已变化，请刷新后重新选择。');
    const record=await catalog.get(row.name,options);current();need(record,'技能详情当前不可读取。');
    const result=snapshot(record);
    need(result.name===row.name&&fields.every(k=>row[k]===null||result[k]===row[k]),'技能详情与所选目录条目不一致，请刷新。');
    detail={id:row.name,kind:'skill',title:result.name,description:result.description,source:result.source,path:result.path,
      ...(result.version?{version:result.version}:{}),actions:[],note:'这里显示目录资料。安装看原工单的安装回执；是否被工单采用，看对应工序记录。'};
  }
  return {lines:[items.length+' 项当前工作区技能'],items,detail};
}
