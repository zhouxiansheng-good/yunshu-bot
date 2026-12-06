// Only these four built-in capabilities promise the structured bridge receipt contract.
const bridge=/^ext\.bridge\.(qq|wechat)\.(status|send)$/u;
export const bridgeOperation=id=>bridge.exec(id)?.[2]??null;
export const statusMaxAge=5*60*1000;
const info=(state,label,reason,action='')=>({state,label,reason,action});
const retry='重新运行对应的只读连接检查。';
const incomplete=()=>info('unverified','回执待核对','本次调用没有交回完整的业务凭据。');
const errorCodes=new Set(['WS_NOT_CONNECTED','SIDECAR_DOWN','SIDECAR_TIMEOUT','SIDECAR_INVALID_RESPONSE',
  'SIDECAR_HTTP_ERROR','SIDECAR_ERROR','ONEBOT_INVALID_RESPONSE','ONEBOT_SEND_FAILED','QQ_OFFLINE','INVALID_ARGUMENT']);
export function bridgeHealth(id,value) {
  const match=bridge.exec(id);if(!match)return null;
  let data;
  try {data=JSON.parse(value.summary);} catch {return incomplete();}
  if(!data||typeof data!=='object'||Array.isArray(data))return incomplete();
  // Do not store raw receipts: send responses may include recipients, IDs or message text.
  const detail=errorCodes.has(data.code)?'（'+data.code+'）':'';
  if(match[2]==='send'){
    if(data.ok===false)return info('unavailable','发送失败','桥报告本次发送失败。'+detail);
    const mid=data.message_id;
    if(data.ok!==true||!(Number.isSafeInteger(mid)||typeof mid==='string'&&mid.trim()))return incomplete();
    return info('available','上次发送已确认','桥已返回本次发送的消息标识；不代表对方已读或当前仍在线。');
  }
  const protocol=match[1]==='qq'?'onebot-v11':'wechat-ui-sidecar';
  if(data.backend?.protocol!==protocol)return incomplete();
  const conn=data.backend.connection, login=data.login?.state;
  if(conn==='disconnected'||conn==='unreachable')
    return info('unavailable','桥未连接',protocol+' 后端未连接。'+detail,retry);
  if(data.protocolReady===false)return info('unavailable','协议未就绪',protocol+' 未通过协议检查。'+detail,retry);
  if(conn!=='connected'||data.protocolReady!==true)return incomplete();
  if(login==='offline')return info('unavailable','账号未登录','桥的协议已就绪，但账号离线。',retry);
  if(login==='unknown')return info('unverified','登录待确认','桥的协议已就绪，尚未确认账号在线。',retry);
  if(login!=='online'||data.installed!==true||data.registered!==true||data.code)return incomplete();
  return info('available','已连接并登录','最近一次检查确认协议已就绪且账号在线；未据此验证发送。');
}
export function bridgeFallback(op,old) {
  if(op==='send')return info('unverified','发送待验证',old?'没有近期可核对的消息发送回执。':'尚无可核对的消息发送回执。');
  return info('unverified','连接待复查',old?'旧回执不含有效期内的协议和登录证据。':'尚无协议和登录回执。',retry);
}
