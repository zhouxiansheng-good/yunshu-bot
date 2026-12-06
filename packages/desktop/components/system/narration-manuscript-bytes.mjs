// Read-only observation in an exclusively owned project. No directory enumeration, temp file, TTS or ledger access.
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {closeSync,fstatSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs';
import {isAbsolute,join,parse,resolve} from 'node:path';
import {cleanMediaPath} from './local-media-mux.mjs';

const need=(ok,code)=>{if(!ok)throw Error(code);};
const fail='MANUSCRIPT_NOT_STABLE';
// Node's Windows Stats does not expose FILE_ATTRIBUTE_REPARSE_POINT for every tag (including cloud placeholders).
// Read that bit for each exact component, outermost first. Paths are stdin data, never PowerShell source.
const attrCheck="$ErrorActionPreference='Stop';try{while($null -ne ($s=[Console]::In.ReadLine())){"+
  "$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s));"+
  "if(([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) -ne 0){exit 3}};"+
  "[Console]::Out.Write('ok')}catch{exit 4}";
async function nonReparse(paths,signal){
  // This Windows-only host bridge deliberately offers no weaker fallback on nonstandard installations.
  const win='C:\\Windows',exe=join(win,'System32','WindowsPowerShell','v1.0','powershell.exe');
  need(process.platform==='win32'&&process.env.SystemRoot?.toLowerCase()===win.toLowerCase()&&
    realpathSync.native(exe).toLowerCase()===exe.toLowerCase(),'MANUSCRIPT_ATTR_GUARD_UNAVAILABLE');
  await new Promise((done,reject)=>{
    const p=execFile(exe,['-NoLogo','-NoProfile','-NonInteractive','-Command',attrCheck],{
      cwd:win,windowsHide:true,timeout:8000,maxBuffer:512,signal,
      env:{SystemRoot:win,WINDIR:win,PATH:join(win,'System32'),PSModuleAnalysisCachePath:'NUL'}
    },(err,out)=>err||out!=='ok'?reject(Error('MANUSCRIPT_REPARSE_OR_UNREADABLE')):done());
    p.stdin.on('error',()=>{});p.stdin.end(paths.map(p=>Buffer.from(p).toString('base64')).join('\n')+'\n');
  });
}
const stamp=p=>lstatSync(p,{bigint:true});
const dir=(a,b)=>a.isDirectory()&&b.isDirectory()&&!a.isSymbolicLink()&&!b.isSymbolicLink()&&a.ino!==0n&&a.ino===b.ino&&a.dev===b.dev;
const good=s=>s.isFile()&&!s.isSymbolicLink()&&s.ino!==0n&&s.nlink===1n&&s.size>0n&&s.size<=4096n;
const same=(a,b)=>good(a)&&good(b)&&['dev','ino','size','ctimeNs','mtimeNs'].every(k=>a[k]===b[k]);
async function readGuardedManuscript(root,relative,current,signal,checkDigest) {
  current();
  need(typeof root==='string'&&isAbsolute(root)&&!root.startsWith('\\\\')&&resolve(root)===root&&
    /^[a-z]:\\/iu.test(root)&&root!==parse(root).root,fail);
  need(typeof relative==='string'&&/\.txt$/iu.test(relative)&&!/^auditions(?:\/|$)/iu.test(relative)&&
    relative.split('/').every(s=>!/^(?:credentials?|secrets?)(?:\.|$)/iu.test(s)),fail);
  cleanMediaPath(relative,['.txt']);
  const all=[parse(root).root];
  for(const s of [...root.slice(all[0].length).split('\\'),...relative.split('/')])all.push(join(all.at(-1),s));
  const leaf=all.at(-1),parents=all.slice(0,-1);
  await nonReparse(all,signal);current();
  const identities=parents.map(p=>{const s=stamp(p);need(dir(s,s)&&realpathSync.native(p)===p,fail);return s;});
  const first=stamp(leaf);need(good(first)&&realpathSync.native(leaf)===leaf,fail);
  const fd=openSync(leaf,'r');
  try{
    const validate=()=>{
      current();need(same(first,fstatSync(fd,{bigint:true}))&&same(first,stamp(leaf))&&realpathSync.native(leaf)===leaf,fail);
      parents.forEach((p,i)=>need(dir(identities[i],stamp(p))&&realpathSync.native(p)===p,fail));
    };
    validate();
    const bytes=Buffer.alloc(Number(first.size));let n=0;
    while(n<bytes.length){const count=readSync(fd,bytes,n,bytes.length-n,n);need(count>0,fail);n+=count;}
    validate();
    const digest=createHash('sha256').update(bytes).digest('hex');
    checkDigest?.(digest);
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    need(!text.includes('\0'),'MANUSCRIPT_NOT_TEXT');
    // Only this second digest is comparable with the native read's numbered text rows.
    const normalizedReadSHA256=createHash('sha256').update(text.replace(/\r\n/gu,'\n').replace(/\n$/u,'')).digest('hex');
    await nonReparse(all,signal);validate();
    return {scriptSHA256:digest,normalizedReadSHA256,bytes:bytes.length};
  }finally{closeSync(fd);}
}

// A candidate witness exposes size, never the manuscript body.
export function inspectManuscriptBytes(root,relative,current,signal) {
  return readGuardedManuscript(root,relative,current,signal);
}

export async function observeManuscriptBytes(root,relative,expected,current,signal) {
  const {scriptSHA256}=await readGuardedManuscript(root,relative,current,signal,digest=>{
    need(digest===expected,'MANUSCRIPT_DIGEST_MISMATCH');
  });
  return {scriptSHA256};
}
