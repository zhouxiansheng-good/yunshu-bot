import { defineTool } from '@deepseek-ai/dsh-tools';
import { channelManagementParameters, manageChannel } from './channel-management.mjs';
import { featureTool } from './policy.mjs';

// Directory changes belong to the primary user's current turn. Agent messages
// and task-board continuations must not inherit a previous user's authority.
function userTurn(session) {
  if (!session || session.header?.origin === 'subagent') return false;
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    if (!session.isOwnSeq(seq)) continue;
    const event = session.eventAt(seq);
    if (event?.type === 'turn/end') break;
    if (event?.type !== 'user/message') continue;
    const source = event.data.source;
    if (source?.kind === 'yunshu-task-board' || source?.rpcId?.startsWith('ys-task:')) return false;
    if (source?.kind === 'user') return true;
  }
  return false;
}

export function registerChannelManagement(ctx, control) {
  const params = channelManagementParameters;
  featureTool(ctx, defineTool({
    name: 'yunshu_channel_manage',
    description: 'Manage Yunshu channel settings directly in the main conversation. Use list for IDs and the current revision, then perform the user-requested change with that revision. configure_image registers an OpenAI-compatible Images API base URL. Omit an unknown model. Credentials are entered in the local desktop form. Never include keys in arguments, task tickets, or documentation. Listing and configuration do not contact a provider or generate an image.',
    parameters: {
      ...params,
      action: {...params.action, enum: [...params.action.enum, 'configure_image']},
      endpoint: {type:'string', description:'For configure_image, the HTTPS API base URL (e.g. https://provider.example/v1).'},
      model: {type:'string',description:'For configure_image, an exact provider model ID if known.'}
    },
    output: {schema:{type:'json'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    execute: async (args,exec) => {
      exec.signal.throwIfAborted();
      if (args.action !== 'list' && !userTurn(exec.agent?.session))
        throw Error('请在主聊天中提出这项渠道设置。后台任务不能代改渠道。');
      if (args.action === 'configure_image') {
        const allowed = new Set(['action','name','endpoint','model','revision','id','requestId']);
        if (Object.keys(args).some(key=>!allowed.has(key))) throw Error('登记生图中转只接受名称、接口地址和模型；密钥请填在本机渠道设置里。');
        const {action,...draft}=args;
        const receipt=await control.imageChannels.saveDraft(draft,exec.signal);
        return {...receipt,nextAction:receipt.ready?'configured':'open_image_settings',
          settingsPath:'云舒 → 任务台 → 能力与渠道 → 图像生成 → '+receipt.name};
      }
      return manageChannel(control,exec.agent,args);
    }
  }));
}
