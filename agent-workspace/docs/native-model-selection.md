# Pi 原生模型选择（Windows 本地适配）

本次收敛参考 Joye 公开仓库的两个边界：[Pi 默认设置](https://github.com/joyehuang/pi-agent-config/blob/580b6df0b2e7ae494314a3eb4c6a5340d21495f7/settings.example.json)管理默认模型，[任务协议](https://github.com/joyehuang/pi-agent-config/blob/580b6df0b2e7ae494314a3eb4c6a5340d21495f7/scripts/task_protocol.py#L291-L304)执行调用方的完整命令。公开仓库是部分模板与扩展，不能据此断言作者完整产品的角色选模方式。本地保留 Windows 启动、交付、独立验收与收据实现。

## 配置与使用

- 接入：继续使用唯一 agent 目录的 `models.json` 和 Pi provider 机制。现有 Magpie 配置及凭据来源不变。
- 默认：`.pi-agent-joye/settings.json` 的 `defaultProvider`、`defaultModel`、`defaultThinkingLevel`。主 Pi 沿用原生模型选择；有限 Worker 每次新进程启动时读取原生设置。
- 覆盖：Pi 启动命令可指定 `--model provider/model`，也可加 `--thinking high` 等原生参数。无需另设角色配置。
- 上下文：由被选模型的定义决定；已有某个模型的 256K 配置不自动应用到其他模型。

例如，单独启动一次使用指定模型的辅助 Pi：

```powershell
./run-pi.ps1 -Interactive --model magpie/commandcode-plan/deepseek/deepseek-v4-pro
```

该命令创建辅助会话，不等同于创建有限交付目标。正式有限目标默认使用 Pi 默认模型，目前没有单目标选模工具参数；内部调用方可给 EvidenceRunner 显式模型，或提供完整命令。不能声称已经提供角色模型管理界面。

默认不传 `--model`，由 Pi 处理全局与任务目录可信项目设置的优先级、每模型思考强度和认证。主会话仅在内存中的选择不等同于磁盘默认值。`/doctor` 显示全局默认作为配置线索，不把它当成请求实际选模、认证通过或额度可用的证据。有限 Worker 保留 `--no-extensions` 隔离；需要依赖 provider 扩展的模型应另外核对其加载方式，当前 Magpie 通过 `models.json` 接入。

## 停用旧配置与激活

移除 `config/workbench.json.workerModel`，Launcher 不再注入 `PI_AGENT_RUNNER_MODEL`，EvidenceRunner 不再读取该环境变量或 `runner-model.json`。旧备用文件保留，不参与选模。浏览器模型验证脚本同样使用原生默认，可用显式 `-Model` 覆盖。

`request.json` 继续保存不可覆盖的真实命令和 argv；未显式指定模型时，不编造其实际模型字段。既有任务、历史收据、会话、记忆和模型配置均不迁移。新代码需等当前任务空闲后重载工作台扩展；下次正常启动加载新的 Launcher 配置。本次不自动中断正在执行的任务。

文件级备份：`.runtime/native-model-selection-20261017-232346/`，包含修改前的源文件与工作台配置。它只用于逐文件回退本次改动，不是整个运行目录的还原点。

## 验证入口

```powershell
# 在 agent-workspace 中，隔离配置与数据库
npm run check
$env:WORK_PI_REAL_TEST='1'
node --import tsx --import ./tests/helpers/isolated-environment.mjs --test tests/worker-model-real.test.ts

# 在根目录，临时工作台和模拟 Node 进程
powershell.exe -NoProfile -ExecutionPolicy Bypass -File launcher/test-bootstrap.ps1
```

真实 Pi 选模测试使用现有单运行时与本机模拟模型服务，覆盖默认模型、显式命令覆盖、下次启动读取更新后的默认值、原生 high 思考强度、旧子模型配置不生效。它不证明 Magpie 外部请求、真实 Telegram 投递或生产任务端到端成功。

2026-10-17 实测：`npm run check` 类型检查通过，588 项中 584 通过、4 跳过；真实 Pi 选模及相关测试单独显式运行，19/19 通过；Windows Bootstrap 隔离验证通过，浏览器模型验证脚本语法检查通过。完整检查日志为 `agent-workspace/.check-native-model-d-temp.log`。

前两次完整检查使用 C 盘临时目录，出现收据缺失及 `database or disk is full`，现场观察 C 盘空闲为 0 字节。后续仅在测试进程中将 `TEMP`、`TMP` 指向上述备份目录的 `test-temp/` 后完整检查通过，未修改系统临时目录或交付监督器。2026-10-17 验证结束时主 Pi 尚未重启，后续激活记录如下。

## 2026-10-18 激活与真实调用

现场发现主 Pi 已停止、Magpie 的本地 3425 端口未监听。未启动代理时，真实 Pi 探测在 90 秒边界停止，没有得到成功模型响应；这不构成模型思考耗时的证据。实际程序位于 `D:/新建文件夹/OneDrive/桌面/magpie-windows-amd64.exe`，代理启动后端口正常监听。Windows 应用清单曾报告旧路径，但读取现有快捷方式时已经能解析到实际路径，本次未改写快捷方式。

代理就绪后，使用唯一运行时、唯一 agent 目录、`--no-session --no-extensions` 与空工具集进行一次简短真实请求，没有传 `--model`。响应的 provider/model 与 Pi 默认一致：`magpie/commandcode-plan/deepseek/deepseek-v4-flash`，原生思考强度配置为 high；返回指定标记、无工具调用、进程退出码 0，启动至退出用时 3726ms。这只是该次简短请求的耗时，不是完整主 Agent 回合或复杂任务基准。

启动主工作台另发现 `agent-workspace/node_modules` 为空，启动报缺少 `@llblab/pi-telegram/commands`。按既有锁文件执行 `npm ci --ignore-scripts --no-audit --no-fund`，缓存放在工作区 `.npm-cache`；恢复 273 个包，`package.json` 与 `package-lock.json` 的 SHA-256 均与恢复前相同。没有升级生产运行时。

主 Pi 已通过既有 `run-pi-joye.ps1 --session <原会话精确文件>` 在本次 Codex 终端启动，复用已有 Herdr server。新进程的就绪回执与监督器身份通过 Windows PowerShell 5 启动管理入口核对，状态为 `running/extension_ready/idle`，原会话 ID 与活动叶节点保持一致。Telegram 界面显示 connected，扩展报告 owner held；本次没有额外发送 Telegram 测试消息，真实手机收发与业务投递不据此视为验收完成。

恢复依赖后重新执行 `npm run check`：584 通过、4 跳过、0 失败；读取当前 EvidenceRunner 源码的独立进程也确认旧模型环境变量不参与选模，默认 argv 不含 `--model`。诊断与回执位于 `.runtime/native-model-selection-20261018/`：`summary.json` 为成功真实调用，`offline-summary.json` 为代理离线探测，`activation.json` 为主实例与会话恢复观察，`check.log` 为本轮完整检查。日志含本地诊断数据，分享前按需审查。
