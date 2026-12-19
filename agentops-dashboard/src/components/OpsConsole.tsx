import { useState } from 'react'
import type { AgentOpsSnapshot, EvalSuiteSummary, OpsArmView, OpsExperimentItem } from '../types'
import { DataTable } from './DataTable'

interface Props {
  ops: AgentOpsSnapshot
  onRefresh: (force?: boolean) => Promise<void>
}

async function postAction<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`/api/actions/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AgentOps-Local': '1' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`)
  return data as T
}

const localTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

function formatTime(value: string) {
  const time = Date.parse(value)
  return Number.isFinite(time) ? localTime.format(time) : value
}

function caseLabel(id?: string) {
  return id?.replace(/^workbench\//, '') || '未选题'
}

function shortRunId(id: string) {
  return id.replace(/^ops-/, '').slice(0, 4)
}

function needsReview(exp: OpsExperimentItem) {
  return exp.state === 'awaiting_review' && !exp.decision
}

function ExperimentStatus({ exp }: { exp: OpsExperimentItem }) {
  if (exp.decision?.verdict === 'accept') return <span className="badge badge--ok">已采纳</span>
  if (exp.decision?.verdict === 'reject') return <span className="badge badge--critical">已退回</span>
  if (needsReview(exp)) return <span className="badge badge--warn">待审</span>
  return <span className="badge badge--muted">{exp.state === 'no_candidates' ? '无候选' : '未完成'}</span>
}

function VerdictTag({ exp }: { exp: OpsExperimentItem }) {
  if (exp.state !== 'awaiting_review') return null
  const label = exp.autoVerdict.level === 'gain' ? '提升' : exp.autoVerdict.level === 'regression' ? '退步' : '持平'
  return <span className={`verdict-tag verdict-tag--${exp.autoVerdict.level}`}>{label}</span>
}

export function OpsConsole({ ops, onRefresh }: Props) {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null)
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const experiments = [...ops.experiments].sort((a, b) => Number(needsReview(b)) - Number(needsReview(a)))
  const selected = experiments.find(exp => exp.id === selectedId) ?? experiments[0]
  const awaitingCount = experiments.filter(needsReview).length
  const attentionCount = ops.attentionGoals.filter(goal => goal.severity !== 'info').length
  const canExplore = !busy && !ops.runningJob

  const perform = async (action: () => Promise<string>) => {
    setBusy(true)
    setNotice(null)
    try {
      const text = await action()
      setNotice({ error: false, text })
      await onRefresh(true)
    } catch (error) {
      setNotice({ error: true, text: error instanceof Error ? error.message : '操作失败' })
    } finally {
      setBusy(false)
    }
  }

  const explore = (track: string, caseId?: string) => perform(async () => {
    await postAction('explore', { track, ...(caseId ? { caseId } : {}) })
    return '实验已启动，结果会自动刷新。'
  })

  const sample = () => perform(async () => {
    const { sampled } = await postAction<{ sampled: number }>('sample')
    return sampled ? `已新增 ${sampled} 条脱敏观察。` : '已扫描最近 100 个目标，未发现新的异常候选。'
  })

  const record = (goalId: string) => perform(async () => {
    await postAction('record-incident', { goalId })
    return '已将脱敏取证记录加入候选。'
  })

  const replay = (id: string) => perform(async () => {
    const { result } = await postAction<{ result: { checkedFiles: number; replayedAnswers: number } }>('replay', { id })
    return `回放通过。已核对 ${result.checkedFiles} 个文件和 ${result.replayedAnswers} 份评分。`
  })

  const review = (id: string, verdict: 'accept' | 'reject') => perform(async () => {
    await postAction('review', { id, verdict, note: notes[id]?.trim() })
    return verdict === 'accept' ? '已登记采纳决定。' : '已登记退回决定。'
  })

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setNotice({ error: false, text: '已复制候选规则。' })
    } catch {
      setNotice({ error: true, text: '复制失败，请选中规则文本后手动复制。' })
    }
  }

  return (
    <div className="ops-console">
      <section className="ops-summary" aria-labelledby="ops-heading">
        <div className="summary-header">
          <div><h1 id="ops-heading">运行与评测</h1><p>实验模型 <code>{ops.defaultModel}</code></p></div>
          <div className="summary-actions">
            <button className="btn btn--primary" disabled={!canExplore} onClick={() => void explore('workbench')}>选一题做实验</button>
            <button className="btn" disabled={!canExplore} onClick={() => void explore('delivery')}>探索固定题</button>
          </div>
        </div>
        <div className="summary-metrics">
          <a href="#experiments"><span>待审提案</span><strong>{awaitingCount}</strong></a>
          <a href="#candidates"><span>实验候选</span><strong>{ops.candidates.length}</strong></a>
          <a href="#delivery"><span>需关注目标</span><strong>{attentionCount}</strong></a>
        </div>
      </section>

      {ops.runningJob ? (
        <p className="job-note" role="status"><span className="state-dot" />实验运行中<span>{ops.runningJob.caseId ? caseLabel(ops.runningJob.caseId) : '正在自动选题'}</span></p>
      ) : ops.lastJob && !ops.lastJob.ok ? (
        <p className="job-note job-note--error" role="status">最近一次实验失败<span>{ops.lastJob.summary}</span></p>
      ) : null}

      {notice && (
        <div className={`message-toast${notice.error ? ' message-toast--error' : ''}`}>
          <span role={notice.error ? 'alert' : 'status'}>{notice.text}</span>
          <button className="btn btn--sm" onClick={() => setNotice(null)}>关闭</button>
        </div>
      )}

      <div className="ops-overview">
        <section className="card ops-panel" id="experiments" aria-labelledby="experiments-heading">
          <header className="ops-panel-head">
            <div><h2 id="experiments-heading">实验工作区</h2><p>{experiments.length} 份记录，{awaitingCount} 份待审</p></div>
          </header>
          {selected ? (
            <div className="experiment-workspace">
              <div className="experiment-queue" role="group" aria-label="选择实验">
                {experiments.map(exp => (
                  <button type="button" key={exp.id} className="experiment-tab" title={exp.id} aria-pressed={selected.id === exp.id} onClick={() => setSelectedId(exp.id)}>
                    <span className="experiment-tab-title"><span>{caseLabel(exp.plan?.caseId)}</span><code className="run-short">#{shortRunId(exp.id)}</code></span>
                    <span className="experiment-tab-meta"><time dateTime={exp.startedAt}>{formatTime(exp.startedAt)}</time><ExperimentStatus exp={exp} /><VerdictTag exp={exp} /></span>
                  </button>
                ))}
              </div>
              <ExperimentDetail
                key={selected.id}
                exp={selected}
                note={notes[selected.id] ?? ''}
                onNote={value => setNotes(previous => ({ ...previous, [selected.id]: value }))}
                busy={busy}
                onReplay={() => void replay(selected.id)}
                onReview={verdict => void review(selected.id, verdict)}
                onCopy={text => void copy(text)}
              />
            </div>
          ) : (
            <p className="empty">暂无实验。点击上方「选一题做实验」生成第一份对照记录。</p>
          )}
        </section>

        <section className="card ops-panel" aria-labelledby="scores-heading">
          <header className="ops-panel-head">
            <div><h2 id="scores-heading">评测成绩</h2><p>{ops.suites.length} 套评测，共 {ops.evalTotalCases} 题</p></div>
          </header>
          <ul className="score-list">
            {ops.suites.map(suite => <SuiteRow key={suite.suite} suite={suite} />)}
          </ul>
        </section>
      </div>

      <section className="card ops-panel ops-table" id="candidates" aria-labelledby="candidates-heading">
        <header className="ops-panel-head">
          <div><h2 id="candidates-heading">实验候选</h2><p>来自评测失败与任务异常观察</p></div>
          <button className="btn" disabled={busy} onClick={() => void sample()}>扫描任务库</button>
        </header>
        <DataTable rows={ops.candidates} empty="暂无候选。可以扫描任务库，或运行一次评测。" columns={[
          { key: 'caseId', label: '题号', align: 'left', nowrap: true, render: row => <code>{caseLabel(row.caseId)}</code> },
          { key: 'source', label: '来源', align: 'left', nowrap: true, render: row => <span className="badge badge--muted">{row.sourceLabel}</span> },
          { key: 'reason', label: '观察', align: 'left', render: row => row.reason },
          { key: 'count', label: '次数', nowrap: true, render: row => row.count },
          { key: 'action', label: '操作', nowrap: true, render: row => <button className="btn btn--sm" disabled={!canExplore} onClick={() => void explore(row.track, row.caseId)}>跑实验</button> },
        ]} />
      </section>

      <section className="card ops-panel ops-table" id="delivery" aria-labelledby="delivery-heading">
        <header className="ops-panel-head">
          <div><h2 id="delivery-heading">交付卡点</h2><p>已确认送达 {ops.deliveredGoals} 项，共登记 {ops.totalGoals} 项</p></div>
        </header>
        <DataTable rows={ops.attentionGoals} empty="当前没有待处理的交付目标。" columns={[
          { key: 'title', label: '目标', align: 'left', render: row => <div>{row.title}<code className="table-secondary">{row.goalIdShort}</code></div> },
          { key: 'bottleneck', label: '卡点', align: 'left', nowrap: true, render: row => <span className={`badge badge--${row.severity === 'info' ? 'muted' : row.severity}`}>{row.bottleneckLabel}</span> },
          { key: 'stage', label: '目标 / 运行阶段', align: 'left', nowrap: true, render: row => `${row.goalStage} / ${row.runStage}` },
          { key: 'receipt', label: '投递回执', nowrap: true, render: row => row.deliveryAttempts ? `${row.deliveryLatest}（${row.deliveryAttempts}次）` : '未发起' },
          { key: 'tools', label: 'Worker 工具', nowrap: true, render: row => row.toolsSummary ? `${row.toolsSummary.calls} 调用 / ${row.toolsSummary.errors} 错误` : `${row.eventsTotal} 事件` },
          { key: 'updated', label: '更新时间', nowrap: true, render: row => formatTime(row.updatedAt) },
          { key: 'action', label: '取证', nowrap: true, render: row => row.recordedAsIncident ? <span className="badge badge--ok">已登记</span> : <button className="btn btn--sm" disabled={busy} onClick={() => void record(row.goalId)}>记入候选</button> },
        ]} />
      </section>
    </div>
  )
}

function SuiteRow({ suite }: { suite: EvalSuiteSummary }) {
  const { passedCases, evaluatedCases, totalCases } = suite
  const issues = [suite.failedCases ? `${suite.failedCases} 未通过` : null, suite.errorCases ? `${suite.errorCases} 异常` : null, suite.reviewCases ? `${suite.reviewCases} 待判` : null].filter(Boolean)
  const meta = suite.source === 'baseline' ? '人工基线' : evaluatedCases === totalCases ? '最近完整运行' : '部分运行'
  return (
    <li className="score-row">
      <div className="score-name"><strong>{suite.label}</strong><span>{suite.note}</span></div>
      <div className="score-result">
        {passedCases === null ? <span className="badge badge--muted">暂无成绩</span> : (
          <><strong className="score-number" aria-label={`${evaluatedCases} 道已评测题中 ${passedCases} 道通过`}>{passedCases}<span> / {evaluatedCases}</span></strong>
          <span className="score-meta">{issues.length ? issues.join('，') : meta}</span></>
        )}
      </div>
      <div className="score-foot">
        <span>{evaluatedCases === totalCases ? `${totalCases} 题` : `已评 ${evaluatedCases} / ${totalCases} 题`}</span>
        {suite.lastRunAt && <time dateTime={suite.lastRunAt}>{formatTime(suite.lastRunAt)}</time>}
      </div>
    </li>
  )
}

function ExperimentDetail({ exp, note, onNote, busy, onReplay, onReview, onCopy }: {
  exp: OpsExperimentItem
  note: string
  onNote: (value: string) => void
  busy: boolean
  onReplay: () => void
  onReview: (verdict: 'accept' | 'reject') => void
  onCopy: (text: string) => void
}) {
  const plan = exp.plan
  const rounds = [...new Set(exp.arms.map(arm => arm.round))].sort((a, b) => a - b)
  return (
    <div className="experiment-detail">
      <h3>{caseLabel(plan?.caseId)} <code className="run-short">#{shortRunId(exp.id)}</code></h3>
      <div className={`experiment-verdict experiment-verdict--${exp.autoVerdict.level}`}>
        <strong>{exp.autoVerdict.title}</strong><p>{exp.autoVerdict.detail}</p>
      </div>
      <p className="experiment-budget">调用 {exp.calls}/{exp.maxCalls} 次<span>限时 {exp.seconds} 秒</span>{exp.maxTurns && <span>每题最多 {exp.maxTurns} 回合</span>}</p>
      {exp.stop && <p className="arm-fail">停止原因：{exp.stop}</p>}
      <details className="experiment-evidence">
        <summary>查看对照与证据</summary>
        <div className="evidence-body">
          {(plan?.rootCause || plan?.hypothesis || exp.recentFailure) && (
            <section className="evidence-block">
              <h4>问题与历史失败</h4>
              {plan?.rootCause && <p>{plan.rootCause}</p>}
              {plan?.hypothesis && <p>假设：{plan.hypothesis}</p>}
              {plan?.prediction && <p>预期：{plan.prediction}</p>}
              {exp.recentFailure && <><p>失败项：{exp.recentFailure.failedChecks.join('；')}</p>
                {exp.recentFailure.actions.length > 0 && <p>工具：{exp.recentFailure.actions.join(' → ')}</p>}
                {exp.recentFailure.answerPreview && <pre className="raw-pre">{exp.recentFailure.answerPreview}</pre>}</>}
            </section>
          )}
          {plan?.instruction && <section className="evidence-block evidence-rule">
            <div><h4>候选规则</h4><button className="btn btn--sm" onClick={() => onCopy(plan.instruction)}>复制规则</button></div>
            <p>{plan.instruction}</p>
          </section>}
          {rounds.map(round => <div className="evidence-round" key={round}>
            {[plan?.caseId, exp.guard].filter((id): id is string => Boolean(id)).map((id, index) => {
              const arms = exp.arms.filter(arm => arm.caseId === id && arm.round === round)
              const comparison = exp.comparisons.find(item => item.caseId === id && item.round === round)
              if (!arms.length && !comparison) return null
              return <section key={id} className="evidence-block">
                <h4>{index === 0 ? '目标题' : '交叉题'} <code>{caseLabel(id)}</code>{rounds.length > 1 && ` · 第 ${round} 轮`}</h4>
                <div className="diff-grid">{arms.map(arm => <ArmResult key={arm.call} arm={arm} />)}</div>
                {comparison && <p className="judge-note"><strong>独立盲评 · {({ trial: '候选优', control: '原方案优', tie: '平局', uncertain: '无法判断' })[comparison.winner]}</strong> {comparison.reason}</p>}
              </section>
            })}
          </div>)}
        </div>
      </details>
      <div className="experiment-actions">
        <button className="btn btn--sm" disabled={busy} onClick={onReplay}>离线回放</button>
        {exp.hasPrototype && <a className="btn btn--sm" href={`/api/prototype/${encodeURIComponent(exp.id)}`} target="_blank" rel="noreferrer">打开原型</a>}
      </div>
      {exp.decision ? <p className="decision-note"><strong>审批备注</strong> {exp.decision.note}</p> : needsReview(exp) && (
        <div className="review-form">
          <label htmlFor="review-note">审批理由</label>
          <input id="review-note" className="input-text" value={note} maxLength={500} placeholder="核对目标题、交叉题与证据后填写" onChange={event => onNote(event.target.value)} />
          <div className="experiment-actions">
            <button className="btn btn--primary btn--sm" disabled={busy || !note.trim()} onClick={() => onReview('accept')}>采纳提案</button>
            <button className="btn btn--sm" disabled={busy || !note.trim()} onClick={() => onReview('reject')}>退回提案</button>
          </div>
        </div>
      )}
    </div>
  )
}

function ArmResult({ arm }: { arm: OpsArmView }) {
  return <div className="arm-box">
    <div className="arm-box-head"><strong>{arm.arm === 'control' ? '原方案' : '候选方案'}</strong><span className={`badge badge--${arm.hardPass ? 'ok' : 'critical'}`}>{arm.hardPass ? '通过' : '未通过'}</span></div>
    {arm.failedChecks.length > 0 && <p className="arm-fail">{arm.failedChecks.join('；')}</p>}
    {arm.toolsUsed.length > 0 && <p className="arm-tools">{arm.toolsUsed.join(' → ')}</p>}
    <pre className="raw-pre">{arm.answer}</pre>
  </div>
}
