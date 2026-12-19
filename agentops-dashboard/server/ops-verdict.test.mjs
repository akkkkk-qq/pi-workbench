import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { computeAutoVerdict, resolveDataRoot } from './api.mjs'

test('实验摘要核对所有轮次，交叉题退步覆盖目标题提升', () => {
  const arms = [
    ['target', 1, false, true], ['guard', 1, true, true],
    ['target', 2, true, true], ['guard', 2, true, false],
  ].flatMap(([caseId, round, control, trial]) => [
    { caseId, round, arm: 'control', hardPass: control, failedChecks: [] },
    { caseId, round, arm: 'trial', hardPass: trial, failedChecks: trial ? [] : ['检查失败'] },
  ])
  const verdict = evidence => computeAutoVerdict('awaiting_review', null, { caseId: 'target' }, 'guard', evidence, [])
  assert.equal(verdict(arms.slice(0, 4)).level, 'gain')
  assert.equal(verdict(arms).level, 'regression')
  assert.match(verdict(arms).detail, /交叉题第 2 轮/)
  assert.equal(verdict(arms.slice(0, -1)).level, 'incomplete')
})

test('运行数据目录解析支持环境变量覆盖与 git worktree 自动回退', t => {
  const root = mkdtempSync(join(tmpdir(), 'agentops-root-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const mainRepo = join(root, 'main-repo')
  const gitWorktreeMeta = join(mainRepo, '.git', 'worktrees', 'wt-ui')
  const worktreeDir = join(mainRepo, '.claude', 'worktrees', 'wt-ui')
  const customEnvDir = join(root, 'custom-root')

  mkdirSync(join(mainRepo, '.pi-agent-joye'), { recursive: true })
  mkdirSync(gitWorktreeMeta, { recursive: true })
  mkdirSync(worktreeDir, { recursive: true })
  mkdirSync(customEnvDir, { recursive: true })
  writeFileSync(join(worktreeDir, '.git'), `gitdir: ${gitWorktreeMeta}\n`)

  assert.equal(resolveDataRoot(worktreeDir, ''), mainRepo)
  assert.equal(resolveDataRoot(worktreeDir, customEnvDir), customEnvDir)

  mkdirSync(join(worktreeDir, '.pi-agent-joye'), { recursive: true })
  writeFileSync(join(worktreeDir, '.pi-agent-joye', 'agent-workspace.db'), '')
  assert.equal(resolveDataRoot(worktreeDir, ''), worktreeDir)
})
