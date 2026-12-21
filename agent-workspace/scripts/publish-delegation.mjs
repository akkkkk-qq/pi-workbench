// Standalone publisher: helpers need Node only, not the coordinator's TypeScript loader.
import { readFileSync, mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, linkSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
const [draftPath, target, delegationId, runId] = process.argv.slice(2);
if (!draftPath || !target || !delegationId || !runId || !isAbsolute(target)) throw Error('Expected draft target delegationId runId');
const draft = JSON.parse(readFileSync(draftPath, 'utf8'));
if (!draft.summary?.trim() || !['completed','no-change-required','negative-finding','blocked'].includes(draft.outcome)) throw Error('Invalid summary/outcome');
const refs = paths => (paths ?? []).map(path => {
  if (!isAbsolute(path) || path === target || path === draftPath) throw Error('Expected absolute business artifact path');
  const bytes = readFileSync(path);
  return { path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
});
const artifacts = refs(draft.artifacts), sources = refs(draft.sources);
if (!artifacts.length && !sources.length) throw Error('Evidence file required');
const result = { schemaVersion: 1, delegationId, runId, resultVersion: 1,
  outcome: draft.outcome, summary: draft.summary, issues: draft.issues ?? [], artifacts, sources,
  checks: draft.checks ?? [], decisionsRequired: draft.decisionsRequired ?? [], publishedAt: new Date().toISOString() };
const canonical = v => v === null || typeof v !== 'object' ? JSON.stringify(v)
  : Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
const payload = canonical(result);
mkdirSync(dirname(target), {recursive: true});
const temp = `${target}.${randomUUID()}.tmp`;
const fd = openSync(temp, 'wx');
try { writeFileSync(fd, payload); fsyncSync(fd); } finally { closeSync(fd); }
try { linkSync(temp, target); } finally { unlinkSync(temp); }
console.log(JSON.stringify({path: target, sha256: createHash('sha256').update(payload).digest('hex')}));
