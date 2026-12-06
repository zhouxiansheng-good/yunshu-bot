import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { isSkillName } from '@deepseek-ai/dsh-skill';
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const sha=/^[a-f0-9]{64}$/u;
const need=(ok,message)=>{if(!ok)throw Error(message);};
const within=(base,path)=>{const r=relative(base,path);return r!==''&&!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep);};

async function info(path) {
  try{return await lstat(path);}catch(error){if(error.code==='ENOENT')return null;throw error;}
}
async function safePath(path,create=false) {
  need(isAbsolute(path),'技能路径必须是绝对路径。');
  const full=resolve(path),root=parse(full).root;
  let current=root;
  for(const part of relative(root,full).split(sep).filter(Boolean)) {
    current=join(current,part);
    let stat=await info(current);
    if(!stat&&create) {
      try{await mkdir(current);}catch(error){if(error.code!=='EEXIST')throw error;}
      stat=await info(current);
    }
    need(!stat||!stat.isSymbolicLink(),'技能路径包含链接，未进行安装。');
    if(current!==full)need(!stat||stat.isDirectory(),'技能路径的父级不是目录。');
    if(create)need(stat?.isDirectory(),'技能存储位置不是目录。');
  }
  return full;
}
async function bytesAt(path,optional=false) {
  await safePath(path);
  const stat=await info(path);
  if(!stat&&optional)return null;
  need(stat?.isFile()&&stat.nlink===1,'技能内容必须是没有链接的普通文件。');
  need(stat.size<=1024*1024,'单文件技能超过 1 MiB，需使用完整包安装。');
  const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    const before=await file.stat(),bytes=await file.readFile(),after=await file.stat();
    need(before.dev===stat.dev&&before.ino===stat.ino&&before.size===bytes.length&&before.size===after.size&&
      before.mtimeMs===after.mtimeMs,'技能文件在读取时已变化。');
    return bytes;
  }finally{await file.close();}
}
async function replace(path,bytes) {
  await safePath(dirname(path),true);await safePath(path);
  const temp=join(dirname(path),'.yunshu-skill-'+randomUUID()+'.tmp');
  const file=await open(temp,'wx',0o600);
  try {await file.writeFile(bytes);await file.sync();}finally{await file.close();}
  try {await safePath(path);await rename(temp,path);}finally{try{await unlink(temp);}catch(error){if(error.code!=='ENOENT')throw error;}}
}
async function projectRoot(cwd) {
  const start=await safePath(cwd);
  need((await info(start))?.isDirectory(),'当前工作区不存在。');
  let candidate=start;
  for(;;) {
    if(await info(join(candidate,'.git')))return candidate;
    const parent=dirname(candidate);if(parent===candidate)return start;candidate=parent;
  }
}
function validName(name) {
  need(typeof name==='string'&&name.length<=64&&isSkillName(name)&&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/iu.test(name),'技能名称必须是有效的短横线名称。');
}
function reviewExcerpt(bytes,section) {
  need(typeof section==='string'&&section.length<=80&&section===section.trim()&&
    section.length>0&&!/[\x00-\x1f\x7f]/u.test(section),'请填写准确的二级审核标题。');
  let body;
  try{body=new TextDecoder('utf-8',{fatal:true}).decode(bytes).replace(/\r\n/g,'\n');}
  catch{throw Error('技能文件必须是 UTF-8 文本。');}
  const lines=body.split('\n'),matches=[];
  if(lines[0]==='---'){
    const end=lines.findIndex((line,index)=>index>0&&(line==='---'||line==='...'));
    need(end>0,'技能文件的头部资料未闭合。');
    lines.splice(0,end+1);
  }
  let fence=null,current=null;
  for(const [i,line] of lines.entries()){
    const marker=/^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if(fence){
      if(marker?.[1][0]===fence[0]&&marker[1].length>=fence.length&&!marker[2].trim())fence=null;
      continue;
    }
    if(marker&&(marker[1][0]==='~'||!marker[2].includes('`'))){fence=marker[1];continue;}
    const heading=/^ {0,3}(#{1,2})(?:[ \t]+(.*)|$)/u.exec(line);
    if(!heading)continue;
    if(current){current.end=i;current=null;}
    const title=heading[2]?.replace(/[ \t]+#+[ \t]*$/u,'').trim();
    if(heading[1]==='##'&&title===section){current={start:i+1,end:lines.length};matches.push(current);}
  }
  need(matches.length===1,'二级审核标题缺失或不唯一。');
  const [{start,end}]=matches,text=lines.slice(start,end).join('\n').trim();
  need(text&&Buffer.byteLength(text,'utf8')<=4096&&!text.includes('\0'),'审核选段为空、含无效字符或超过 4 KiB。');
  return {section,text,excerptSha256:hash(text)};
}
async function validateSource(input) {
  const {source,name,cwd}=input;
  need(source&&isAbsolute(source.path??'')&&sha.test(source.sha256??'')&&
    typeof source.runId==='string'&&source.runId.length>0&&typeof source.reviewId==='string'&&source.reviewId.length>0,
    '安装需要已审核工单的文件、摘要和审核编号。');
  const root=await safePath(cwd),path=await safePath(source.path);
  need(within(root,path)&&path.endsWith(sep+'SKILL.md'),'来源必须是当前工作区内的 SKILL.md。');
  const entries=await readdir(dirname(path));
  need(entries.length===1&&entries[0]==='SKILL.md','技能目录含有附件；当前安装器只接受单个 SKILL.md，请提供完整包安装通道。');
  const bytes=await bytesAt(path);
  need(hash(bytes)===source.sha256,'已审核的技能来源已变化，请重新审核。');
  let text;
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw Error('技能文件必须是 UTF-8 文本。');}
  need(!/\]\(\s*<?(?![a-z][a-z0-9+.-]*:|#|\/)[^\s)>]+/iu.test(text)&&
    !/(?:^|[\s`"'=])(?:\.[\\/])?(?:scripts|references|assets|templates|examples|resources|data)[\\/][^\s`"'<>]+/iu.test(text),
    '技能正文引用了本地附件；当前安装器只接受自包含的 SKILL.md，未忽略附件。');
  const provider=new FileSystemSkillProvider({get:()=>undefined,logger:{warn(){}}},
    {signal:new AbortController().signal,invalidate(){}},{includeDefaultRoots:false,watch:false});
  try {
    const definition=await provider.get({locator:{path,directory:dirname(path)},source:'custom'},{});
    need(definition&&definition.name===name,'技能 frontmatter 无效，或 name 与安装名称不一致。');
  }finally{await provider.dispose();}
  need(hash(await bytesAt(path))===source.sha256,'技能来源在格式核对时已变化。');
  return {path,bytes,relativePath:relative(root,path).split(sep).join('/')};
}

/** Resolve only the live root chat's registered project copy, never a caller's file path. */
export async function readProjectReviewSop(ctx,agent,project,selection,signal) {
  const session=agent?.session, header=session?.header, sid=session?.id, id=agent?.id, cwd=header?.cwd;
  const assertCurrent=()=>{
    signal?.throwIfAborted();
    const live=agent?.session?.header;
    need(typeof id==='string'&&id&&typeof sid==='string'&&sid&&typeof cwd==='string'&&
      ctx.get('agents')?.get?.(id)===agent&&agent.id===id&&agent.session===session&&session.id===sid&&
      live?.cwd===cwd&&live.isSeeded!==true&&live.parentSession==null&&(live.delegationDepth??0)===0&&
      (['main','primary','user'].includes(live.origin)||(live.origin===undefined&&live.version===4&&live.isSeeded===false)),
      '外置审核选段只属于当前原主聊天。');
  };
  assertCurrent();
  const plain=selection&&Object.getPrototypeOf(selection)===Object.prototype;
  const keys=plain?Object.keys(selection).sort().join(','):'';
  need(keys==='name,section'||keys==='excerptSha256,name,section,sourceSha256','请选择一个项目审核选段及其完整版本。');
  const {name,section,sourceSha256,excerptSha256}=selection;
  validName(name);
  need(typeof section==='string','请填写准确的二级审核标题。');
  const expected=keys==='excerptSha256,name,section,sourceSha256';
  need(!expected||(typeof sourceSha256==='string'&&sha.test(sourceSha256)&&typeof excerptSha256==='string'&&sha.test(excerptSha256)),
    '审核选段缺少原文件或选段摘要。');
  need(typeof project==='string'&&isAbsolute(project)&&isAbsolute(cwd),'审核选段需要当前主聊天的项目根。');
  // Pin the physical project on both sides of the catalogue/file read. No name-only fallback.
  const projectIdentity=async()=> {
    const current=await safePath(cwd), requested=await safePath(project);
    const root=await realpath(current);
    need(root===await realpath(requested),'不能从其他项目读取审核选段。');
    const stat=await lstat(root,{bigint:true});
    need(stat.isDirectory(),'审核选段需要当前主聊天的项目根。');
    return {root,dev:stat.dev,ino:stat.ino};
  };
  const before=await projectIdentity();
  assertCurrent();
  const catalog=ctx.get('skills');
  need(typeof catalog?.get==='function','当前宿主技能目录尚未加载。');
  const {reviewExcerpt:{sourceRef,...excerpt}}=await createSkillInstaller({catalog}).inspect({
    name,scope:'project',cwd,agent,signal,reviewSection:section,
  });
  const after=await projectIdentity();
  assertCurrent();
  if(after.root!==before.root||after.dev!==before.dev||after.ino!==before.ino||
      expected&&(excerpt.sourceSha256!==sourceSha256||excerpt.excerptSha256!==excerptSha256))
    throw Object.assign(Error('项目审核选段已变化；请按原工单核对选段版本。'),
      {code:'REVIEW_SOP_STALE',retryable:false});
  return excerpt;
}

/** Only fixed host/project skill destinations are writable; options are host-owned dependencies. */
export function createSkillInstaller({catalog,userSkillsRoot=dshHomePath('skills'),storageRoot=dshHomePath('yunshu','skill-installer')}={}) {
  const userRoot=resolve(userSkillsRoot),store=resolve(storageRoot);
  async function target({name,scope,cwd}) {
    validName(name);need(scope==='user'||scope==='project','请选择 user 或 project 技能范围。');
    need(isAbsolute(cwd??''),'技能安装需要当前工作区。');
    const root=scope==='user'?userRoot:join(await projectRoot(cwd),'.dsh','skills');
    return join(root,name,'SKILL.md');
  }
  const backupPath=(destination,digest)=>join(store,'backups',hash(destination),digest+'.SKILL.md');
  async function locked(destination,fn) {
    const dir=join(store,'locks');await safePath(dir,true);
    const path=join(dir,hash(destination)+'.lock'),token=randomUUID();let file;
    try{file=await open(path,'wx',0o600);}catch(error){if(error.code==='EEXIST')throw Error('此技能正在安装或上次安装需核对，请勿重复派发。');throw error;}
    try {await file.writeFile(token);await file.sync();return await fn();}
    finally {await file.close();if(await readFile(path,'utf8')===token)await unlink(path);}
  }
  function checkedBackup(destination,backup) {
    if(backup==null)return null;
    need(sha.test(backup.sha256??'')&&backup.path===backupPath(destination,backup.sha256),'回退备份与固定安装位置不匹配。');
    return {path:backup.path,sha256:backup.sha256};
  }
  async function observe(name,destination,cwd,signal) {
    if(!catalog?.get)return {discovered:false,discoveryReason:'宿主技能目录未连接，发现状态待核对。'};
    try {
      await catalog.invalidate?.(destination);
      const found=await catalog.get(name,{cwd,signal});
      let discovered=false;
      if(found?.name===name&&typeof found.path==='string') {
        const [actual,wanted]=await Promise.all([realpath(found.path),realpath(destination)]);
        discovered=process.platform==='win32'?actual.toLowerCase()===wanted.toLowerCase():actual===wanted;
      }
      return {discovered,...(discovered?{}:{discoveryReason:'宿主当前未发现此安装路径，或同名技能优先使用了其他来源。'})};
    }catch{return {discovered:false,discoveryReason:'宿主技能目录暂时无法核实，发现状态待核对。'};}
  }
  async function prime(name,cwd,signal) {try{await catalog?.get?.(name,{cwd,signal});}catch{}}
  async function observed(receipt,cwd,signal) {
    const discovery=await observe(receipt.name,receipt.target,cwd,signal),actual=await bytesAt(receipt.target,true);
    need((actual===null?null:hash(actual))===receipt.targetSha256,'技能内容在宿主发现核对期间已变化。');
    return {...receipt,...discovery};
  }
  return {
    target,
    async inspect({name,scope,cwd,agent,signal,reviewSection}) {
      validName(name);const session=agent?.session,sid=session?.id;
      const current=()=>{signal?.throwIfAborted();need(!agent||(agent.session===session&&session?.id===sid&&session?.header?.cwd===cwd),'核对期间会话或工作区已变化。');};
      current();
      const visible=await catalog.get(name,{cwd,scope:agent,signal});current();
      need(!visible||visible.name===name,'目录返回的技能名称不符，未读取文件。');
      const visiblePath=typeof visible?.path==='string'&&isAbsolute(visible.path)?visible.path:null;
      const visibleSource=typeof visible?.source==='string'?visible.source:null;
      const path=scope==null?visiblePath:await target({name,scope,cwd});
      const unavailable='只能查看当前项目已登记的审核选段，不使用同名用户技能或上级项目副本。';
      if(reviewSection!==undefined)
        need(scope==='project'&&path===join(resolve(cwd),'.dsh','skills',name,'SKILL.md'),unavailable);
      // Read only the selected disk copy. The catalog's effective descriptor may point at a
      // different scope or a built-in without a file. Neither is this copy's provenance.
      let samePath=!!path&&!!visiblePath&&resolve(path)===resolve(visiblePath);
      if(path&&!samePath&&visiblePath&&process.platform==='win32'&&resolve(path).toLowerCase()===resolve(visiblePath).toLowerCase()){
        // Preserve Windows case aliases but do not combine two distinct files in a case-sensitive directory.
        try{
          await safePath(visiblePath);
          const selected=await lstat(path,{bigint:true}),seen=await lstat(visiblePath,{bigint:true});
          samePath=seen.isFile()&&seen.nlink===1n&&selected.ino!==0n&&selected.dev===seen.dev&&selected.ino===seen.ino;
        }catch{/* An unverified alias is not evidence of discovery. */}
      }
      if(reviewSection!==undefined)need(samePath,unavailable);
      const bytes=path?await bytesAt(path,true):null;
      current();
      const found=bytes!==null,discovered=found&&samePath;
      const sha256=found?hash(bytes):null;
      const result={name,scope:scope??null,found,path,sha256,sha256Source:found?'disk':null,
        source:discovered?visibleSource:null,catalogVisible:!!visible,visibleSource,visiblePath,discovered};
      if(reviewSection===undefined)return result;
      const sourceRef='.dsh/skills/'+name+'/SKILL.md';
      need(discovered,unavailable);
      return {...result,reviewExcerpt:{name,sourceRef,sourceSha256:sha256,...reviewExcerpt(bytes,reviewSection)}};
    },
    async install(input) {
      const destination=await target(input),{source,name,scope,cwd,signal}=input;
      signal?.throwIfAborted();
      const reviewed=await validateSource(input);
      await prime(name,cwd,signal);
      return locked(destination,async()=>{
        signal?.throwIfAborted();await safePath(destination);
        const before=await bytesAt(destination,true),beforeHash=before===null?null:hash(before);
        const receipt={status:'installed',installed:true,name,scope,target:destination,runId:source.runId,reviewId:source.reviewId,
          relativePath:reviewed.relativePath,sourceSha256:source.sha256,targetSha256:source.sha256,backup:null};
        if(beforeHash===source.sha256) {
          const previous=input.previousReceipt;
          if(previous) {
            need(previous.name===name&&previous.scope===scope&&previous.target===destination&&previous.targetSha256===beforeHash&&
              previous.runId===source.runId&&previous.reviewId===source.reviewId,'上次安装回执与本次来源不匹配。');
            receipt.backup=checkedBackup(destination,previous.backup);
          }
          return observed({...receipt,unchanged:true},cwd,signal);
        }
        need(beforeHash===null?!input.expectedInstalledSha256:input.expectedInstalledSha256===beforeHash,
          '已安装技能与预期版本不一致，请核对现有内容后再更新。');
        const entries=await info(dirname(destination))?await readdir(dirname(destination)):[];
        need(entries.every(entry=>entry==='SKILL.md'),'目标技能含有附件，单文件安装器不能覆盖该技能。');
        if(before!==null) {
          const path=backupPath(destination,beforeHash),prior=await bytesAt(path,true);
          if(prior===null)await replace(path,before);else need(hash(prior)===beforeHash,'原技能备份已变化，未进行更新。');
          receipt.backup={path,sha256:beforeHash};
        }
        const recheck=async()=>{
          signal?.throwIfAborted();need(hash(await bytesAt(reviewed.path))===source.sha256,'技能来源在安装前已变化。');
          const fresh=await bytesAt(destination,true);
          need(fresh===null?before===null:before!==null&&fresh.equals(before),'目标技能在安装前已变化。');
        };
        await recheck();
        // The host journals this intent on the original ticket before the filesystem commit.
        await input.beforeCommit?.({...receipt,backup:receipt.backup?{...receipt.backup}:null});
        await recheck();
        await replace(destination,reviewed.bytes);
        try {
          need(hash(await bytesAt(reviewed.path))===source.sha256,'技能来源在安装期间已变化。');
          need(hash(await bytesAt(destination))===source.sha256,'目标技能在安装期间已变化。');
        }catch(error) {
          const current=await bytesAt(destination,true);
          if(current&&hash(current)===source.sha256) {
            if(before===null)await unlink(destination);else await replace(destination,before);
          }
          throw error;
        }
        return observed({...receipt,unchanged:false},cwd,signal);
      });
    },
    async restore({receipt,cwd,signal}) {
      need(['installed','rolled_back'].includes(receipt?.status)&&
        (sha.test(receipt.targetSha256??'')||receipt.status==='rolled_back'&&receipt.targetSha256===null),
        '需要原工单的成功安装或回退回执。');
      const destination=await target({...receipt,cwd});
      need(receipt.target===destination,'回退回执不属于当前技能安装位置。');
      const backup=checkedBackup(destination,receipt.backup);
      need(receipt.status!=='rolled_back'||receipt.targetSha256===(backup?.sha256??null),'回退回执与原备份摘要不匹配。');
      await prime(receipt.name,cwd,signal);
      return locked(destination,async()=>{
        signal?.throwIfAborted();
        const current=await bytesAt(destination,true),currentHash=current===null?null:hash(current);
        const old=backup?await bytesAt(backup.path):null;
        need(!backup||hash(old)===backup.sha256,'回退备份已变化，未覆盖现有技能。');
        need(receipt.status!=='rolled_back'||currentHash===receipt.targetSha256,'回退后技能已被其他操作修改，未覆盖这些改动。');
        if(currentHash!==(backup?.sha256??null)) {
          need(currentHash===receipt.targetSha256,'安装后技能已被其他操作修改，未覆盖这些改动。');
          if(old===null)await unlink(destination);else await replace(destination,old);
        }
        return observed({...receipt,status:'rolled_back',installed:old!==null,targetSha256:backup?.sha256??null,
          unchanged:currentHash===(backup?.sha256??null)},cwd,signal);
      });
    }
  };
}
