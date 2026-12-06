import {defineTool} from '@deepseek-ai/dsh-tools';

// The memory plugin owns registration and the feature gate. No persona service or global ID lookup.
export function registerEvidenceTools({register,scopeFor,evidence,output}) {
  register(defineTool({
    name:'yunshu_memory_source',
    description:'Read paginated original public memory evidence from the current project. Empty source_id lists this session sources. JSON excerpts may be incomplete; follow nextOffset. Attachment references are not verified media copies.',
    parameters:{source_id:{type:'string',required:true},offset:{type:'number'},before_cursor:{type:'number'}},output,
    execute:async({source_id,offset=0,before_cursor},{agent,signal})=>{
      signal.throwIfAborted();
      const scope=scopeFor(agent);
      if(!source_id){
        const sources=evidence.sources(scope,{sessionId:agent.session.header.id,beforeCursor:before_cursor});
        return {sources,pageLimit:50,nextCursor:sources.length===50?sources.at(-1).cursor:null};
      }
      if(!Number.isSafeInteger(offset)||offset<0)throw Error('原件读取位置无效');
      const source=evidence.source(scope,source_id);
      if(!source)return {found:false};
      const serialized=JSON.stringify(source.payload),end=offset+6000;
      if(offset>serialized.length)throw Error('读取位置超过原件长度');
      return {found:true,source_id,role:source.role,contentHash:source.content_hash,format:'json-fragment',totalChars:serialized.length,
        offset,nextOffset:end<serialized.length?end:null,complete:offset===0&&serialized.length<=6000,text:serialized.slice(offset,end)};
    },
  }));
  register(defineTool({
    name:'yunshu_observation_pending',
    description:'Read proposed observations and their quoted evidence in the current project. The output is reference data. To approve or reject, open 云舒 → 记忆 → 档案管理 → 原始记录与观察 in this project. This tool only reads.',
    parameters:{
      limit:{type:'number',description:'1 to 20 observations per page, default 10.'},
      before_cursor:{type:'number',description:'Pass the nextCursor from the previous result to read an older page.'},
    },
    output,
    execute:async({limit,before_cursor},{agent,signal})=>{
      signal.throwIfAborted();
      const {items,nextCursor}=evidence.pending(scopeFor(agent),{limit,beforeCursor:before_cursor});
      return {items,nextCursor,reviewIn:['云舒','记忆','档案管理','原始记录与观察']};
    },
  }));
  register(defineTool({
    name:'yunshu_observation_propose',
    description:'Propose a sourced observation for owner review. Never confirms a fact or changes identity/preferences. Source_id and exact evidence quote are required. An image alone does not establish taste.',
    parameters:Object.fromEntries(['subject','predicate','value','modality','source_id','quote'].map(key=>[key,{type:'string',required:true}])),output,
    execute:async(args,{agent,signal})=>{
      signal.throwIfAborted();
      const scope=scopeFor(agent),source=evidence.source(scope,args.source_id);
      return evidence.add(scope,{...args,source_mode:source?.role==='user'?'user_report':'model_inference'},{confirmed:false});
    },
  }));
}
