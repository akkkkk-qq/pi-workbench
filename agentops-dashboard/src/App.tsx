import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FullDashboardPayload, RangeKey } from './types'
import { sliceData, modelRows, claudeModelRows, botRows, type ModelRowBase } from './derive'
import { compactNum, fullNum, money, pct, bytesish, shortDate } from './format'
import { StatTile } from './components/StatTile'
import { ChartCard } from './components/ChartCard'
import { DataTable, type Column } from './components/DataTable'
import { Recaps } from './components/Recaps'
import { OpsConsole } from './components/OpsConsole'
import { HUE } from './theme'
import {
  dailyTokensOption, dailyLiveTokensOption, dailyCacheRateOption, dailyCostOption, dailyTurnsOption,
  costBreakdownOption, modelTokensOption, modelCostOption, modelCacheRateOption,
  herdrCallsOption, herdrBotsOption, mem0Option,
  claudeTokensOption, claudeCacheRateOption, claudeTurnsOption,
} from './charts'

const RANGES: { key: RangeKey; label: string }[] = [
  { key: '7', label: '近 7 天' },
  { key: '30', label: '近 30 天' },
  { key: 'all', label: '全部' },
]

export default function App() {
  const [payload, setPayload] = useState<FullDashboardPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<'ops' | 'usage'>('ops')
  const [range, setRange] = useState<RangeKey>('all')

  const loadState = useCallback(async (force = false) => {
    try {
      const r = await fetch(`/api/state${force ? '?refresh=1' : ''}`, { cache: 'no-store' })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const json = (await r.json()) as FullDashboardPayload
      setPayload(json)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载失败')
    }
  }, [])

  useEffect(() => {
    void loadState(false)
  }, [loadState])

  // 当后台有正在执行的探索实验时，每 3 秒自动轮询一次进度。
  useEffect(() => {
    if (!payload?.ops.runningJob) return
    const timer = setInterval(() => {
      void loadState(true)
    }, 3000)
    return () => clearInterval(timer)
  }, [payload?.ops.runningJob, loadState])

  const data = payload?.usage ?? null
  const ops = payload?.ops ?? null
  const slice = useMemo(() => (data ? sliceData(data, range) : null), [data, range])
  const models = useMemo(() => (data ? modelRows(data) : []), [data])
  const cModels = useMemo(() => (data ? claudeModelRows(data) : []), [data])
  const bots = useMemo(() => (data ? botRows(data) : []), [data])

  if (error && !payload) {
    return (
      <main className="wrap">
        <p className="empty">加载本地数据失败：{error}</p>
      </main>
    )
  }
  if (!data || !ops || !slice) {
    return (
      <main className="wrap">
        <p className="empty">正在汇总本地会话、任务库与实验记录…</p>
      </main>
    )
  }

  const { pi, claude, herdr } = slice
  const rangeLabel = RANGES.find((r) => r.key === range)!.label
  const span = slice.dates.length > 0 ? `${slice.dates[0]} → ${slice.dates[slice.dates.length - 1]}` : '无数据'

  return (
    <main className="wrap">
      <header className="page-head">
        <div className="brand"><span className="brand-mark" aria-hidden="true">π</span><span>AgentOps</span></div>
        <nav className="main-nav" aria-label="主视图">
          <button aria-pressed={tab === "ops"} onClick={() => setTab("ops")}>控制台</button>
          <button aria-pressed={tab === "usage"} onClick={() => setTab("usage")}>用量与记忆</button>
        </nav>
        <div className="head-actions">
          <span className="last-refresh"><span className="state-dot" />{data.generatedAt.slice(5, 16)}</span>
          <button className="btn btn--sm" onClick={() => void loadState(true)}>刷新</button>
          <a className="btn btn--sm" href="http://127.0.0.1:5173/" target="_blank" rel="noreferrer">单条轨迹</a>
        </div>
      </header>
      {error && <p className="job-note job-note--error" role="status">刷新失败：{error}</p>}

      {tab === "ops" ? (
        <OpsConsole ops={ops} onRefresh={loadState} />
      ) : (
        <>
          <section className="usage-head">
            <div><h1>用量与记忆</h1><p>{span}</p></div>
            <div className="seg seg--lg" role="group" aria-label="时间范围">
              {RANGES.map(r => <button key={r.key} className={range === r.key ? "on" : ""} aria-pressed={range === r.key} onClick={() => setRange(r.key)}>{r.label}</button>)}
            </div>
          </section>
          {/* ---------- pi 总览 ---------- */}
          <h2 className="section-title">
            <span>Pi 主工作台用量 <span className="section-note">{rangeLabel}</span></span>
          </h2>
          <div className="tiles">
            <StatTile label="Token 总量" value={compactNum(pi.tokens)} sub={fullNum(pi.tokens)} accent={HUE.cache} />
            <StatTile label="成本" value={money(pi.cost)} sub={`${slice.dates.length} 个活跃日累计`} accent={HUE.cost} />
            <StatTile label="缓存命中率" value={pct(pi.cacheRate)} sub={`${compactNum(pi.cacheRead)} / ${compactNum(pi.cacheRead + pi.input)}`} accent={HUE.cache} />
            <StatTile label="缓存节省" value={money(pi.cacheSaving)} sub="按输入单价计费的差额" accent={HUE.output} hero />
            <StatTile label="助手调用轮次" value={fullNum(pi.turns)} sub={`≈ ${(pi.turns / Math.max(1, slice.dates.length)).toFixed(0)} 次/天`} accent={HUE.turns} />
            <StatTile label="真实会话数" value={fullNum(data.totals.pi.sessions)} sub="过滤临时测试目录后" />
          </div>

          {/* ---------- 记忆与任务执行 ---------- */}
          <h2 className="section-title">
            <span>长期记忆 &amp; 后台执行记录 <span className="section-note">{rangeLabel}</span></span>
          </h2>
          <div className="tiles">
            <StatTile label="mem0 向量条目" value={fullNum(data.totals.mem0.entries)} sub="本地 Qdrant 库" accent={HUE.output} />
            <StatTile label="memory.md 行数" value={fullNum(data.totals.memoryMd.lines)} sub={bytesish(data.totals.memoryMd.chars)} />
            <StatTile label="后台运行总次数" value={fullNum(herdr.calls || data.totals.herdr.sessions)} sub="delivery_runs 累计" accent={HUE.cache} />
            <StatTile
              label="中断/阻塞运行占比"
              value={pct(data.totals.herdr.errorRate, 1)}
              sub={`${fullNum(data.totals.herdr.errors)} 次中断或阻塞`}
              accent={data.totals.herdr.errors > 0 ? HUE.errors : undefined}
            />
          </div>

          {/* ---------- 每日趋势 ---------- */}
          <h2 className="section-title">
            <span>每日趋势 <span className="section-note">{rangeLabel}</span></span>
          </h2>
          <div className="grid">
            <ChartCard
              title="每日 Token 用量"
              hint="按类型堆叠 · 可缩放"
              span="full"
              height={320}
              hasData={slice.dates.length > 0}
              option={dailyTokensOption(slice)}
              table={
                <DataTable
                  rows={slice.dates.map((d, i) => ({ d, ...slice.daily[i] }))}
                  columns={[
                    { key: 'd', label: '日期', align: 'left', render: (r) => r.d },
                    { key: 'cacheRead', label: '缓存读取', render: (r) => fullNum(r.cacheRead) },
                    { key: 'input', label: '输入', render: (r) => fullNum(r.input) },
                    { key: 'output', label: '输出', render: (r) => fullNum(r.output) },
                    { key: 'reasoning', label: '推理', render: (r) => fullNum(r.reasoning) },
                    { key: 'tokens', label: '合计', render: (r) => fullNum(r.tokens) },
                  ] as Column<{ d: string } & (typeof slice.daily)[number]>[]}
                />
              }
            />

            <ChartCard
              title="每日非缓存 Token"
              hint="按完整单价计费的部分"
              span="full"
              hasData={slice.dates.length > 0}
              option={dailyLiveTokensOption(slice)}
              table={
                <DataTable
                  rows={slice.dates.map((d, i) => ({ d, ...slice.daily[i] }))}
                  columns={[
                    { key: 'd', label: '日期', align: 'left', render: (r) => r.d },
                    { key: 'input', label: '输入', render: (r) => fullNum(r.input) },
                    { key: 'output', label: '输出', render: (r) => fullNum(r.output) },
                    { key: 'reasoning', label: '推理', render: (r) => fullNum(r.reasoning) },
                  ] as Column<{ d: string } & (typeof slice.daily)[number]>[]}
                />
              }
            />

            <ChartCard
              title="每日缓存命中率"
              hint="cacheRead / (cacheRead + input)"
              hasData={slice.dates.length > 0}
              option={dailyCacheRateOption(slice)}
              table={
                <DataTable
                  rows={slice.dates.map((d, i) => ({ d, rate: slice.daily[i].cacheRate }))}
                  columns={[
                    { key: 'd', label: '日期', align: 'left', render: (r) => r.d },
                    { key: 'rate', label: '命中率', render: (r) => pct(r.rate) },
                  ]}
                />
              }
            />

            <ChartCard
              title="每日成本"
              hint="按计费类型堆叠"
              hasData={slice.dates.length > 0}
              option={dailyCostOption(slice)}
              table={
                <DataTable
                  rows={slice.dates.map((d, i) => ({ d, ...slice.daily[i] }))}
                  columns={[
                    { key: 'd', label: '日期', align: 'left', render: (r) => r.d },
                    { key: 'costCache', label: '缓存读取', render: (r) => money(r.costCache) },
                    { key: 'costIn', label: '输入', render: (r) => money(r.costIn) },
                    { key: 'costOut', label: '输出', render: (r) => money(r.costOut) },
                    { key: 'cost', label: '合计', render: (r) => money(r.cost) },
                  ] as Column<{ d: string } & (typeof slice.daily)[number]>[]}
                />
              }
            />

            <ChartCard
              title="每日助手调用轮次"
              hasData={slice.dates.length > 0}
              option={dailyTurnsOption(slice)}
              table={
                <DataTable
                  rows={slice.dates.map((d, i) => ({ d, turns: slice.daily[i].turns }))}
                  columns={[
                    { key: 'd', label: '日期', align: 'left', render: (r) => r.d },
                    { key: 'turns', label: '轮次', render: (r) => fullNum(r.turns) },
                  ]}
                />
              }
            />

            <ChartCard
              title="成本构成"
              hint={`${rangeLabel}合计 ${money(pi.cost)}`}
              hasData={pi.cost > 0}
              option={costBreakdownOption(pi)}
              table={
                <DataTable
                  rows={[
                    { k: '缓存读取', v: pi.costCache },
                    { k: '输入', v: pi.costIn },
                    { k: '输出', v: pi.costOut },
                    { k: '合计', v: pi.cost },
                  ]}
                  columns={[
                    { key: 'k', label: '类型', align: 'left', render: (r) => r.k },
                    { key: 'v', label: '成本', render: (r) => money(r.v) },
                    { key: 'p', label: '占比', render: (r) => pct(pi.cost > 0 ? (r.v / pi.cost) * 100 : 0) },
                  ]}
                />
              }
            />
          </div>

          {slice.claudeDates.length > 0 && (
            <>
              <h2 className="section-title">
                <span>Claude Code 本地用量 <span className="section-note">{rangeLabel} · 共 {fullNum(claude.turns)} 轮</span></span>
              </h2>
              <div className="grid grid--2">
                <ChartCard
                  title="Claude 每日 Token"
                  span="full"
                  height={300}
                  hasData={slice.claudeDates.length > 0}
                  option={claudeTokensOption(slice)}
                  table={
                    <DataTable
                      rows={slice.claudeDates.map((d, i) => ({ d, ...slice.claudeDaily[i] }))}
                      columns={[
                        { key: 'd', label: '日期', align: 'left', render: (r) => r.d },
                        { key: 'tokens', label: '合计', render: (r) => fullNum(r.tokens) },
                        { key: 'turns', label: '轮次', render: (r) => fullNum(r.turns) },
                      ] as Column<{ d: string } & (typeof slice.claudeDaily)[number]>[]}
                    />
                  }
                />
                <ChartCard
                  title="Claude 每日缓存命中率"
                  hasData={slice.claudeDates.length > 0}
                  option={claudeCacheRateOption(slice)}
                  table={
                    <DataTable
                      rows={slice.claudeDates.map((d, i) => ({ d, rate: slice.claudeDaily[i].cacheRate }))}
                      columns={[
                        { key: 'd', label: '日期', align: 'left', render: (r) => r.d },
                        { key: 'rate', label: '命中率', render: (r) => pct(r.rate) },
                      ]}
                    />
                  }
                />
                <ChartCard
                  title="Claude 每日轮次"
                  hasData={slice.claudeDates.length > 0}
                  option={claudeTurnsOption(slice)}
                  table={
                    <DataTable
                      rows={slice.claudeDates.map((d, i) => ({ d, turns: slice.claudeDaily[i].turns }))}
                      columns={[
                        { key: 'd', label: '日期', align: 'left', render: (r) => r.d },
                        { key: 'turns', label: '轮次', render: (r) => fullNum(r.turns) },
                      ]}
                    />
                  }
                />
              </div>
            </>
          )}

          {/* ---------- 模型分布 ---------- */}
          <h2 className="section-title">
            <span>模型分布 <span className="section-note">全部历史汇总</span></span>
          </h2>
          <div className="grid grid--2">
            <ChartCard
              title="Pi · 各模型 Token"
              hasData={models.length > 0}
              height={barHeight(models.length)}
              option={modelTokensOption(models)}
              table={<ModelTable rows={models} />}
            />
            <ChartCard
              title="Pi · 各模型缓存命中率"
              hasData={models.some((m) => m.tokens > 0)}
              height={barHeight(models.filter((m) => m.tokens > 0).length)}
              option={modelCacheRateOption(models)}
              table={<ModelTable rows={models} />}
            />
            <ChartCard
              title="Pi · 各模型成本"
              span="full"
              hasData={models.length > 0}
              height={barHeight(models.length)}
              option={modelCostOption(models)}
              table={<ModelTable rows={models} />}
            />
            {cModels.length > 0 && (
              <ChartCard
                title="Claude Code · 各模型 Token"
                span="full"
                hasData={cModels.length > 0}
                height={barHeight(cModels.length)}
                option={modelTokensOption(cModels)}
                table={<ModelTable rows={cModels} />}
              />
            )}
          </div>

          {/* ---------- 后台执行与记忆明细 ---------- */}
          <h2 className="section-title">
            <span>后台运行 &amp; 记忆写入趋势 <span className="section-note">{rangeLabel}</span></span>
          </h2>
          <div className="grid grid--2">
            <ChartCard
              title="每日后台运行次数"
              hasData={slice.herdrDates.length > 0}
              option={herdrCallsOption(slice)}
              table={
                <DataTable
                  rows={slice.herdrDates.map((d, i) => ({ d, ...slice.herdrDaily[i] }))}
                  columns={[
                    { key: 'd', label: '日期', align: 'left', render: (r) => r.d },
                    { key: 'calls', label: '运行数', render: (r) => fullNum(r.calls) },
                    { key: 'errors', label: '中断/阻塞', render: (r) => fullNum(r.errors) },
                  ]}
                />
              }
            />
            <ChartCard
              title="各 Worker 运行分布"
              hasData={bots.length > 0}
              height={barHeight(bots.length)}
              option={herdrBotsOption(bots)}
              table={
                <DataTable
                  rows={bots}
                  columns={[
                    { key: 'name', label: 'Worker', align: 'left', render: (r) => r.name },
                    { key: 'calls', label: '运行数', render: (r) => fullNum(r.calls) },
                    { key: 'errors', label: '中断/阻塞', render: (r) => fullNum(r.errors) },
                  ]}
                />
              }
            />
          </div>

          {slice.mem0Dates.length > 0 && (
            <div style={{ marginTop: 14 }}>
              {slice.mem0Dates.length > 1 ? (
                <ChartCard
                  title="mem0 每日写入条数"
                  span="full"
                  hasData
                  option={mem0Option(slice)}
                  table={
                    <DataTable
                      rows={slice.mem0Dates.map((d, i) => ({ d, n: slice.mem0Counts[i] }))}
                      columns={[
                        { key: 'd', label: '日期', align: 'left', render: (r) => `${r.d} (${shortDate(r.d)})` },
                        { key: 'n', label: '写入条数', render: (r) => fullNum(r.n) },
                      ]}
                    />
                  }
                />
              ) : (
                <section className="card card--full">
                  <header className="card-head">
                    <div>
                      <h3>mem0 写入记录</h3>
                    </div>
                  </header>
                  <DataTable
                    rows={slice.mem0Dates.map((d, i) => ({ d, n: slice.mem0Counts[i] }))}
                    columns={[
                      { key: 'd', label: '日期', align: 'left', render: (r) => `${r.d} (${shortDate(r.d)})` },
                      { key: 'n', label: '写入条数', render: (r) => fullNum(r.n) },
                    ]}
                  />
                </section>
              )}
            </div>
          )}

          {/* ---------- Recaps ---------- */}
          <h2 className="section-title">
            <span>会话阶段小结（Recap） <span className="section-note">{slice.recaps.length} 条</span></span>
          </h2>
          <section className="card card--full">
            <Recaps items={slice.recaps} />
          </section>
        </>
      )}


    </main>
  )
}

function barHeight(rows: number): number {
  return Math.max(180, Math.min(rows, 14) * 34 + 40)
}

function ModelTable({ rows }: { rows: (ModelRowBase & { cost?: number })[] }) {
  const priced = rows.some((r) => r.cost !== undefined)
  return (
    <DataTable
      rows={rows}
      columns={[
        { key: 'name', label: '模型', align: 'left', render: (r) => r.name },
        { key: 'tokens', label: 'Token', render: (r) => fullNum(r.tokens) },
        ...(priced ? [{ key: 'cost', label: '成本', render: (r: { cost?: number }) => money(r.cost ?? 0) }] : []),
        { key: 'calls', label: '调用', render: (r) => fullNum(r.calls) },
        { key: 'cacheRead', label: '缓存读取', render: (r) => fullNum(r.cacheRead) },
        { key: 'input', label: '输入', render: (r) => fullNum(r.input) },
        { key: 'cacheRate', label: '命中率', render: (r) => (r.tokens > 0 ? pct(r.cacheRate) : '—') },
      ]}
    />
  )
}
