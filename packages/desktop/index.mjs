import * as AvalonAssets from './components/avalon/assets.mjs';
import YunshuControl from './components/system/host.mjs';
import { registerDeepSeekRequestRepair } from './components/system/deepseek-request-unicode.mjs';
import * as FileReceipts from './components/file-receipts/host.mjs';
import Memory from './components/memory/index.mjs';
import { enabled, onChange } from './components/system/policy.mjs';
import { onFirstUse } from './components/system/first-use.mjs';
import Voice from './components/voice/index.mjs';
import Persona from './components/persona/index.mjs';
import { storagePaths } from './components/system/storage-location.mjs';
import { HealthReader } from './components/health/reader.mjs';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import CodingTools from './components/coding/host/index.mjs';
import CodingGuidance from './components/coding/guidance.mjs';

export const name = 'yunshu-desktop';
export const inject = ['typert', 'tools', 'agents'];

export function apply(ctx, config = {}) {
  registerDeepSeekRequestRepair(ctx);
  ctx.plugin(AvalonAssets);
  const paths = storagePaths(), persona = config.persona ?? {};
  const unitedRoot = config.coding?.unitedRoot ?? config.memory?.unitedDir ?? dshHomePath('yunshu', 'united');
  const healthReader = new HealthReader({ profileId: dshHomePath(),
    memoryDb: config.memory?.database ?? paths.memory, identityDb: persona.database ?? paths.identity,
    engineDir: unitedRoot, craftClient: config.health?.craftClient ?? null, mediaEnabled: persona.media !== false });
  ctx.plugin(YunshuControl,{coding:config.coding?.enabled===true,
    claudeHome:config.coding?.claudeHome,codexHome:config.coding?.codexHome,
    localFfmpeg:config.localFfmpeg,channelSelfHeal:config.channelSelfHeal,healthReader});
  // Media can own evidence in the same store even with conversational memory off.
  // With neither consumer enabled, registering the desktop must not open that archive.
  onFirstUse(() => enabled('memory') || (persona.media !== false && enabled('media')),
    () => ctx.plugin(Memory, { ...config.memory, database: config.memory?.database ?? paths.memory, storageError: paths.error, unitedDir: unitedRoot }),
    notify => onChange(ctx, notify));
  ctx.plugin(Voice, config.voice ?? {});
  ctx.plugin(CodingTools, config.coding ?? {});
  ctx.plugin(CodingGuidance, {});
  ctx.plugin(FileReceipts);
  ctx.plugin(Persona, { ...persona, database: persona.database ?? paths.identity, healthReader,
    media: persona.media === false ? false : { ...persona.media, root: persona.media?.root ?? paths.media } });
}
