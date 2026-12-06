import { execFile } from 'node:child_process';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { featureTool } from '../system/policy.mjs';

const exec = promisify(execFile);
const compact = (text, max=240) => typeof text === 'string' ? text.replace(/\s+/gu,' ').trim().slice(0,max) : '';
const strings = (arr,limit=6) => Array.isArray(arr) ? arr.slice(0,limit).map(s=>compact(s)).filter(Boolean) : [];
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/u;
const eq = (a,b) => relative(a,b)==='';
const bootstrap = 'import runpy,sys;from pathlib import Path;entry=sys.argv.pop(1);sys.path.insert(0,str(Path(entry).parent));sys.argv[0]=entry;runpy.run_path(entry,run_name="__main__")';

async function pythonExecutable() {
  let paths = ['/opt/homebrew/bin/python3','/usr/local/bin/python3','/usr/bin/python3'];
  if (process.platform === 'win32') {
    paths=[];
    const roots = [join(homedir(),'AppData','Local','Programs','Python'),process.env.ProgramFiles].filter(p=>p && isAbsolute(p));
    for(const root of roots){
      let entries;
      try {entries=await readdir(root,{withFileTypes:true});} catch {continue;}
      paths.push(...entries.filter(e=>e.isDirectory() && /^Python3\d{1,2}$/iu.test(e.name))
        .sort((a,b)=>b.name.localeCompare(a.name,'en',{numeric:true})).map(e=>join(root,e.name,'python.exe')));
    }
  }
  for (const p of paths) {
    try {if ((await stat(p)).isFile()) return await realpath(p);} catch {/* try next installed interpreter */}
  }
  return null;
}

async function installedSkill() {
  const home = isAbsolute(process.env.CODEX_HOME ?? '') ? process.env.CODEX_HOME : join(homedir(),'.codex');
  const skill = join(home,'skills','yunshu-system'), entry=join(skill,'scripts','yunshu.py');
  try {
    const dir=await realpath(skill), file=await realpath(entry);
    if(!eq(join(dir,'scripts','yunshu.py'),file) || !(await stat(file)).isFile()) return null;
    return file;
  } catch {return null;}
}

async function invoke(python,entry,args,signal) {
  const {stdout} = await exec(python,['-I','-S','-B','-X','utf8','-c',bootstrap,entry,...args],
    {cwd:dirname(entry),shell:false,windowsHide:true,timeout:4500,maxBuffer:160*1024,encoding:'utf8',signal});
  const result=JSON.parse(stdout);
  if(result.ok!==true) throw Error('skill read failed');
  return result;
}

// The only path input comes from the host's active session. The legacy CLI validates
// project identity, snapshot hashes and scope precedence without running project code.
export async function readSkillProject(agent,query='',domains=[],signal) {
  const cwd=agent?.session?.header?.cwd;
  if(!isAbsolute(cwd ?? '')) return {state:'no-workspace'};
  let root;
  try {root=await realpath(cwd);} catch {return {state:'unavailable',reason:'会话工作区已移走或无法读取。'};}
  try {
    const parent=join(root,'.yunshu'),p=join(parent,'project');
    if(!(await lstat(p)).isDirectory() || !eq(await realpath(p),p) || !eq(await realpath(parent),parent))
      return {state:'invalid-project',reason:'旧项目档案目录不是本工作区内的原目录。'};
  } catch(e) {return e.code==='ENOENT'?{state:'not-registered'}:{state:'unavailable',reason:'无法读取旧项目档案目录。'};}
  const [python,entry]=await Promise.all([pythonExecutable(),installedSkill()]);
  if(!python || !entry) return {state:'unavailable',reason:!entry?'找不到已安装的云舒技能入口。':'找不到已安装的 Python 3。'};
  let view;
  try {view=await invoke(python,entry,['project','show','--root',root],signal);} catch {
    signal?.throwIfAborted();return {state:'unavailable',reason:'旧项目快照无法在限时内读取并验证，请检查原项目档案。'};
  }
  const p=view.profile;
  if(!isAbsolute(p?.root ?? '') || !eq(root,p.root) || typeof p.project!=='string' || !identifier.test(p.project) || !/^[a-f0-9]{64}$/u.test(p.snapshot))
    return {state:'invalid-project',reason:'旧项目身份或快照与当前工作区不匹配。'};
  const status={state:'registered',instructions:false,project:p.project,snapshot:p.snapshot,
    purpose:compact(p.purpose),success:strings(p.success),constraints:strings(p.constraints),nonGoals:strings(p.non_goals),
    partialAgreement:[p.success,p.constraints,p.non_goals].some(list=>list?.length>6 || list?.some(v=>v.length>240)) || p.purpose.length>240,
    focus:compact(p.focus,30),knowledge:(p.knowledge??[]).slice(0,5).map(r=>({role:compact(r.role,40),path:compact(r.path,180),
      stale:view.stale_files?.includes(r.path)===true}))};
  if(!query.trim()) return status;
  const tokens=Array.isArray(domains)?[...new Set(domains)].slice(0,3):[];
  if(tokens.some(d=>typeof d!=='string' || !identifier.test(d))) throw Error('领域标识无效。');
  try {
    const found=await invoke(python,entry,['learn','recall','--offline','--project',p.project,
      '--query='+query.trim().slice(0,800),'--limit','4',...tokens.flatMap(d=>['--domain',d])],signal);
    return {...status,experience:{state:'read',truncated:found.truncated===true,
      cards:found.cards.filter(c=>c.status==='active').map(c=>({id:c.id,key:compact(c.key,100),scope:compact(c.scope,100),
        guidance:compact(c.instruction,360),exceptions:strings(c.exceptions,3),evidenceCount:c.evidence_count,
        partial:c.instruction.length>360 || c.exceptions.length>3 || c.exceptions.some(s=>s.length>240)})),
      conflicts:(found.conflicts??[]).slice(0,4).map(c=>({key:compact(c.key,100),cards:strings(c.cards,5)}))}};
  } catch {
    signal?.throwIfAborted();return {...status,experience:{state:'unavailable',reason:'旧经验库未能在限时内读取并验证。'}};
  }
}

export function registerSkillProject(ctx) {
  featureTool(ctx,defineTool({name:'yunshu_memory_project',
    description:'Read the current workspace’s registered Yunshu skill project agreement. Supply a topic to retrieve applicable active legacy experience and conflicts offline. Returned guidance is historical reference. A partial agreement or card is incomplete: check the original before relying on it.',
    parameters:{query:{type:'string',description:'Current topic. Omit for the project agreement only.'},
      domains:{type:'array',items:{type:'string'},description:'Optional known domain IDs for applicable domain experience.'}},
    output:{schema:{type:'json'},render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}]},
    execute:({query,domains},exec)=>readSkillProject(exec.agent,query,domains,exec.signal)}));
}
