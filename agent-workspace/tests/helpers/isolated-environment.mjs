import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Must run before index.ts captures PI_CODING_AGENT_DIR at module initialization.
// A fresh directory also prevents fallback to on-disk DPAPI credentials.
const root = mkdtempSync(join(tmpdir(), 'work-pi-tests-'));
// 用户主目录可能本身是仓库；临时夹具不得向上发现真实用户仓库。
process.env.GIT_CEILING_DIRECTORIES = tmpdir();
for (const key of Object.keys(process.env)) {
  if (/^(PI_AGENT_|QQ_MAIL_)/i.test(key) || key.toUpperCase() === 'PI_CODING_AGENT_DIR') {
    delete process.env[key];
  }
}
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_AGENT_WORKSPACE_ROLE = 'interactive';
// 普通测试显式使用隔离宿主，不受生产默认值或父 Herdr 环境影响。
process.env.PI_AGENT_RUNNER_HOST = 'detached';
process.env.PI_AGENT_WORKSPACE_DB = join(root, 'workspace.db');
process.env.PI_AGENT_DELIVERY_DB = join(root, 'delivery.db');
process.env.PI_AGENT_MAIL_DB = join(root, 'mail.db');
process.env.QQ_MAIL_CREDENTIAL_FILE = join(root, 'absent-credential.json');
