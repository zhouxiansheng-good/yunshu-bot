import { channelApiFetch } from './channel-api-fetch.mjs';
import { transportSignal, notifySignal } from './channel-failure-signal.mjs';
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns';
import { constants } from 'node:fs';
import { get } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { dirname, extname, join, relative } from 'node:path';
import { copyFile, lstat, mkdir, open, realpath, unlink, link } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { WindowsKeyProtection } from '../windows-key-protection.mjs';

const faultCodes=new WeakMap();
const requireValue=(value,message)=>{if(!value)throw Error(message);};
const MAX_BYTES=32*1024*1024;
const checkSecret=text=>/(?:sk-[\w-]{12,}|Bearer\s+\S+|(?:api[_-]?key|access[_-]?token)\s*[=:])/iu.test(text);
const validModel=value=>typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9.+/:@_-]{0,159}$/u.test(value) && !checkSecret(value);

export function imageEndpoint(input) {
  let url;
  try {url=new URL(input);}catch{throw Error('请填写完整的生图 API 地址。');}
  requireValue(typeof input==='string' && input.length<=600 && url.protocol==='https:' &&
    !url.username && !url.password && !url.search && !url.hash && !checkSecret(input) &&
    /^[\w./~-]*$/u.test(url.pathname),'请填写 HTTPS API 地址，把密钥单独填在桌面密码框。');
  let path=url.pathname.replace(/\/+$/u,'').replace(/\/(?:models|images\/generations)$/u,'');
  requireValue(!/\/(?:custom|workbench)(?:\/|$)|image-workbench/iu.test(path),'请填写 API 根地址，例如 /v1，不能使用生图工作台网页地址。');
  return url.origin+(path||'/v1');
}

export const imageSettings=profile=>({endpoint:profile.endpoint,model:profile.model,hasKey:Boolean(profile.secret)});

// Called inside the directory's revision lock. Only the host-side preparation layer supplies sealed.
export function editImageProfile(config,input) {
  const old=config.channels.find(row=>row.id===input.id);
  requireValue(!input.id||old?.moduleId==='image','请选择图像生成模块中的渠道。');
  const profile=old && config.imageProfiles?.[old.binding];
  requireValue(!old?.binding || profile,'这个渠道已经绑定其他适配器。');
  const name=input.name, endpoint=imageEndpoint(input.endpoint);
  requireValue(typeof name==='string' && name.trim() && name.trim().length<=48 &&
    !/[\u0000-\u001f]/u.test(name) && !checkSecret(name) && !/https?:\/\//iu.test(name),'请填 1–48 个字的渠道名称。');
  requireValue(!config.channels.some(row=>row.id!==input.id&&row.moduleId==='image'&&row.name===name.trim()),'已有同名生图渠道。');
  const model=input.model??(profile?.endpoint===endpoint?profile.model:'');
  requireValue(model==='' || validModel(model),'请填写有效的模型标识，尚未选定可以留空。');
  const uid=randomUUID(),binding=profile?old.binding:'image-'+uid;
  const row=old??{id:'channel-'+uid,moduleId:'image',purpose:'通过图像 API 生成图片'};
  Object.assign(row,{binding,name:name.trim()});
  if(!old)config.channels.push(row);
  const secret=input.sealed || (profile?.endpoint===endpoint?profile.secret:null);
  const unchanged=profile && profile.endpoint===endpoint && profile.model===model && profile.secret===secret;
  (config.imageProfiles??={})[binding]={endpoint,model,secret:secret||null,stamp:unchanged?profile.stamp:randomUUID()};
  return row.id;
}

async function limited(response,max) {
  if(!response.body)throw Error('中转返回了空响应。');
  const reader=response.body.getReader(),bytes=[];
  let total=0;
  try {
    if(Number(response.headers.get('content-length'))>max)throw Error('中转返回的数据超过大小上限。');
    for(;;){
      const {value,done}=await reader.read(); if(done)break;
      total+=value.byteLength;
      requireValue(total<=max,'中转返回的数据超过大小上限。');
      bytes.push(value);
    }
    return Buffer.concat(bytes,total);
  } catch(error) {await reader.cancel().catch(()=>{});throw error;}
}

async function jsonResponse(response,max) {
  if(!response.ok) {
    await response.body?.cancel().catch(()=>{});
    const statuses={401:'密钥未通过认证',403:'该密钥没有访问权限',404:'找不到模型或接口',429:'配额或请求频率已达上限'};
    const error=Error(statuses[response.status]??'中转暂时未能完成请求。');
    faultCodes.set(error,transportSignal({status:response.status}));throw error;
  }
  const body=await limited(response,max);
  try{return JSON.parse(body.toString('utf8'));}catch{throw Error('中转未返回有效 JSON。');}
}

// An image URL is supplied by the remote model. Pin a public DNS answer before downloading.
const private4=new BlockList();
for(const [ip,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],
  ['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],
  ['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]])private4.addSubnet(ip,prefix,'ipv4');
const public6=new BlockList(); public6.addSubnet('2000::',3,'ipv6');
const private6=new BlockList();
for(const [ip,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]])private6.addSubnet(ip,prefix,'ipv6');
const publicAddress=ip=>isIP(ip)===4?!private4.check(ip,'ipv4'):isIP(ip)===6&&public6.check(ip,'ipv6')&&!private6.check(ip,'ipv6');
function downloadAsset(target,signal) {
  let url;
  try{url=new URL(target);}catch{throw Error('中转返回的图片地址无效。');}
  const host=url.hostname.replace(/^\[|\]$/gu,'');
  requireValue(url.protocol==='https:'&&!url.username&&!url.password&&!url.hash&&(!url.port||url.port==='443') &&
    !/(^|\.)(?:localhost|local)$/iu.test(host) && (!isIP(host)||publicAddress(host)),'图片下载地址须为公开 HTTPS 地址。');
  return new Promise((resolve,reject)=>{
    const req=get(url,{signal,agent:false,lookup(hostname,options,callback){
      lookup(hostname,{all:true},(err,addresses)=>{
        if(err||!addresses.length||addresses.some(a=>!publicAddress(a.address)))return callback(Error('图片下载地址无法验证。'));
        if(options.all)return callback(null,addresses);
        callback(null,addresses[0].address,addresses[0].family);
      });
    }},res=>{
      if(res.statusCode!==200){res.destroy();reject(Error('图片下载失败。'));return;}
      const response=new Response(Readable.toWeb(res),{headers:{'content-length':res.headers['content-length']??''}});
      limited(response,MAX_BYTES).then(resolve,reject);
    });
    req.on('error',()=>reject(Error('无法下载中转生成的图片。')));
  });
}

function format(bytes) {
  if(bytes.length>=45 && bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) &&
      bytes.toString('ascii',12,16)==='IHDR' && bytes.readUInt32BE(16)>0 && bytes.readUInt32BE(20)>0 &&
      bytes.toString('ascii',bytes.length-8,bytes.length-4)==='IEND')return ['png','image/png'];
  if(bytes.length>10 && bytes[0]===255&&bytes[1]===216&&bytes[2]===255 && bytes.at(-2)===255&&bytes.at(-1)===217)return ['jpg','image/jpeg'];
  if(bytes.length>=30 && bytes.toString('ascii',0,4)==='RIFF' && bytes.readUInt32LE(4)===bytes.length-8 &&
    bytes.toString('ascii',8,12)==='WEBP' && /^VP8[ LX]$/u.test(bytes.toString('ascii',12,16)))return ['webp','image/webp'];
  throw Error('中转返回的内容无法识别为完整的 PNG、JPEG 或 WebP 图片。');
}

async function plannedOutput(cwd, name, createDirectories) {
  requireValue(typeof name==='string' && name.length<=240,'请填写工作区内的图片文件名。');
  const parts=name.replaceAll('\\','/').split('/');
  requireValue(parts.every(p=>p && !p.startsWith('.') && !/[ .]$/u.test(p) && !/[<>:"|?*~\u0000-\u001f]/u.test(p) &&
    !/^(?:node_modules|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(p)) &&
    /\.(?:png|jpe?g|webp)$/iu.test(parts.at(-1)), '交付路径需要是工作区内的 PNG、JPEG 或 WebP 文件。');
  const root=await realpath(cwd);
  let parent=root;
  for(const part of parts.slice(0,-1)) {
    parent=join(parent,part);
    if(createDirectories) await mkdir(parent).catch(e=>{if(e.code!=='EEXIST')throw e;});
    const stat=await lstat(parent).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
    if(stat) requireValue(stat.isDirectory() && !stat.isSymbolicLink() && !relative(parent,await realpath(parent)),
      '交付路径包含链接或非目录，请选择工作区内的目录。');
  }
  const target=join(parent,parts.at(-1));
  const exists=await lstat(target).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
  requireValue(!exists,'指定的图片文件已存在，请使用新的交付路径。');
  return {path:target,name:parts.join('/')};
}

export class ImageChannels {
  constructor(owner,directory,registry,{vault=new WindowsKeyProtection(),fetchFn=channelApiFetch,asset=downloadAsset,onNetworkFailure,recoverRead}={}) {
    this.owner=owner;this.directory=directory;this.registry=registry;this.vault=vault;this.fetchFn=fetchFn;this.asset=asset;
    this.onNetworkFailure=onNetworkFailure;this.recoverRead=recoverRead;
    this.tools=new Map();this.sync();
    owner.effect(()=>()=>{for(const binding of this.tools.values())binding.dispose();this.tools.clear();});
  }
  saveDraft(payload,signal){return this.save(payload,signal,false);}
  saveOwner(payload,signal){return this.save(payload,signal,true);}
  async save(payload,signal,owner) {
    const fields=['action','name','endpoint','model','id','revision','requestId',...(owner?['apiKey']:[])];
    requireValue(payload && Object.keys(payload).every(k=>fields.includes(k)),'图像渠道设置含有不支持的字段。');
    const {id,name,endpoint,model,requestId,revision,apiKey}=payload;
    requireValue(requestId===undefined || typeof requestId==='string' && /^[A-Za-z0-9_-]{1,100}$/u.test(requestId) && !checkSecret(requestId),'请求标识无效。');
    requireValue(id===undefined||typeof id==='string'&&/^channel-[\da-f-]{36}$/u.test(id),'请选择已登记的图像渠道。');
    const base=imageEndpoint(endpoint);
    requireValue(!apiKey||typeof apiKey==='string' && /^[\x21-\x7e]{1,2048}$/u.test(apiKey),'密钥格式无效。');
    const sealed=apiKey?await this.vault.protect(JSON.stringify(['image',base,apiKey]),signal):null;
    signal?.throwIfAborted();
    const result=this.directory.edit({action:'image-api',id,name,endpoint:base,model,requestId,revision,sealed});
    this.sync();
    const config=this.directory.config(),row=config.channels.find(ch=>ch.id===result.id),profile=row&&config.imageProfiles?.[row.binding];
    requireValue(profile,'渠道配置已变化，请刷新。');
    const settings=imageSettings(profile);
    return {revision:result.revision,id:row.id,name:row.name,imageSettings:settings,ready:Boolean(settings.hasKey&&settings.model)};
  }
  sync() {
    const config=this.directory.config(),latest=new Map();
    for(const row of config.channels) {
      const profile=config.imageProfiles?.[row.binding];
      if(profile?.secret&&profile.model)latest.set(row.binding,{row,profile});
    }
    for(const [id,current] of this.tools){
      const item=latest.get(id);
      if(!item || current.stamp!==item.profile.stamp || current.name!==item.row.name){current.dispose();this.tools.delete(id);}
    }
    for(const [id,{row,profile}] of latest) {
      if(this.tools.has(id))continue;
      const spec={id,tool:'yunshu_ext_'+id.replaceAll('-','').replace(/^image/u,'image_'),moduleId:'image',group:'media',
        label:row.name,description:'使用此渠道生成一张图片并保存到本次会话的工作区，按服务商计费。',
        requiresWorkspaceWrite:true,parameters:{
          prompt:{type:'string',required:true,description:'用户要生成的画面'},
          size:{type:'string',description:'渠道支持的尺寸，例如 1024x1024；省略时使用模型默认值。'},
          outputPath:{type:'string',description:'正式工单中规划的工作区相对图片文件名（PNG、JPEG、WebP）。直接生成时可以省略。'}
        },run:(args,context)=>this.generate(row.id,profile.stamp,args,context)};
      const dispose=this.registry.register(this.owner,spec);
      this.tools.set(id,{dispose,name:row.name,stamp:profile.stamp});
    }
    this.registry.refresh();
  }
  current(id,stamp) {
    const config=this.directory.config(),row=config.channels.find(ch=>ch.id===id),p=row&&config.imageProfiles?.[row.binding];
    requireValue(p && (!stamp || p.stamp===stamp),'图像渠道已移除或配置已变化。');
    requireValue(p.secret,'请在图像渠道的桌面设置中填写密钥。');
    return p;
  }
  async request(id,profile,route,signal,body) {
    const [type,base,key]=JSON.parse(await this.vault.unprotect(profile.secret,signal));
    requireValue(type==='image'&&base===profile.endpoint,'密钥与当前图像接口不匹配。');
    this.current(id,profile.stamp);signal.throwIfAborted();
    try{
      let response;
      try { response=await this.fetchFn(base+route,{method:body?'POST':'GET',redirect:'error',signal,
        headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},
        ...(body?{body:JSON.stringify(body)}:{})});
      } catch(cause){
        if(signal.aborted)throw signal.reason;
        // Preserve the established public error, not secret-bearing URLs or headers.
        const descriptions={PROXY_CONFIG_UNSUPPORTED:'图像渠道不支持当前代理设置，请检查代理协议和端口。',
          PROXY_NO_PROXY_INVALID:'代理绕过列表无效，请检查 NO_PROXY 配置。',
          PROXY_AUTH_REQUIRES_TLS:'远程代理传输凭据需要 TLS，请检查代理协议。',PROXY_AUTH_REQUIRED:'代理身份验证未通过，请检查代理凭据。'};
        const err=Error(Object.hasOwn(descriptions,cause?.code)?descriptions[cause.code]:'无法连接图像中转，请核对 API 地址和网络。');
        faultCodes.set(err,transportSignal(cause,signal));throw err;
      }
      return await jsonResponse(response,body?Math.ceil(MAX_BYTES*4/3)+65536:2*1024*1024);
    } catch(error) {
      if(!faultCodes.has(error)&&error&&typeof error==='object')faultCodes.set(error,transportSignal(error,signal));
      if(body)notifySignal(this.onNetworkFailure,'image',faultCodes.get(error));
      throw error;
    }
  }
  async models(id,signal) {
    const deadline=AbortSignal.timeout(25000),cancel=signal?AbortSignal.any([deadline,signal]):deadline;
    const p={...this.current(id)};let data;
    try{data=await this.request(id,p,'/models',cancel);}
    catch(error){
      if(cancel.aborted){
        if(deadline.aborted&&!signal?.aborted)notifySignal(this.onNetworkFailure,'image','TIMEOUT');
        throw cancel.reason;
      }
      const signalCode=faultCodes.get(error);
      if(!signalCode)throw error;
      if(!this.recoverRead){notifySignal(this.onNetworkFailure,'image',signalCode);throw error;}
      let repaired=false;
      try{repaired=await this.recoverRead({provider:'image',signalCode,signal:cancel,target:p.endpoint})===true;}catch{/* failed probe does not mask API error */}
      cancel.throwIfAborted();if(!repaired)throw error;
      // This is idempotent GET only. Recheck current profile/key before replaying ONCE.
      const current=this.current(id,p.stamp);
      if(current.secret!==p.secret||current.endpoint!==p.endpoint)throw error;
      data=await this.request(id,current,'/models',cancel);
    }
    this.current(id,p.stamp);
    requireValue(Array.isArray(data?.data),'中转没有返回可读取的模型列表。');
    return {models:[...new Set(data.data.map(item=>item?.id).filter(validModel))].slice(0,4096)};
  }
  async generate(id,stamp,{prompt,size,outputPath},{cwd,signal}) {
    requireValue(typeof prompt==='string' && prompt.trim() && prompt.length<=24000,'请填写 1–24000 字的画面描述。');
    requireValue(size===undefined || /^(?:auto|[1-9]\d{1,4}x[1-9]\d{1,4})$/u.test(size),'图像尺寸格式无效。');
    if(outputPath!==undefined) await plannedOutput(cwd,outputPath,false);
    const desiredFormat=outputPath && extname(outputPath).toLowerCase().slice(1).replace(/^jpg$/u,'jpeg');
    const p=this.current(id,stamp),cancel=AbortSignal.any([signal,AbortSignal.timeout(240000)]);
    const response=await this.request(id,p,'/images/generations',cancel,{model:p.model,prompt,n:1,...(size?{size}:{}),
      ...(desiredFormat && desiredFormat!=='png'?{output_format:desiredFormat}:{})});
    const item=response?.data?.[0];
    let bytes;
    if(typeof item?.b64_json==='string' && item.b64_json.length){
      requireValue(item.b64_json.length<=Math.ceil(MAX_BYTES/3)*4 && /^[A-Za-z0-9+/]+={0,2}$/u.test(item.b64_json),'中转返回的图片编码无效或文件过大。');
      bytes=Buffer.from(item.b64_json,'base64');
    } else if(typeof item?.url==='string')bytes=await this.asset(item.url,cancel);
    else throw Error('图像中转未返回图片数据或下载地址。');
    requireValue(bytes.length>0&&bytes.length<=MAX_BYTES,'中转返回的图片为空或超过大小上限。');
    const [ext,mime]=format(bytes);
    if(outputPath!==undefined) requireValue(extname(outputPath).toLowerCase().slice(1).replace(/^jpeg$/u,'jpg')===ext,
      '中转返回的图片格式与规划文件名不一致，请核对渠道输出格式。');
    const {path,name}=await plannedOutput(cwd,outputPath??'yunshu-image-'+randomUUID()+'.'+ext,true);
    this.current(id,stamp);cancel.throwIfAborted();
    const temp=join(dirname(path),'.yunshu-image-'+randomUUID()+'.tmp');
    const file=await open(temp,'wx');
    try {
      try {await file.writeFile(bytes,{signal:cancel});} finally {await file.close();}
      this.current(id,stamp);cancel.throwIfAborted();
      try {await link(temp,path);}
      catch(e) {
        if(!['ENOTSUP','EPERM','ENOSYS'].includes(e.code)) throw e;
        await copyFile(temp,path,constants.COPYFILE_EXCL);
      }
    } finally {await unlink(temp);}
    return {summary:'已生成图片 '+name,artifacts:[{path:name,mime}]};
  }
}
