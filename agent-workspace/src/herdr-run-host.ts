import { existsSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { systemRunner, type CommandRunner } from './herdr.ts';

/** Herdr hosts the existing finite supervisor; pane state is never a result receipt. */
export async function launchInHerdr(input: { dir: string; cwd: string; taskId: string; runId: string; phase: string },
  runner: CommandRunner = systemRunner): Promise<void> {
  const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object'
    ? value as Record<string, unknown> : {};
  const json = (stdout: string): Record<string, unknown> => {
    for (const line of stdout.trim().split(/\r?\n/u).reverse()) {
      try { return record(JSON.parse(line)); } catch { /* launcher banners precede CLI JSON */ }
    }
    throw Error('Herdr did not return a JSON receipt; launch outcome requires reconciliation');
  };
  // Exclusive intent prevents a lost CLI response from silently creating a second workspace.
  writeFileSync(join(input.dir, 'herdr-intent.json'), JSON.stringify(input), { flag: 'wx' });
  const args = ['workspace', 'create', '--cwd', input.cwd, '--label',
    `goal-${input.taskId.slice(0, 8)}-${input.runId.slice(0, 8)}-${input.phase}`, '--no-focus',
    '--env', 'PI_AGENT_WORKSPACE_ROLE=worker'];
  if (process.env.PI_CODING_AGENT_DIR) args.push('--env', `PI_CODING_AGENT_DIR=${process.env.PI_CODING_AGENT_DIR}`);
  const created = record(json((await runner.run('herdr', args, 30_000)).stdout).result);
  const workspace = record(created.workspace);
  const workspaceId = workspace.workspace_id ?? created.workspace_id;
  if (typeof workspaceId !== 'string' || !/^w[a-zA-Z0-9]+$/u.test(workspaceId)) {
    throw Error('Herdr workspace identity missing; do not retry automatically');
  }
  writeFileSync(join(input.dir, 'herdr-workspace.json'), JSON.stringify({ ...input, workspaceId }), { flag: 'wx' });
  const listed = record(json((await runner.run('herdr', ['pane', 'list', '--workspace', workspaceId], 15_000)).stdout).result);
  const panes = listed.panes;
  const paneId = Array.isArray(panes) && panes.length === 1 ? record(panes[0]).pane_id : undefined;
  if (typeof paneId !== 'string' || !/^w[a-zA-Z0-9]+:p[a-zA-Z0-9]+$/u.test(paneId) || !paneId.startsWith(`${workspaceId}:p`)) {
    throw Error('Herdr workspace did not contain exactly one owned pane; launch not attempted');
  }
  writeFileSync(join(input.dir, 'herdr-host.json'), JSON.stringify({ ...input, workspaceId, paneId }), { flag: 'wx' });
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  const bootstrap = agentDir && basename(agentDir) === '.pi-agent-joye'
    ? join(dirname(agentDir), 'launcher', 'common.ps1') : undefined;
  // Reload the existing local configuration in the pane, rather than putting credentials in
  // CLI arguments or request.json. Ad-hoc isolated agent directories keep their own settings.
  const initialize = bootstrap && existsSync(bootstrap)
    ? `. ${quote(bootstrap)}; Initialize-WorkbenchEnvironment; $env:PI_AGENT_WORKSPACE_ROLE='worker'; ` : '';
  const script = `$ErrorActionPreference='Stop'; ${initialize}& ${quote(process.execPath)} ${quote(fileURLToPath(new URL('./herdr-run-host.mjs', import.meta.url)))} ${quote(input.dir)}; exit $LASTEXITCODE`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  // No shell interpolation of task text, paths, credentials or model arguments.
  await runner.run('herdr', ['pane', 'run', paneId, 'powershell.exe', '-NoProfile', '-EncodedCommand', encoded], 30_000);
}
