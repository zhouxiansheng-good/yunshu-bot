import {execFile,spawnSync} from 'node:child_process';
import {AsyncLocalStorage} from 'node:async_hooks';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {dirname,extname,isAbsolute,join} from 'node:path';
import {existsSync,realpathSync,statSync} from 'node:fs';
import {link,lstat,mkdtemp,open,realpath,rm,writeFile} from 'node:fs/promises';
const execute=promisify(execFile);
export const LOCAL_MUX='local-poster-narration';
const muxSources=new AsyncLocalStorage();
// Private host context; the tool's public arguments cannot set expected versions.
export const withMuxSources=(workspace,sources,run)=>muxSources.run({workspace,sources},run);
const need=(v,m)=>{if(!v)throw Error(m)};
const mime={'.webp':'image/webp','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.wav':'audio/wav'};
export function resolveEncoder(configured){
  // Search only explicit absolute PATH entries; never launch an executable from the project.
  const bases=(process.env.PATH??'').split(process.platform==='win32'?';':':').filter(isAbsolute);
  const locate=name=>bases.map(p=>join(p,name)).find(p=>existsSync(p)&&statSync(p).isFile());
  let file=configured??process.env.YUNSHU_FFMPEG;
  if(!file){
    file=locate(process.platform==='win32'?'ffmpeg.exe':'ffmpeg');
    const python=!file&&locate(process.platform==='win32'?'python.exe':'python3');
    if(python){const r=spawnSync(python,['-I','-c','import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'],{cwd:tmpdir(),encoding:'utf8',windowsHide:true,timeout:4000});if(r.status===0)file=r.stdout.trim();}
  }
  return file&&isAbsolute(file)&&existsSync(file)&&statSync(file).isFile()?realpathSync(file):null;
}
export function cleanMediaPath(name,extensions){
  need(typeof name==='string'&&name.length<=220&&name.split('/').every(x=>x&&!x.startsWith('.')&&!/[ .]$|[\\:*?"<>|~\u0000-\u001f]/u.test(x)&&!/^(?:node_modules|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(x))&&extensions.includes(extname(name).toLowerCase()),'素材或交付路径无效。');
  return name;
}
export function registerLocalMux(owner,registry,configured){
 const executable=resolveEncoder(configured);
 if(!executable)return false;
 const ff=(args,signal)=>execute(executable,['-nostdin','-v','error','-xerror',...args],{cwd:tmpdir(),windowsHide:true,timeout:120000,maxBuffer:65536,signal});
 registry.register(owner,{id:LOCAL_MUX,group:'media',moduleId:'video',label:'封面配音合成',description:'使用工作区内现有的一张封面和一条 WAV 配音合成静态画面 MP4。不生成新镜头；音轨最长 120 秒。',tool:'yunshu_ext_poster_narration',requiresWorkspaceWrite:true,
 parameters:Object.fromEntries([['image','已有封面相对路径'],['audio','已有 WAV 相对路径'],['outputPath','规划中的新 MP4 相对路径']].map(([k,description])=>[k,{type:'string',required:true,description}])),
 run:async(args,{cwd,signal})=>{
 const expected=muxSources.getStore();
 const root=await realpath(cwd),output=cleanMediaPath(args.outputPath,['.mp4']);
 if(expected)for(const [field,source] of Object.entries(expected.sources)){
  if(source)need(root===expected.workspace&&args[field]===source.path,
   field==='audio'?'合成没有绑定本票已核验的配音路径。':'合成没有绑定本票已核验的封面路径。');
 }
 const dest=join(root,output),parent=await realpath(dirname(dest));
 need(parent===dirname(dest),'输出目录含链接或别名。');
 need(!(await lstat(dest).catch(e=>{if(e.code!=='ENOENT')throw e;return null;})),'输出已存在，请核对已有成片。');
 const stage=await mkdtemp(join(parent,'.yunshu-mux-'));
 try{
 const inputs=[],paths=[];
 for(const [field,allowed] of [['image',['.jpg','.jpeg','.png','.webp']],['audio',['.wav']]]){
  const name=cleanMediaPath(args[field],allowed),path=join(root,name);
  need(await realpath(path)===path,'输入目录或文件含链接或别名。');
  const h=await open(path,'r');let bytes;
  try{const st=await h.stat();need(st.isFile()&&st.size>0&&st.size<=32*1024*1024,'素材为空或超过 32 MiB。');bytes=Buffer.alloc(st.size);let n=0;while(n<bytes.length){signal.throwIfAborted();const r=await h.read(bytes,n,bytes.length-n,n);need(r.bytesRead,'素材读取中断。');n+=r.bytesRead;}}finally{await h.close();}
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const source=expected?.sources[field];
  if(source)need(sha256===source.sha256,
   field==='audio'?'合成读取的配音字节与本票已核验版本不符。':'合成读取的封面字节与本票已核验版本不符。');
  const ext=extname(name).toLowerCase(),tmp=join(stage,field+ext);await writeFile(tmp,bytes,{flag:'wx'});
  inputs.push({path:name,mime:mime[ext],sha256});paths.push(tmp);
 }
 // Decode the isolated WAV first; count PCM frames rather than trusting its duration header.
 const pcm=join(stage,'measure.pcm');await ff(['-protocol_whitelist','file','-f','wav','-i',paths[1],'-t','121','-ac','1','-ar','8000','-f','s16le',pcm],signal);
 const duration=(await lstat(pcm)).size/16000;need(duration>0&&duration<=120,'音轨时长不在 0 至 120 秒内。');
 const out=join(stage,'clip.mp4'),codec={'.png':'png','.jpg':'mjpeg','.jpeg':'mjpeg','.webp':'webp'}[extname(paths[0])];
 await ff(['-protocol_whitelist','file','-f','image2','-pattern_type','none','-c:v',codec,'-loop','1','-framerate','24','-i',paths[0],'-protocol_whitelist','file','-f','wav','-i',paths[1],'-map','0:v:0','-map','1:a:0','-t',String(duration),'-vf','scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2','-pix_fmt','yuv420p','-c:v','libx264','-threads','2','-c:a','aac','-movflags','+faststart',out],signal);
 await ff(['-i',out,'-map','0:v:0','-map','0:a:0','-f','null','-'],signal);
 signal.throwIfAborted();await link(out,dest); // Atomic publish, never overwrite another run.
 return {summary:'封面配音合成完成，已解码核对画面和音轨。',artifacts:[{path:output,mime:'video/mp4',inputs}]};
 }finally{await rm(stage,{recursive:true,force:true});}
 }});
 return true;
}
