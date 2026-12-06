import {openSync,closeSync,fstatSync,lstatSync,readSync,realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';

export const businessMethods=['reviewed-json-field','next-reviewed-json-field'];
const file=/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,60}\.json$/u;
const key=/^[\p{L}_][\p{L}\p{N}_-]{0,47}$/u;
const value=/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,79}$/u;
export const validField=a=>a && file.test(a.path) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|credentials?|secrets?)\./iu.test(a.path) &&
  key.test(a.field) && !['__proto__','constructor','prototype'].includes(a.field) &&
  typeof a.path==='string' && typeof a.field==='string' && typeof a.equals==='string' && value.test(a.equals);
export const describeField=a=>'生成 '+a.path+'，'+a.field+'为“'+a.equals+'”';
export function userText(content){
  if(typeof content==='string')return content.trim();
  if(!Array.isArray(content)||content.some(p=>p?.type!=='text'||typeof p.text!=='string'))return '';
  return content.map(p=>p.text).join('\n').trim();
}
// The complete sentence is the grant. Do not extract a matching substring from prose or ignore extra requirements.
export function businessCriteria(sentence){
  if(typeof sentence!=='string'||sentence.length>600||/[\r\n]/u.test(sentence))return null;
  const pair=/^先(.+?)[；;]再(.+?)[。]?$/u.exec(sentence.trim());
  if(!pair)return null;
  const out=[];
  for(const [i,clause] of pair.slice(1).entries()){
    const m=/^生成\s*([^\s，,]+)[，,]\s*([^\s为]+)为“([^”]+)”$/u.exec(clause);
    if(!m)return null;
    const artifact={path:m[1],field:m[2],equals:m[3]};
    if(!validField(artifact))return null;
    out.push({id:i?'summary':'first',description:describeField(artifact),required:true,method:businessMethods[i],environment:'current-workspace',artifact});
  }
  if(out[0].artifact.path.toLowerCase()===out[1].artifact.path.toLowerCase())return null;
  return out;
}
export const panelAcceptance='按目标中的字段验收';
export function looksBusiness(s){
  return typeof s==='string' && /^先生成/u.test(s.trim()) && /\.json[，,]/iu.test(s) && /[；;]再/u.test(s);
}
// A free-form caller cannot narrow the owner's message or add criteria of its own.
export function bindBusiness(input,{ownerPanel,content,same}){
  const original=ownerPanel?input.goal:userText(content),derived=businessCriteria(original);
  const requested=input.criteria?.some?.(c=>businessMethods.includes(c?.method));
  const attempted=derived || looksBusiness(original) || looksBusiness(input.goal) || requested;
  if(input.runId?!requested:!attempted)return input;
  if(input.runId || !derived || original!==input.goal || input.target || input.modules?.length ||
    (input.acceptance && input.acceptance!==original && !(ownerPanel&&input.acceptance===panelAcceptance)) ||
    (input.criteria && !same(input.criteria,derived)))
    throw Object.assign(Error('此双文件入口须保留完整原句：每个 JSON 文件约定一个顶层字符串字段。'),{code:'BUSINESS_GOAL_UNBOUND'});
  return {...input,criteria:derived,acceptance:input.acceptance||original};
}
export function explainBusinessWait(criteria,reason){
  const used=['JSON_CORRECTION_UNVERIFIED','NEXT_JSON_CORRECTION_UNVERIFIED'].includes(reason);
  const i=['JSON_FIELD_NOT_VERIFIED','JSON_CORRECTION_UNVERIFIED'].includes(reason)?0:['NEXT_JSON_FIELD_NOT_VERIFIED','NEXT_JSON_CORRECTION_UNVERIFIED'].includes(reason)?1:-1;
  const a=criteria[i]?.artifact;
  return a && validField(a)?a.path+' 尚未通过验收：需要当前已审核的 JSON 文件中，顶层字段「'+a.field+'」等于“'+a.equals+'”。'+(used?' 已尝试一次整改，未取得验收证据；不会重复派单。':''):null;
}
// JSON.parse deliberately keeps the last duplicate. For the contracted field a consumer
// could choose the first; reject that ambiguity. The input is already valid JSON.
function fieldSpan(text,field){
  let depth=0,span=null;
  function endString(i){for(i++;i<text.length && text[i]!=='"';i++){if(text[i]==='\\')i++;}return i;}
  for(let i=0;i<text.length;i++){
    const ch=text[i];
    if(ch==='{'||ch==='[')depth++;
    else if(ch==='}'||ch===']')depth--;
    else if(ch==='"'){
      const begin=i;i=endString(i);
      if(depth!==1)continue;
      let j=i+1;while(/\s/u.test(text[j]??''))j++;
      if(text[j]!==':' || JSON.parse(text.slice(begin,i+1))!==field)continue;
      if(span)return null;
      j++;while(/\s/u.test(text[j]??''))j++;
      if(text[j]!=='"')return null;
      span=[j,endString(j)+1];
    }
  }
  return span;
}
// SHA here binds the bytes actually checked to the reviewed receipt, not a user-supplied prediction.
function inspectField(workspace,a,receipt,restOnly=false){
  if(!validField(a)||!receipt || receipt.path!==a.path || !/^[a-f0-9]{64}$/u.test(receipt.sha256))return 'unknown';
  let fd;
  try{
    const path=resolve(workspace,a.path);
    if(resolve(receipt.uri)!==path || realpathSync(path)!==resolve(realpathSync(workspace),a.path)||lstatSync(path).isSymbolicLink())return 'unknown';
    fd=openSync(path,'r');const st=fstatSync(fd);
    if(!st.isFile()||st.nlink!==1||st.size<2||st.size>262144)return 'unknown';
    const data=Buffer.alloc(st.size);let at=0;
    while(at<data.length){const n=readSync(fd,data,at,data.length-at,at);if(!n)return 'unknown';at+=n;}
    if(fstatSync(fd).size!==data.length || createHash('sha256').update(data).digest('hex')!==receipt.sha256)return 'unknown';
    const text=new TextDecoder('utf-8',{fatal:true}).decode(data),object=JSON.parse(text);
    if(object===null || typeof object!=='object' || Array.isArray(object) || typeof object[a.field]!=='string' || !Object.hasOwn(object,a.field))return 'unknown';
    const span=fieldSpan(text,a.field);if(!span)return 'unknown';
    if(restOnly){
      // Keep all other JSON tokens, including large number literals and duplicate unrelated keys.
      // Whitespace between tokens may change; quoted whitespace and key ordering may not.
      const masked=(text.slice(0,span[0])+'""'+text.slice(span[1])).replace(/"(?:\\.|[^"\\])*"|\s+/gu,m=>m[0]==='"'?m:'');
      return createHash('sha256').update(masked).digest('hex');
    }
    return object[a.field]===a.equals?'pass':'mismatch';
  }catch{return 'unknown';}finally{if(fd!==undefined)closeSync(fd);}
}

export const fieldStatus=(w,a,r)=>inspectField(w,a,r);
export const fieldRemainder=(w,a,r)=>inspectField(w,a,r,true);
export const provesField=(workspace,a,receipt)=>fieldStatus(workspace,a,receipt)==='pass';
