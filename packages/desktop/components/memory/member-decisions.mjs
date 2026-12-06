import {createHash} from 'node:crypto';
import {workspaceScope} from './store.mjs';

// Only owner-confirmed, explicitly shareable project decisions leave the archive.
// A high relevance score by itself is never permission to forward a conversation.
export function creativeBrief(query){
  // A production request can be relevant without sharing keywords with the decision.
  // Don't turn casual discussion or a request to exclude memory into project handoff.
  if(/(?:不要|无需|不用|别)(?:再)?(?:使用|参考|沿用|读取|调用|回忆).{0,10}(?:记忆|约定|偏好)/u.test(query))return false;
  return /(?:做|制作|生成|创作|剪辑|合成|重制|重做|交付)[^。！？\n]{0,48}(?:短片|视频|影片|动画|配音|音轨|旁白|播客)/u.test(query);
}
export function memberDecisions(store,cwd){
  const scope=workspaceScope(cwd), items=[];
  store.open();
  const rows=store.db.prepare(`SELECT o.id,o.source_id,o.value,o.quote FROM yunshu_observations o
    JOIN yunshu_sources s ON s.id=o.source_id AND s.scope=o.scope
    WHERE o.scope=? AND o.state='confirmed' AND o.kind='fact' AND o.source_mode='user_report'
    AND o.predicate='成员共享约定' AND s.role='user' AND s.withdrawn=0 ORDER BY o.id LIMIT 33`).all(scope);
  for(const r of rows){
    const text=JSON.parse(r.value);
    if(typeof text!=='string'||!text.trim()||!r.quote.includes(text))throw Error('成员共享约定缺少逐字来源，请核对记忆。');
    items.push({id:r.id,source:r.source_id,text});
  }
  if(items.length>32||JSON.stringify(items).length>8000)throw Error('成员共享约定超过交接预算，请整理有效决定。');
  return {version:createHash('sha256').update(JSON.stringify([scope,items])).digest('hex'),items};
}
