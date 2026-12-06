import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
const within=(root,name)=>{const r=relative(root,name);return r && r!=='..' && !r.startsWith('..'+sep) && !isAbsolute(r);};

async function readArtifacts(result,cwd,signal) {
  if (!result || typeof result.summary!=='string' || result.summary.length>12000 ||
      !Array.isArray(result.artifacts) || result.artifacts.length>32) throw Error('扩展返回的结果格式无效。');
  const artifacts=[];
  for(const item of result.artifacts){
    signal.throwIfAborted();
    if(!item || typeof item.path!=='string' || !item.path || isAbsolute(item.path) ||
      typeof item.mime!=='string'||!/^[-\w.+]+\/[-\w.+]+$/.test(item.mime))throw Error('扩展产物路径或类型无效。');
    const root=await realpath(cwd),target=await realpath(resolve(root,item.path));
    if(!within(root,target))throw Error('扩展产物超出了当前工作区。');
    const handle=await open(target,'r');
    try{
      const before=await handle.stat(); if(!before.isFile())throw Error('扩展产物不是文件。');
      const hash=createHash('sha256'),buf=Buffer.alloc(65536);let size=0;
      for(;;){signal.throwIfAborted();const {bytesRead}=await handle.read(buf,0,buf.length,size);if(!bytesRead)break;hash.update(buf.subarray(0,bytesRead));size+=bytesRead;}
      const after=await handle.stat();
      if(size!==before.size||before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw Error('扩展产物在核对时变更。');
      artifacts.push({path:relative(root,target).split(sep).join('/'),mime:item.mime,bytes:size,sha256:hash.digest('hex')});
    }finally{await handle.close();}
  }
  return {summary:result.summary,artifacts};
}

// A producer can identify the exact inputs consumed for each output. Verify its
// claimed hashes; never infer a dependency from filenames or from a later directory scan.
export async function receipt(result,cwd,signal){
  const current=await readArtifacts(result,cwd,signal);
  const seen=new Map();
  for(const [i,out] of current.artifacts.entries()){
    const inputs=result.artifacts[i].inputs;
    if(inputs===undefined)continue;
    if(!Array.isArray(inputs)||!inputs.length||inputs.length>16)throw Error('渠道输入版本清单无效。');
    const used=new Set();out.inputs=[];
    for(const ref of inputs){
      if(!ref || !/^[a-f0-9]{64}$/.test(ref.sha256) || typeof ref.path!=='string' || typeof ref.mime!=='string')
        throw Error('渠道输入缺少版本。');
      const key=JSON.stringify([ref.path,ref.mime]);
      if(!seen.has(key)){
        const verified=await readArtifacts({summary:'',artifacts:[ref]},cwd,signal);
        seen.set(key,verified.artifacts[0]);
      }
      const actual=seen.get(key);
      if(actual.sha256!==ref.sha256 || (Object.hasOwn(ref,'bytes')&&actual.bytes!==ref.bytes) ||
        actual.path!==ref.path || actual.path===out.path || used.has(actual.path))
        throw Error('上游素材版本不符，请核对原单。');
      used.add(actual.path);out.inputs.push(actual);
    }
  }
  return current;
}

// The original producer and downstream consumers use the same scoped file reader.
export async function verifyChannelReceipt(saved,cwd,signal){
  const current=await receipt(saved,cwd,signal);
  if(current.artifacts.some((item,i)=>item.path!==saved.artifacts[i].path ||
    item.bytes!==saved.artifacts[i].bytes || item.sha256!==saved.artifacts[i].sha256))
    throw Error('渠道产物版本不符，请核对原单；未重新生成。');
  return saved;
}
