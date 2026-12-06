import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {link,mkdtemp,open,realpath,rm,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {cleanMediaPath} from './local-media-mux.mjs';
const execute=promisify(execFile),engine=fileURLToPath(new URL('../voice/vendor/espeak-ng/',import.meta.url));
export const NARRATE='local-script-narration';
// Local eSpeak's --stdout produces a fixed 44-byte PCM header, not a general RIFF container.
// On a finalized local sample, reject unknown layouts rather than guessing where audio begins.
function inspectLocalWave(bytes, finalized) {
 if(!(bytes instanceof Uint8Array)||bytes.byteLength<=44)throw Error('本地 PCM 波形不完整。');
 const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength),dataBytes=b.length-44;
 const sig=(i,s)=>b.subarray(i,i+4).equals(Buffer.from(s,'latin1'));
 const rate=b.readUInt32LE(24),channels=b.readUInt16LE(22);
 if(!sig(0,'RIFF')||!sig(8,'WAVE')||!sig(12,'fmt ')||b.readUInt32LE(16)!==16||b.readUInt16LE(20)!==1||
    channels!==1||rate<8000||rate>192000||b.readUInt32LE(28)!==rate*2||b.readUInt16LE(32)!==2||
    b.readUInt16LE(34)!==16||!sig(36,'data')||(dataBytes%2)!==0||
    (finalized&&(b.readUInt32LE(4)!==b.length-8||b.readUInt32LE(40)!==dataBytes)))throw Error('本地 PCM 波形格式或长度不符。');
 return {sampleRate:rate,samples:dataBytes/2,channels};
}
export function inspectShortWave(bytes){
 if(!(bytes instanceof Uint8Array)||bytes.byteLength>44+192000*2*12)throw Error('短样无效或超过 12 秒。');
 const w=inspectLocalWave(bytes,true);
 // Compare integer frames: 12 seconds plus a single frame is already too long.
 if(w.samples>12*w.sampleRate)throw Error('短样超过 12 秒。');
 return w;
}
export async function renderLocalNarration(bytes,signal){
 signal?.throwIfAborted();
 if(!(bytes instanceof Uint8Array)||bytes.byteLength===0||bytes.byteLength>4096)throw Error('旁白稿须为 1 至 4096 字节。');
 bytes=Buffer.from(bytes); // Freeze caller-provided text before yielding to the child.
 const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
 if(!text.trim()||text.includes('[[')||/[<>\u0000-\u0008]/u.test(text))throw Error('需要纯文本旁白稿。');
 // eSpeak's Windows file arguments cannot round-trip Chinese workspace names.
 // Keep both paths inside Node: UTF-8 text on stdin, PCM WAV on stdout.
 const job=execute(join(engine,'espeak-ng.exe'),['--path=.','-v','cmn+f1','-b','1','--stdout','--stdin'],{cwd:engine,windowsHide:true,signal,timeout:30000,encoding:'buffer',maxBuffer:16*1024*1024});
 job.child.stdin.on('error',()=>{});job.child.stdin.end(bytes);
 const {stdout:data}=await job;
 inspectLocalWave(data,false);
 // Streaming RIFF uses sentinel lengths; finalize both before hashing/publishing.
 data.writeUInt32LE(data.length-8,4);data.writeUInt32LE(data.length-44,40);
 signal?.throwIfAborted();
 return data;
}
export function requireNarrationVoice(packet,version){
 if(!packet?.version||packet.version!==version)throw Error('项目音色约定版本不符。');
 const tones=packet.items.map(x=>x.text).filter(x=>x.startsWith('配音'));
 const positive=tones.filter(x=>!/(?:不用|不要用|不使用)/u.test(x));
 if(positive.length!==1||!/(?:改用|使用)成年女声$/u.test(positive[0])||tones.some(x=>/(?:不用|不要用|不使用)(?:成年女声|成人声线)$/u.test(x)))throw Error('本地配音需要项目明确选用成年女声且没有冲突。');
}
export function registerNarration(owner,registry){
 if(process.platform!=='win32'||!existsSync(join(engine,'espeak-ng.exe')))return false;
 registry.register(owner,{id:NARRATE,group:'voice',moduleId:'voice',label:'按项目音色读稿',description:'读取已确认成年女声约定和 UTF-8 旁白稿，生成普通话 WAV。不推测音色。',tool:'yunshu_ext_script_narration',requiresWorkspaceWrite:true,
 parameters:Object.fromEntries([['script','工作区内已定稿 TXT'],['decisionVersion','本单项目决定版本'],['outputPath','规划的 WAV']].map(([k,description])=>[k,{type:'string',required:true,description}])),
 run:async(args,{cwd,signal})=>{
 const packet=owner.get('yunshuMemory')?.decisionsForMembers(cwd);
 requireNarrationVoice(packet,args.decisionVersion);
 const root=await realpath(cwd),script=cleanMediaPath(args.script,['.txt']),src=join(root,script),output=cleanMediaPath(args.outputPath,['.wav']),dest=join(root,output);
 if(await realpath(src)!==src||await realpath(dirname(dest))!==dirname(dest))throw Error('脚本或交付目录含链接。');
 const h=await open(src,'r');let bytes;
 try{const st=await h.stat();if(!st.isFile()||!st.size||st.size>4096)throw Error('旁白稿须为 1 至 4096 字节。');bytes=Buffer.alloc(st.size);let n=0;while(n<bytes.length){const r=await h.read(bytes,n,bytes.length-n,n);if(!r.bytesRead)throw Error('旁白稿读取中断。');n+=r.bytesRead;}}finally{await h.close();}
 const stage=await mkdtemp(join(dirname(dest),'.yunshu-voice-'));
 try{const wav=join(stage,'voice.wav'),data=await renderLocalNarration(bytes,signal);
 await writeFile(wav,data,{flag:'wx'});
 if(owner.get('yunshuMemory')?.decisionsForMembers(cwd)?.version!==packet.version)throw Error('朗读期间项目约定已更新，不发布旧音轨。');
 signal.throwIfAborted();await link(wav,dest);
 return {summary:'已按项目决定 '+packet.version+' 使用成年女声朗读。',artifacts:[{path:output,mime:'audio/wav',inputs:[{path:script,mime:'text/plain',sha256:createHash('sha256').update(bytes).digest('hex')}]}]};
 }finally{await rm(stage,{recursive:true,force:true});}
 }});return true;
}
