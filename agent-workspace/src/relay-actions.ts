import { existsSync, readFileSync, mkdirSync, writeFileSync, openSync, fsyncSync, closeSync, linkSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { hashText, readResult, resultHash, verifyArtifacts, type DelegationLedger } from './delegation.ts';
import type { RelayInbox, RelayEvent, RelayAction } from './relay-inbox.ts';

/** Local-only action; never marks a delivery goal accepted or sends an external message. */
export function executeReviewReport(inbox: RelayInbox, ledger: DelegationLedger, root: string,
  actionId: string, isValid: (event: RelayEvent) => boolean): RelayAction {
  return inbox.executeLocalAction(actionId, (action, event) => {
    if (action.kind !== 'review-report') throw Error('尚无此动作的执行器，不能声明完成');
    if (!isValid(event)) throw Error('任务或结果已经失效');
    const delegation = ledger.get(event.subject);
    if (!delegation.resultPath) throw Error('缺少结果路径');
    const result = readResult(delegation.resultPath);
    if (result.delegationId !== delegation.id || result.runId !== event.runId || `v${result.resultVersion}:${resultHash(result)}` !== event.revision) throw Error('结果版本或身份已变化');
    if (verifyArtifacts([...result.artifacts, ...result.sources]).length) throw Error('复核对象已经变化');
    const payload = action.payload as { summary?: string; evidence?: string };
    if (!payload.summary?.trim() || !payload.evidence?.trim()) throw Error('复核报告必须包含结论与依据');
    mkdirSync(root, {recursive: true});
    const path = join(root, `${hashText(action.actionId)}.json`);
    const body = JSON.stringify({ actionId: action.actionId, eventId: event.id, resultRevision: event.revision,
      summary: payload.summary, evidence: payload.evidence });
    // Publish only complete bytes. A crash after publication but before the SQLite commit
    // is recoverable because both the path and contents are deterministic.
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      const fd = openSync(temporary, 'wx');
      try { writeFileSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
      try { linkSync(temporary, path); }
      catch (error) { if (!existsSync(path) || readFileSync(path, 'utf8') !== body) throw error; }
    } finally { if (existsSync(temporary)) unlinkSync(temporary); }
    return JSON.stringify({path, sha256: hashText(body), kind: 'local-review-report'});
  });
}
