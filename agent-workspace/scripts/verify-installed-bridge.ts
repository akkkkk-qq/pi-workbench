// Exercise the installed output projector with an in-memory transport; no bridge or network starts.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve('../.pi-agent-joye/npm/node_modules/@llblab/pi-telegram');
const { createTelegramAssistantOutputRuntime } = await import(pathToFileURL(resolve(root, 'lib/activity.ts')).href);
const attempts: string[] = [];
const runtime = createTelegramAssistantOutputRuntime({
  canDeliver: () => true,
  send: async (event: {source: string}) => { attempts.push(event.source); },
});
runtime.start();
for (const source of ['local', 'autonomous', 'unknown']) runtime.accept({
  activityId: `isolated-${source}`, sequence: 1, source, timestamp: Date.now(),
  type: 'assistant-segment', contentIndex: 0, text: 'synthetic internal output', placement: 'final',
});
await runtime.waitForIdle();
runtime.stop();
const evidence = {
  version: JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version,
  loadedModule: resolve(root, 'lib/activity.ts'),
  syntheticInput: true, transport: 'in-memory callback; no external messages', attempts,
  internalSilenceGate: attempts.length ? 'NOT PASSED: internal-compatible sources reach send callback' : 'no send observed',
  boundary: 'Installed output projection only; not a complete Pi/Telegram session or physical delivery test',
};
writeFileSync(resolve('../tmp/relay-takeover-check/installed-bridge-gate.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify(evidence));
