# 多任务承接与容量

本地 Windows 工作台适配 Joye 的多任务行为，继续以 delivery_goals、当前 run 和真实收据判定状态。

协调记录按 goal 保留范围与备注，独立 coordination_focus 只表示对话焦点。旧单活动关联自动保留。多个活动任务时，note/clear 必须传 goal_id；设置焦点不会取消或阻塞其他目标。原消息回复仍按持久交互绑定定位，旧会话批准不会自动迁入新会话。

startRun、独立验收和主验收领取在 SQLite 写事务中共用同一容量策略；running、verifying、needs_reconciliation、cancelling 默认均占用。租约过期不证明执行者退出。有限 pi-runner 的 needs_reconciliation 可在异步核实当前 run 的 Coder 进程（含历史 attempt）、监督器及其直接子进程均已停止且无执行租约后，持久化停止证明并释放全局名额。任务仍待核对，不自动成功或重跑；目录互斥仍保留。缺少身份、探针失败或进程未知时不释放，旧任务不补造身份。阶段文件或收据迟到变化使旧证明失效；证明只覆盖已记录进程及其直接子进程，不宣称覆盖已重挂的任意后代进程。容量表示协议阶段占位，并非存活 Herdr 进程总数。规范路径相同或父子重叠的目录禁止并行修改；Git 任务还受受管工作区隔离约束。

`config/workbench.json` 的 `execution.maxConcurrent` 为 1 至 16 的整数，省略 execution 时默认 2。主实例初始化时将配置写入共享数据库的单行 delivery_execution_policy，辅助连接只读取，不覆盖。每次事务内准入实时读共享行；降低上限不终止已有运行，已有占位高于上限时新增任务继续等待。修改文件后需在主 Pi 空闲时重载才能重新加载配置。

容量不足时原 planning/rework/executed 状态保留，在 delivery_execution_queue 保存原 goal/run、目录、超时及执行来源。后台阶段、有限执行、定时入口、返工、常驻 Herdr 入口均经过协议检查。常驻任务只对明确未发送的容量拒绝自动接续，并核对原 Agent 会话和实际 cwd；未知提交不重发。辅助实例不能新派单；Telegram /say、/to 使用统一登记入口，历史任务观察不变。

GoalMonitor 按持久创建顺序遍历 finite、background 与 herdr 等待项，同 tick 不再次处理已经尝试的后台等待项。有限任务的异步 dispatch 不阻塞监控直到验收完成。新的直接派单和其他进程仍可能先取得空位，因此不承诺全局严格 FIFO。错误项保存后不自动重试，原队列参数、未知结果和取消门禁不变。

主验收有名额才唤醒；领取时发生容量竞态，可信原 owner 可退回尚无处置动作的事件，本次等待不消耗故障重试预算。当前 run 和产物不会因等待改变。

排队恢复遇到目录身份失效、启动器不可用等异常时持久保存 error，停止自动重试，发一次持久通知。修复后再次调用原执行入口，保持相同 goal、目录及超时参数，才能显式接续。排队错误不能用来重派状态未知的已启动 Worker。

总览和“待你处理”显示待回复、待批准、已回答待接续、旧会话待核对和排队异常。会话变化时保留原记录，先核对旧 goal/run、执行者、Relay 所有权，再在当前会话发出新的明确请求；不把旧授权改绑。

增量表结构存在后，不应直接启动只认识旧单 anchor 约束的版本。回退先停止新并行接单，已启动任务继续按当前协议核对。源码检查与模拟传输通过不代表真实模型、Telegram 已端到端验证；激活需要主 Pi 空闲后重载。


主验收目标的普通新增要求通过 delivery_goal_amend 绑定明确 goal_id 和 expected_run_id。可信来源由前台主 Pi 当前真实 user entry.id 与 sessionId 取得，工具不接受自报 messageId。requirement 必须是本轮用户原文，允许短句和否定约束。内部后台回流、旧 run、取消中或终态明确拒绝；这类补充不授予启动、取消或对外操作权限。herdr_delegate_async 的 goal_id 仅为父目标关联，不能作为继续原任务的入口。

普通补充复用 background_information_answers，以来源身份幂等保存。规划阶段无 run 时同事务合并进原标准；执行中只保存，退出后由既有 prepare 入口合并，递增 standardsVersion 并失效旧 token。未合并要求会阻止新 run、主验收领取、直接提交与旧候选恢复，也不能通过升级验收策略跳过。字段回复继续原 UserInteractions 路径，不伪造 information 提问。补充不修改原 prompt 或产物；需要实现缺项时，仍由真实验收失败触发同目标有限返工。

隔离验证覆盖可配置容量、两数据库连接及独立 Node 进程竞争、降限保留旧占位、旧表并发迁移、混合来源队列、同用户消息补充重试及旧验收候选拦截。真实 Windows 模拟 worker 的不同 PID 可同时存活，后续目标等待首项真实退出后接续。模拟 Herdr 传输和本地有限 worker 不证明真实 Herdr、模型或 Telegram 端到端可用。
