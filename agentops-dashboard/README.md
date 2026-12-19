# AgentOps 控制台 & 全局数据大盘

独立的本地可视化控制台与全局数据大盘（默认端口 `5174`，与 `trajectory-panel` 单条轨迹面板 `5173` 独立运行、一键互跳）。

## 功能

1. **🛠️ AgentOps 控制台（可看可操作）**
   - **线上未完结目标与卡点直断**：只读关联 `.pi-agent-joye/agent-workspace.db` 与运行目录，诊断主验收待提交、已验收待送达、回执未知、收据缺失待对账、人工阻塞等卡点，支持一键记入取证候选。
   - **五套评测成绩单 & 待修错题本**：展示 44 道评测题基线与最新跑分，列出全部实操失败与线上异常候选，每行支持点击「⚡ 跑实验」直接针对该题启动对照实验。
   - **对照实验与药方审批台**：展示目标题与反向防退步题的原方案 vs 新提示词对比、工具链与盲评意见，支持在网页上直接输入备注点「✅ 采纳提案 / ❌ 退回提案」、「🛡️ 离线验签回放」及打开可交互原型沙盒。

2. **📊 用量与记忆大盘**
   - 实时汇总本地 `.pi-agent-joye/sessions/`、Claude Code 会话、`mem0` 向量库、`memory.md`、`recaps` 与 `delivery_runs`，展示每日 Token、非缓存计费量、缓存命中率、缓存节省金额、模型分布与阶段 Recap（图表部分改编自 `joyehuang/memory-dashboard`，MIT 许可）。

## 启动

```powershell
cd d:\Game\work-pi\agentops-dashboard
npm install
npm run dev
# 浏览器访问 http://127.0.0.1:5174/
```

或直接双击根目录 `打开AgentOps看板.cmd` 同时启动全局大盘（`5174`）与单条轨迹面板（`5173`）。
