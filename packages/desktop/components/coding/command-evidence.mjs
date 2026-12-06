import {createHash} from 'node:crypto';
import {isAbsolute,resolve} from 'node:path';

// No shell evaluation. Only attest one literal process invocation. Keep the
// digest, never its argument values, in the public-facing execution receipt.
export function fingerprint(argv,cwd) {
  if(!isAbsolute(cwd??''))return null;
  const dir=resolve(cwd);
  const args=[...argv];
  if(process.platform==='win32')args[0]=args[0].toLowerCase().replace(/\.exe$/u,'');
  return createHash('sha256').update(JSON.stringify([process.platform==='win32'?dir.toLowerCase():dir,args])).digest('hex');
}
function literalWords(s) {
  if(/[\x00-\x1f;&|<>`$%!*?(){}#@]/u.test(s))return null;
  const words=[];
  const token=/\s*(?:'([^']*)'|"([^"]*)"|([^\s'"]+))(?=\s|$)/gyu;
  let pos=0;
  while(pos<s.length){
    const match=token.exec(s);
    if(!match || words.length>32)return null;
    words.push(match[1]??match[2]??match[3]);pos=token.lastIndex;
  }
  return words.length?words:null;
}
export function observedCommandKey(raw,reportedCwd) {
  if(typeof raw!=='string'||raw.length>8192||/[\r\n\0]/u.test(raw))return null;
  let cmd=raw.trim(),cwd=typeof reportedCwd==='string'?reportedCwd:'';
  const wrapper=cmd.match(/^(?:"[^"]*(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?"|(?:pwsh|powershell)(?:\.exe)?)\s+(?:(?:-NoProfile|-NonInteractive|-NoLogo)\s+)*-Command\s+(.+)$/iu);
  if(wrapper){
    cmd=wrapper[1].trim();
    if(cmd.startsWith('"')&&cmd.endsWith('"'))cmd=cmd.slice(1,-1).trim();
  }
  // Require a success guard (or PowerShell's terminating Set-Location).
  // A bare semicolon can execute a command in the wrong directory.
  const directoryStep=/^(Set-Location|cd)\s+(?:(-LiteralPath)\s+)?('([^']+)'|"([^"]+)"|([^\s;&|]+))(\s+-ErrorAction\s+Stop)?\s*(&&|;)\s*(.+)$/iu;
  for(let n=0;n<2;n++){
    const set=cmd.match(directoryStep);
    if(!set)break;
    const dest=set[4]??set[5]??set[6];
    if(/[\x00-\x1f;&|<>`$%!*?(){}#]/u.test(dest))return null;
    cmd=set[9].trim();
    if(set[8]===';'&&(!set[7]||set[1].toLowerCase()!=='set-location')){
      // Codex can prepend its own Set-Location ... ; to the submitted command.
      // Only a subsequent guarded absolute location can establish a known cwd.
      if(!directoryStep.test(cmd))return null;
      cwd='';
    }else{
      if(!isAbsolute(dest)&&!isAbsolute(cwd))return null;
      cwd=isAbsolute(dest)?dest:resolve(cwd,dest);
    }
  }
  const argv=literalWords(cmd.replace(/^&\s+/u,''));
  return argv?fingerprint(argv,cwd):null;
}
export function plannedCheckResults(checks,commands,cwd) {
  return (checks??[]).map(check=>{
    const key=fingerprint(check.argv,resolve(cwd,check.cwd??'.'));
    const match=commands?.findLast(row=>key && row.key===key);
    const exitCode=Number.isSafeInteger(match?.exitCode)?match.exitCode:null;
    return {label:check.label,exitCode,status:!match?'unobserved':exitCode===null?'exit_unknown':
      exitCode===(check.expectedExitCode??0)?'passed':'failed', ...(match?.output ? {output:match.output} : {})};
  });
}

// Expose no free-form command strings or output to the reviewer.
export function commandReceipts(rows, acceptance = '', checks = [], cwd) {
  if (!Array.isArray(rows)) return [];
  let selected=rows;
  if(rows.length>128){
    // A long build can emit hundreds of incidental commands after the checks.
    // Keep the latest actual observation for each named check within the bound.
    const keep = new Set();
    for(const check of checks) {
      const key=fingerprint(check.argv,resolve(cwd,check.cwd??'.'));
      const index=rows.findLastIndex(row=>row?.key===key);
      if(index>=0)keep.add(index);
    }
    for(let i=rows.length-1;i>=0&&keep.size<128;i--)keep.add(i);
    selected=[...keep].sort((a,b)=>a-b).map(i=>rows[i]);
  }
  const named=new Map((checks??[]).map(check=>[fingerprint(check.argv,resolve(cwd,check.cwd??'.')),check]));
  return selected.map(row => {
    const line = String(row?.command ?? '').trim();
    const call = line.match(/^(?:&\s+)?(?:["']?(?:[^"'\s]+[\\/])?)(python(?:3(?:\.\d+)?)?|py|pytest|node|npm|pnpm|git|cargo|dotnet|go|bash|sh|pwsh|powershell)(?:\.exe)?["']?(?=\s|$)/iu);
    const labels = call ? [call[1].toLowerCase()] : ['命令'];
    if (call && !/[;&|\r\n]/u.test(line)) {
      const args = line.slice(call[0].length).trim().split(/\s+/u);
      for (const arg of args.slice(0, 4)) {
        if (/^(?:doctor|check|gate|audit|test|build|lint|benchmark|pytest|unittest|verify|validate)$/u.test(arg) && acceptance.includes(arg)) labels.push(arg);
      }
    }
    const check=named.get(row?.key);
    return {command:check?check.argv.map(arg=>/\s/u.test(arg)?JSON.stringify(arg):arg).join(' '):labels.join(' '),
      ...(check&&row.output?{output:row.output}:{}),exitCode:Number.isSafeInteger(row?.exitCode) ? row.exitCode : null,
      ...(/^[a-f0-9]{64}$/u.test(row?.key??'')?{key:row.key}:{})};
  });
}
