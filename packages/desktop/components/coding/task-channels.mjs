import {verifyChannelReceipt} from '../system/channel-artifact-receipt.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync,mkdirSync,readFileSync,renameSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline';
import { toolFailure } from '../system/channel-status.mjs';
import { imageOutputPlan } from './image-output-plan.mjs';
import { NARRATE } from '../system/local-narration.mjs';
import { LOCAL_MUX, withMuxSources } from '../system/local-media-mux.mjs';

const need=(ok,msg)=>{if(!ok)throw Error(msg);};
const read=file=>JSON.parse(readFileSync(file,'utf8'));
const hashJSON=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const argumentId=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
function argumentReconciliationError(message) {
  return Object.assign(Error(message),{code:'CHANNEL_ARGUMENT_RECONCILIATION_REQUIRED',retryable:false});
}
function effectReconciliationError(message,cause) {
  return Object.assign(Error(message,{cause}),{code:'CHANNEL_EFFECT_RECONCILIATION_REQUIRED',retryable:false});
}
const unverifiedCall='渠道调用已登记，结果尚未核实。请核对原调用，不重复发起。';
function save(file,data){
  const tmp=file+'.'+randomUUID()+'.tmp';writeFileSync(tmp,JSON.stringify(data),{flag:'wx'});renameSync(tmp,file);
}
export function taskChannels(ctx,pipeline,coordinator) {
  const control=ctx.get('yunshuControl'),active=new Map();
  function catalog(agent) {
    const available=control.catalog().filter(ch=>ch.active);
    const config=control.directory.config();
    return available.map(ch=>{
      const mapping=config.channels.find(row=>row.binding===ch.id);
      const tool=ctx.tools.get(ch.tool,agent);
      return tool?{id:ch.id,name:mapping?.name||ch.label,role:mapping?.purpose||ch.description,
        moduleId:mapping?.moduleId||ch.moduleId,tool:ch.tool,parameters:tool.parameters,
        ...(ch.moduleId==='video-motion'?{generatesMotion:true}:{}),
        ...(config.imageProfiles?.[ch.id]?{plannedImage:true}:{})}:null;
    }).filter(Boolean);
  }
  return {
    catalog,
    authorized:exec=>active.get(exec.callId)?.agent===exec.agent && active.get(exec.callId)?.tool===exec.name,
    async run(task,exec,askGPT,memberInput,policy) {
      const choices=task.plan.channels??[];
      if(!choices.length)return null;
      const voiceIndex=choices.indexOf(NARRATE),muxIndex=choices.indexOf(LOCAL_MUX);
      const paired=voiceIndex>=0&&muxIndex>=0;
      if(paired&&voiceIndex>muxIndex)
        throw effectReconciliationError('同一工单须先核验配音，再发起合成；未调用渠道。');
      const dir=join(coordinator.stateDir,'role-channels',task.id);
      // A native file intent is downstream of *all* chosen channels. Lost local journals
      // are then a reconciliation problem, never authority to repeat the argument member or tool.
      const mayIssue=()=>need(!policy?.downstreamIssued?.(),'本单已有写入记录；渠道只核对原回执，不重新派发。');
      const pick=()=>{const channels=catalog(exec.agent);return choices.map(id=>{
        const channel=channels.find(x=>x.id===id);
        need(channel,'规划中指定的渠道尚未接入或已关闭。请在能力与渠道中检查。');return channel;
      });};
      const selected=JSON.parse(JSON.stringify(pick())); // Freeze only the JSON descriptors visible to the argument member.
      const images=new Map(imageOutputPlan(selected,task.plan.files??[],task.plan.imageOutputs).map(row=>[row.id,row.path]));
      const requestFile=join(dir,'gpt-requests.json'),requestIntent=join(dir,'gpt-requests.started');
      const cwd=coordinator.resolveWorkspace(task.projectRoot,exec);
      const version=createHash('sha256').update(JSON.stringify([cwd,task.id,task.goal,task.acceptance,
        task.target,task.corrections??[],task.plan.steps,task.plan.files,choices,[...images],task.plan.decisionVersion??null,
        selected.map(ch=>[ch.id,ch.tool,ch.parameters])])).digest('hex');
      // Freeze what the argument member actually sees, not the installed catalog. Its caller
      // binds any appended project facts / system rules without copying them into the journal.
      const requestPrompt=rows=>['你是 GPT 执行员。为这张单选择的每个工具填写真实调用参数。只能使用给出的渠道，遵守其参数格式及约定的文件范围。不要填写凭据。每个渠道请求一次。只输出 JSON {"requests":[{"id":"渠道标识","args":{}}]}。',
          ...(images.size?['生图渠道的 outputPath 由宿主按规划填写。']:[]),
          JSON.stringify({goal:task.goal,acceptance:task.acceptance,steps:task.plan.steps,files:task.plan.files,corrections:task.corrections,channels:rows})].join('\n');
      const fingerprint=text=>createHash('sha256').update(JSON.stringify(['channel-argument-input-v1',memberInput?.binding??null,text])).digest('hex');
      const prompt=requestPrompt(selected),inputDigest=fingerprint(prompt);
      const assertCurrent=()=>{exec.signal.throwIfAborted();memberInput?.assertCurrent();need(fingerprint(requestPrompt(pick()))===inputDigest,'选定渠道的参数依据已变化，请核对原请求；未发起新的工具调用。');};
      const validateArgumentIntent=commands=>{
        const found=existsSync(requestIntent);
        if(!Object.hasOwn(commands,'argumentIntentId')&&!found)return; // Already settled pre-intent record.
        if(!found)throw argumentReconciliationError('原渠道参数意图缺失；先核对原请求，不下发工具。');
        const issued=read(requestIntent);
        if(typeof issued?.id!=='string'||!argumentId.test(issued.id)||issued.id!==commands.argumentIntentId||
          issued.version!==version||issued.inputDigest!==inputDigest)
          throw argumentReconciliationError('渠道参数回执不属于原请求；先对账，不下发工具。');
      };
      let commands;
      if(existsSync(requestFile)){
        commands=read(requestFile);
        need(commands.version===version,'渠道请求的工单版本变化或不可验证。请对账，不重复调用。');
        need(commands.inputDigest===inputDigest,'原参数请求采用的依据缺失或已变化；保留旧记录，不作为本步交付或重发。');
        validateArgumentIntent(commands);
      }
      else{
        mayIssue();
        need(!choices.some((_,i)=>existsSync(join(dir,i+'.started'))||existsSync(join(dir,i+'.json'))),
          '已有渠道记录但原参数请求缺失；先对账，不重新生成参数。');
        const pending=()=>argumentReconciliationError('已有渠道参数调用意图，尚无可核对的回执；只对账，不重新请求。');
        if(existsSync(requestIntent))throw pending();
        assertCurrent();mkdirSync(dir,{recursive:true});
        // Fetching arguments can consume provider quota before any tool runs.
        // A missing response is not proof this request was never submitted.
        const id=randomUUID();
        try{writeFileSync(requestIntent,JSON.stringify({id,version,inputDigest}),{flag:'wx',flush:true});}
        catch(error){if(error?.code==='EEXIST')throw pending();throw error;}
        const response=await askGPT(prompt,id);
        const requests=JSON.parse(response.text.replace(/^```(?:json)?\s*|\s*```$/giu,'')).requests;
        need(Array.isArray(requests) && requests.length===choices.length &&
          choices.every(id=>requests.filter(x=>x.id===id).length===1) &&
          requests.every(x=>x.args && typeof x.args==='object'&&!Array.isArray(x.args)),'GPT 未交回可执行的渠道参数。');
        commands={version,inputDigest,argumentIntentId:id,runId:response.runId,sessionId:response.sessionId,
          requests:choices.map(id=>requests.find(r=>r.id===id))};
        commands.requestsDigest=hashJSON(commands.requests);
        save(requestFile,commands);
      }
      // Cached commands must still describe every planned slot in the saved dispatch order.
      // Otherwise a truncated list can masquerade as successful completion of the channel phase.
      need(Array.isArray(commands.requests)&&commands.requests.length===choices.length&&commands.requests.every((r,i)=>
        r?.id===choices[i]&&r.args&&typeof r.args==='object'&&!Array.isArray(r.args)),'渠道参数请求清单与原规划不一致；先核对原记录。');
      const sealed=Object.hasOwn(commands,'requestsDigest'),requestsDigest=hashJSON(commands.requests),preparedDigest=hashJSON(commands);
      if(sealed&&commands.requestsDigest!==requestsDigest)
        throw effectReconciliationError('渠道参数版本已变化；只核对原回执，不下发工具。');
      // When mux selects a cover produced by this plan, it must use that exact receipt.
      const coverPath=commands.requests[muxIndex]?.args.image;
      const samePath=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
      const coverChannel=typeof coverPath==='string'?[...images].find(([,p])=>samePath(p,coverPath))?.[0]:null;
      const coverIndex=coverChannel?choices.indexOf(coverChannel):-1;
      if(coverIndex>=0&&coverIndex>=muxIndex)
        throw effectReconciliationError('合成必须在本票指定封面生成并核验之后执行；未调用渠道。');
      const receipts=[],planned=new Set(task.plan.files??[]),claimed=new Set();
      let lastIssued=-1,prefix=null,legacyPrefix=false;
      for(const [i,request] of commands.requests.entries()){
        exec.signal.throwIfAborted();
        const tool=selected.find(x=>x.id===request.id)?.tool;
        let outputPath=images.get(request.id);
        if(request.id===LOCAL_MUX){
          const videos=task.plan.files.filter(p=>/\.mp4$/iu.test(p));
          need(videos.length===1,'封面配音合成需要一个明确的 MP4 交付路径。');
          outputPath=videos[0];
        }
        if(request.id===NARRATE){
          const wav=task.plan.files.filter(p=>/\.wav$/iu.test(p));
          need(wav.length===1&&task.plan.decisionVersion,'配音需要明确的 WAV 交付路径和项目约定版本。');
          outputPath=wav[0];
        }
        const narration=paired&&i===muxIndex?receipts[voiceIndex]?.artifacts[0]:null;
        const cover=coverIndex>=0&&i===muxIndex?receipts[coverIndex]?.artifacts[0]:null;
        if(coverIndex>=0&&i===muxIndex&&!cover?.mime.startsWith('image/'))
          throw effectReconciliationError('合成缺少本票已核验的指定封面。');
        if(paired&&i===muxIndex&&narration?.mime!=='audio/wav')
          throw effectReconciliationError('合成缺少本票已核验的配音成品。');
        const args=outputPath?{...request.args,outputPath,...(request.id===NARRATE?{decisionVersion:task.plan.decisionVersion}:{}),
          ...(narration?{audio:narration.path}:{})}:request.args;
        need(tool,'渠道与本单规划不一致。');
        // Bind the exact wire arguments after host overrides, and the validated prefix
        // of upstream receipts. A cache rewrite cannot silently rebind a settled call.
        const argsText=JSON.stringify(args);
        const effectBinding=id=>hashJSON(['channel-effect-v1',version,inputDigest,commands.argumentIntentId??null,
          requestsDigest,commands.runId??null,commands.sessionId??null,i,request.id,tool,argsText,prefix,id]);
        const output=join(dir,i+'.json'),intent=join(dir,i+'.started');
        // First delivery and replay both read the durable observation, not a live tool object.
        // A saved response is evidence of an effect, not evidence that the output passed verification.
        const acceptSaved=async()=>{
          const prior=read(output),sent=existsSync(intent)?read(intent):null;
          need(prior.version===version&&prior.channel===request.id&&prior.inputDigest===inputDigest&&
            typeof prior.callId==='string'&&prior.callId.length&&prior.callId===sent?.id&&sent.channel===request.id,'渠道回执与原调用意图或当前请求不一致。');
          if(sealed||Object.hasOwn(prior,'callBinding')||Object.hasOwn(sent,'callBinding')){
            const binding=effectBinding(sent.id);
            if(prior.callBinding!==binding||sent.callBinding!==binding)
              throw effectReconciliationError('工具参数或前置回执不再匹配原调用；先对账，不复用结果或下发后续工具。');
          }else legacyPrefix=true;
          need(Array.isArray(prior.artifacts)&&prior.artifacts.every(a=>a&&planned.has(a.path)&&!claimed.has(a.path))&&
            new Set(prior.artifacts.map(a=>a.path)).size===prior.artifacts.length,'渠道返回的工件不属于本次规划或重复声明。');
          if(outputPath)need(prior.artifacts.length===1&&prior.artifacts[0].path===outputPath,'渠道实际交回的文件与约定输出路径不符。');
          await verifyChannelReceipt(prior,cwd,exec.signal);
          if(narration){
            const audio=prior.artifacts[0].inputs?.filter(a=>a.mime==='audio/wav')??[];
            if(audio.length!==1||audio[0].path!==narration.path||audio[0].sha256!==narration.sha256)
              throw effectReconciliationError('合成回执的音轨并非本票已核验的配音成品；只保留原回执。');
          }
          if(cover){
            const images=prior.artifacts[0].inputs?.filter(a=>a.mime.startsWith('image/'))??[];
            if(images.length!==1||images[0].path!==cover.path||images[0].sha256!==cover.sha256||images[0].mime!==cover.mime)
              throw effectReconciliationError('合成回执未使用本票指定封面版本；只保留原回执。');
          }
          receipts.push(prior);
          prefix=hashJSON([prefix,prior]);
          for(const a of prior.artifacts)claimed.add(a.path);
        };
        if(existsSync(output)){await acceptSaved();continue;}
        mayIssue();
        if(existsSync(intent))throw effectReconciliationError(unverifiedCall);
        if(legacyPrefix)throw effectReconciliationError('旧的前置回执没有绑定工具参数；只保留已结算记录，不派发后续工具。');
        assertCurrent();
        const toolSet=await ctx.tools.resolve({agent:exec.agent,modelSelection:exec.agent.model.current(),signal:exec.signal});
        const id=randomUUID(),callBinding=effectBinding(id);
        try{
          const resolved=ctx.tools.get(tool,exec.agent,toolSet);
          need(resolved,'当前会话不能调用这个渠道。');
          assertCurrent(); // Tool resolution can yield while the owner edits a project rule or a channel.
          need(JSON.stringify(resolved.parameters)===JSON.stringify(selected.find(ch=>ch.id===request.id).parameters),'已解析工具的参数与生成请求时不同，未调用。');
          mayIssue(); // Resolution yielded; never publish a new intent after a downstream write was observed.
          if(!existsSync(requestFile)||hashJSON(read(requestFile))!==preparedDigest)
            throw effectReconciliationError('工具就绪时发现参数回执已变化；先核对原请求，不下发工具。');
          validateArgumentIntent(commands);
          writeFileSync(intent,JSON.stringify({id,channel:request.id,callBinding}),{flag:'wx',flush:true});
          active.set(id,{agent:exec.agent,tool});
          const call=()=>executeToolBatch({agent:exec.agent,signal:exec.signal,toolSet,calls:[
            {type:'tool-call',id,name:tool,arguments:argsText}
          ]},pipeline,()=>1);
          try {
            const {results}=await (narration||cover?withMuxSources(cwd,{audio:narration,image:cover},call):call());
            need(results?.length===1&&results[0]?.callId===id,'工具批次未交回原调用的回执；留待对账，不重复调用。');
            const reply=results[0].result;
            if(reply?.isError)throw toolFailure(reply,'渠道调用失败。');
            const value=reply?.value;
            need(value?.capability===request.id && Array.isArray(value.artifacts),'渠道没有交回可核对的产物回执。');
            const receipt={version,inputDigest,channel:request.id,name:selected.find(x=>x.id===request.id).name,callId:id,callBinding,summary:value.summary,artifacts:value.artifacts};
            save(output,receipt);lastIssued=i;
          } catch(error) {
            // The intent precedes the effect. A tool-level error is not a provider settlement.
            if(exec.signal.aborted)throw error;
            // Keep verified local content diagnostics without letting arbitrary provider text decide retry.
            const localMismatch=request.id===LOCAL_MUX&&tool==='yunshu_ext_poster_narration'&&
              ['合成读取的配音字节与本票已核验版本不符。','合成读取的封面字节与本票已核验版本不符。'].includes(error?.message);
            throw effectReconciliationError(localMismatch?error.message+unverifiedCall:unverifiedCall,error);
          }
        } finally {active.delete(id);toolSet.dispose();}
        await acceptSaved();
      }
      // Later tools may have overwritten an earlier result or its declared inputs. Recheck the
      // affected prefix once (not once per subsequent tool); pure cached reopen has no new effect.
      for(let i=0;i<lastIssued;i++)await verifyChannelReceipt(receipts[i],cwd,exec.signal);
      // An already-submitted effect may finish after a change. Keep its real receipt for
      // reconciliation but never return the old output as delivery for the new inputs.
      assertCurrent();
      return {provider:'codex',runId:commands.runId,sessionId:commands.sessionId,receipts};
    }
  };
}

