import {existsSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {dshHomePath} from '@deepseek-ai/dsh-home-paths';

// Fixed code identifiers only; no model-supplied filename is ever read here.
const paths=['host.mjs','policy.mjs','task-tool.mjs','goal-tool.mjs','maintenance.mjs','maintenance-executor.mjs','external-delivery.mjs','external-tool.mjs','maintenance-repairers.mjs',
  'maintenance-tool.mjs','maintenance-inventory.mjs','installation-tool.mjs','../../index.mjs',
  '../coding/role-worker.mjs','../coding/coordinator.mjs','../coding/role-transport.mjs',
  '../memory/auto-memory.mjs','../memory/memory-system.mjs','../memory/evidence-memory.mjs'];
export function maintenanceInventory(ctx) {
  const local=paths.map(path=>({path:'desktop/'+path.replace(/^\.\.\/\.\.\//u,'').replace(/^\.\.\//u,''),
    sha256:createHash('sha256').update(readFileSync(new URL(path,import.meta.url))).digest('hex')}));
  const directory=dshHomePath('plugins','yunshu','directory','modules.json');
  const config=existsSync(directory)?[{path:'config/yunshu-directory/modules.json',sha256:createHash('sha256').update(readFileSync(directory)).digest('hex')}]:[];
  return [...local,...config,...(ctx.get('yunshuUnited')?.maintenanceInventory?.()??[])];
}


