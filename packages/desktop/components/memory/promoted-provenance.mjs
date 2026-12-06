// Historical note kinds and source labels are data, not proof of a reusable lesson.
export function memoryClass(row) {
  const source=row.source;
  if(source?.type==='reviewed-task' && source.closeout===1) return 'closeout';
  if(row.kind==='experience' || source?.type==='distill-promoted' || source?.type==='model-autosave') return 'unverified';
  return 'note';
}
