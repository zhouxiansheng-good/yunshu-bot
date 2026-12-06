import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
export {removePlannedEntries} from './scoped-filesystem.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const serverPath = fileURLToPath(import.meta.url);
const toolName = 'remove_planned_entries';

export function removalDirectories(plan, goal, cwd) {
  if (Array.isArray(plan.removeEmptyDirs)) return plan.removeEmptyDirs;
  // Older cleanup plans could represent the files only. Recover a parent solely
  // from an explicit, standalone "目标：删除 <literal path> 目录…" in the user ticket.
  const literal = String(goal).replaceAll('\\','/').match(/^(?:目标[：:]\s*)?删除\s+([^\r\n]+?)\/?\s+目录(?:及|和|[。\s]|$)/mu)?.[1];
  if (!literal) return [];
  return [...new Set((plan.removeFiles??[]).map(name=>dirname(name).replaceAll('\\','/')))]
    .filter(name=>name!=='.' && (literal===name || literal===resolve(cwd,name).replaceAll('\\','/')));
}

export function removalServerArgs({manifestPath,sha,codex,backend}) {
  return [serverPath,manifestPath,sha,codex,backend??''];
}

// Only report a repository-wide inventory when the ticket expressly asks for
// one. Newly discovered caches are findings; they never expand the delete list.
export function requestedCacheScan(task) {
  const text=[task.goal,task.acceptance].join('\n');
  if (!text.includes('__pycache__') || !text.includes('.pyc') || !/(全仓|全项目|整个工作区|全工作区)/u.test(text)
      || !/(不再存在|结果为空|无残留|没有残留)/u.test(text)) return null;
  const target=task.target?.replaceAll('\\','/')||'.';
  return target==='.' || target.split('/').every(part=>part && !part.startsWith('.') && !/[<>:"|*?]/u.test(part)) ? target : null;
}

export function auditCacheEntries(scope,root) {
  if(root!=='.' && scope.get(root)!=='dir') return {root,checked:false,reason:'目标目录不存在或不可遍历。'};
  let count=0;
  const matches=[];
  for(const path of scope.keys()) {
    if ((root==='.' || path===root || path.startsWith(root+'/')) && /(?:^|\/)__pycache__$|\.pyc$/iu.test(path)) {
      count++;
      if(matches.length<32) matches.push(path);
    }
  }
  return {root,checked:true,count,matches};
}

function applyInSandbox(manifest,codex,backend) {
  // Pass immutable packaged code on argv and strictly parsed data on stdin.
  // This avoids granting a task sandbox read access to the private host profile.
  const program=readFileSync(new URL('./scoped-filesystem.mjs',import.meta.url),'utf8')+
    "\nprocess.stdout.write(JSON.stringify(removePlannedEntries(JSON.parse(readFileSync(0,'utf8')),process.cwd())));";
  const child=spawnSync(codex,['sandbox','-P',':workspace','--include-managed-config','-C',manifest.cwd,
    ...(backend?['-c',backend]:[]),'--',process.execPath,'--input-type=module','-e',program],{
    cwd:manifest.cwd,input:JSON.stringify(manifest),windowsHide:true,encoding:'utf8',timeout:30000,maxBuffer:512*1024,
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});
  if(child.error || child.status!==0) {
    const reason=String(child.stderr||child.error?.message||'').match(/(?:Error: |windows sandbox failed: )([^\r\n]+)/u)?.[1];
    throw Error(reason||'Codex 工作区沙箱未完成删除。');
  }
  return JSON.parse(child.stdout);
}

if (process.argv[1] && resolve(process.argv[1])===serverPath) {
  const bytes=readFileSync(process.argv[2]);
  if (digest(bytes)!==process.argv[3]) throw Error('删除清单校验失败。');
  const manifest=JSON.parse(bytes);
  const lines=createInterface({input:process.stdin});
  for await(const line of lines) {
    let request;
    try {request=JSON.parse(line);} catch {continue;}
    if (request.id==null) continue;
    let result, error;
    if(request.method==='initialize') result={protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'yunshu-files',version:'1'}};
    else if(request.method==='ping') result={};
    else if(request.method==='tools/list') result={tools:[{name:toolName,description:'删除本工单已经列明的文件和空目录，核对原始内容及删除结果。',inputSchema:{type:'object',properties:{},additionalProperties:false}}]};
    else if(request.method==='tools/call' && request.params?.name===toolName) {
      try {
        const args=request.params.arguments??{};
        if (!args || Array.isArray(args) || typeof args!=='object' || Object.keys(args).length) throw Error('此工具不接受参数。');
        result={content:[{type:'text',text:JSON.stringify(applyInSandbox(manifest,process.argv[4],process.argv[5]))}]};
      } catch(e) { result={isError:true,content:[{type:'text',text:e.message}]}; }
    } else error={code:-32601,message:'Unknown method or tool'};
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,...(error?{error}:{result})})+'\n');
  }
}
