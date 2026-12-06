// Installation destinations are host operations, never writer file paths.
export function installationPlan(raw, contract, files) {
  const entries=raw??[];
  if (!Array.isArray(entries) || entries.length>8) throw Error('宿主安装步骤最多八项。');
  const request=contract.goal+'\n'+contract.acceptance;
  const affirmative=request.replace(/(?:不要|不用|无需|不必|不需要|不)安装[^，,。;；\n]*|\b(?:do not|don't|without)\s+install[^,;.\n]*/giu,'');
  const requestsInstall=/(?:安装|装到|装成|部署|\binstall\b)/iu.test(affirmative);
  if (requestsInstall && files.some(path=>/(?:^|\/)SKILL\.md$/u.test(path)) && !entries.length)
    throw Error('原工单要求安装技能，规划必须列出宿主安装步骤，不能只交付文件。');
  if (entries.length && !requestsInstall)
    throw Error('原工单未要求安装，不得添加宿主安装步骤。');
  const seen=new Set();
  return entries.map(row=>{
    if (!row || Object.keys(row).some(key=>!['kind','name','scope','path'].includes(key)) ||
        row.kind!=='skill' || !['user','project'].includes(row.scope) ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(row.name??'') || row.name.length>64 ||
        typeof row.path!=='string' || !files.includes(row.path) || !row.path.endsWith('/SKILL.md') && row.path!=='SKILL.md')
      throw Error('技能安装步骤必须使用已规划的 SKILL.md、技能名称和 user/project 范围。');
    const key=row.name+'\0'+row.scope;
    if (seen.has(key)) throw Error('同一技能和安装范围不能重复声明。');
    seen.add(key);
    return {kind:'skill',name:row.name,scope:row.scope,path:row.path};
  });
}
