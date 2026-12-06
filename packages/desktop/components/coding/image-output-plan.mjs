// Bind each paid image call to the exact deliverable approved by the planner.
export function imageOutputPlan(channels, files, declared) {
  const ids = channels.filter(channel => channel.plannedImage === true).map(channel => channel.id);
  if (!ids.length) return [];
  const images = files.filter(path => /\.(?:png|jpe?g|webp)$/iu.test(path));
  if (declared == null || Array.isArray(declared) && declared.length === 0) {
    if (ids.length === 1 && images.length === 1) return [{id:ids[0],path:images[0]}];
    throw Error('请在 Claude 规划的 files 中给每个生图渠道安排一个新图片文件；多种选择时用 imageOutputs 指明各渠道对应的路径。');
  }
  if (!Array.isArray(declared) || declared.length !== ids.length) throw Error('imageOutputs 需要给每个已选生图渠道各指定一个交付文件。');
  const used = new Set();
  return ids.map(id => {
    const entry = declared.find(item => item?.id === id);
    const file = typeof entry?.path === 'string' && entry.path.replaceAll('\\','/');
    if (!file || !images.includes(file) || used.has(file.toLowerCase()))
      throw Error('生图渠道的输出必须是 files 中独立的 PNG、JPEG 或 WebP 路径，请核对 imageOutputs。');
    used.add(file.toLowerCase());
    return {id,path:file};
  });
}
