import {createHash} from 'node:crypto';
import {basename} from 'node:path';
const digest=v=>createHash('sha256').update(v).digest('hex');
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
function roleText(v){
  return [
        v.plan&&'Claude 规划\n'+v.plan.steps.join('\n'),
        v.evidence&&'GPT 交付\n'+(v.evidence.text||'')+'\n'+v.evidence.files.map(f=>f.path+'  '+f.sha256).join('\n'),
        v.evidence?.scopeRechecked&&'已用原执行回执重新核对工作区，本次未重跑写入。',
        v.evidence?.createdDirs?.map(path=>'已建立目录　'+path).join('\n'),
        v.evidence?.removed?.map(f=>(f.beforeSha256?'已删除　':'原已不存在　')+f.path).join('\n'),
        v.evidence?.removedDirs?.map(f=>'目录已清理　'+f.path).join('\n'),
        v.evidence?.commands?.map(c=>(c.command||'命令')+'　'+(Number.isInteger(c.exitCode)?'退出码 '+c.exitCode:'未取得退出码')).join('\n'),
        v.evidence?.checks?.map(c=>c.label+'　'+(Number.isInteger(c.exitCode)?'退出码 '+c.exitCode:c.status==='unobserved'?'未见运行记录':'未取得退出码')).join('\n'),
        v.evidence?.incomplete?.join('\n'),
        v.installations?.map(row=>'宿主安装　'+row.name+'（'+row.scope+'）：'+row.status+(row.targetMatches&&row.discovered?'，已核对可发现':'，尚待安装核对')).join('\n'),
        v.evidence?.channels?.receipts.map(r=>'使用渠道　'+r.name+'\n'+r.summary).join('\n'),
        v.review&&'Claude 审核\n'+[v.review.summary,...v.review.issues].join('\n'),
        v.report&&'DeepSeek 已汇报　'+v.report.code
      ].filter(Boolean).join('\n\n');
}
// This fingerprint versions a read; it does not select a workspace or grant access.
// Board projection uses already loaded fields. No open/stat/hash of referenced artifacts.
export function previewSnapshot(scope,t,v){
 if(v.commandHeld||v.revisionStale)return null;
 const tail=t.frames.at(-1)?.hash;
 if(!hex(tail))return null;
 let kind,text=null,version;
 if(v.audition){const a=v.audition;kind='narration-impact';version=[a.status,a.revision,a.generation,a.sha256];}
 else if(v.workflow){kind='role-receipt';try{text=roleText(v);}catch{return null;}version=[v.phase,v.plan?.runId,v.plan?.binding,v.evidence?.runId,v.evidence?.digest,v.review?.runId,v.review?.binding,v.report?.code,digest(text)];}
 else{
  // An archived submission describes what was received; its mutable URI is not a playback grant.
  const b=t.frames.findLast(f=>f.op==='recv'&&f.payload.from==='builder'),p=b?.payload;
  const rev=t.frames.findLast(f=>f.op==='new'||f.op==='revise'),issued=t.frames.findLast(f=>f.op==='dispatch'&&f.payload.part==='builder');
  if(!p||!rev||!issued||!(rev.seq<issued.seq&&issued.seq<b.seq)||p.parent_id!==issued.payload.message_id||
     t.state?.pending?.[p.parent_id]?.status!=='settled'||t.state.pending[p.parent_id].part!=='builder'||p.to!=='self'||
     !['review','done'].includes(v.phase)||p.message_id!==v.receipt||!hex(p.envelope_sha256)||p.kind!=='finding'||
     !Array.isArray(p.evidence)||p.evidence_count!==p.evidence.length||!p.evidence.every(e=>typeof e?.uri==='string'&&hex(e.sha256)))return null;
  kind='historical-receipt';text=['历史收件 · '+p.message_id,...p.evidence.map(e=>basename(e.uri.split(/[?#]/u)[0].replaceAll('\\','/'))+'  '+e.sha256),
   '以上来自原收件记录，未打开或核实当前文件。'].join('\n');version=[b.hash,p.envelope_sha256,digest(text)];
 }
 const previewBinding=digest(JSON.stringify(['ys-preview-v1',scope,t.projectRoot??null,t.id,tail,kind,version]));
 return {kind,text,previewBinding};
}
