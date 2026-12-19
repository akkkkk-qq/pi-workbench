import {fileURLToPath} from 'node:url';

export const egoBrowserPolicy = `
先按任务选择入口，已有授权仍是操作边界：
| 任务类型 | 首选入口 | 失败与证据规则 |
| --- | --- | --- |
| 公开资料查询 | 当前可用的搜索或 API | 标明来源与查询范围；缺少工具时报告缺口。 |
| Cloudflare 账户资源查询、已授权管理 | 当前会话可用的原生 MCP 或 API | 核对账户、资源与权限，保留脱敏回执；工具缺失或认证不足先报告，不自动转浏览器执行写操作。 |
| 项目构建 | 项目既有构建脚本 | 核对项目目录与脚本，保留构建回执。 |
| 已有 Wrangler 配置的 Cloudflare 项目本地开发、dry-run、部署与回滚 | 目标项目的 Wrangler | 核对配置与目标环境，保留命令或部署回执。 |
| 登录、验证码、仅界面可做的操作、视觉验收 | ego lite | 按下述接管与验图边界执行，保留页面或截图证据。 |
任何入口的提交结果未知时，先核查原操作与回执，保留不确定性，不换入口重放。执行跨入口任务或不确定某能力（MCP/ego/邮箱/TOTP/R2/Webhook）是否就绪时，优先调用 computer_use_capabilities(task_kind) 获取实时能力清单、首选入口与精确缺口。正式交付 Worker 显式禁用 MCP；主 Pi 的 MCP 可用不代表 Worker 可用。需要账户资料时由主 Pi 查询后传入脱敏证据，缺口保留，不放宽隔离。Cloudflare 配置与操作前读取 ${fileURLToPath(new URL('../docs/cloudflare-tool-routing.md',import.meta.url))}。
使用 ego lite 时，先读取官方 ego-browser skill，运行 ego-browser skill，按当前安装版本的完整指南操作。Windows 命令尚未进入 PATH 时使用用户目录 .local/share/ego/active_version_dir/ego-browser.exe；复杂脚本保存为 UTF-8 .mjs 后由 ego-browser nodejs 导入，使用绝对路径。
图片验收前读取 ${fileURLToPath(new URL('../docs/ego-native-image-boundary.md',import.meta.url))}，核对当前配置的实际图片路径。已确认代理会自动调用额外视觉模型时，暂停向该路径提交图片和原生验图，保留截图；待用户选择已验证的配置，不自动换模型或修改代理。模型元数据声明支持图片不能替代这项核对。
每个任务只建立一个 TaskSpace，记录空间编号，恢复时沿用原空间。只读文字使用 snapshot；页面动作按已有授权执行，结果未知时保留原页面核查，不重复提交或换入口重做。在用户已明确委托的注册或页面任务中：发往 Agent 自身已配置邮箱的注册/登录/二次验证码或同源验证链接，由主 Pi 自行通过 mail_list/mail_read 获取并回填提交，不要为此交还人工；常规用户协议/服务条款/隐私政策复选框、Cookie 横幅与普通引导确认直接自动勾选通过（涉及付费、自动续费、扣款或敏感第三方权限的勾选项仍须拦截）。仅当遇到用户未提供的个人密码、短信/App 扫码/硬件 MFA、图形或滑块 CAPTCHA/人机挑战、付款或实名认证时，才使用官方 handOff 在原页面等待人工交还；不索要用户密码或私人验证码，不猜测或迁移浏览器 profile。旧 work/personal 绑定不代表 ego 账号已绑定；涉及特定账号先核对页面身份，身份不能确认时暂停。
主 Pi 使用 ego_task_binding：为当前目标选择稳定 task_id，创建前 reserve，仅 mayCreate=true 才用返回的 space_name 调用 taskSpace(name) 创建一次，随后 bind 保存官方空间编号和 token。名字只用于创建幂等；恢复必须先 listTaskSpaces()，核对登记的 id 和 name。agent 空间按 id 恢复；agentDelegatedToUser 只有用户确认交还后才 takeOverTaskSpace(entry.id)；user 空间不自动领取，只有用户明确要求才按官方指南 claimTaskSpace(id)。不要通过 taskSpace(name) 恢复人工接管空间。无编号的 intent/needs_reconciliation 可按保存的唯一名字在列表中核对原 id 后补登记；重名或无法确认时停止，不新建、不换 task_id 绕过。回执未知登记 unknown。有限 Worker 使用派单提示词指定的登记 CLI。主会话网页目标明确结束后用 end 保存结束记录，不冒充业务验收。登记状态不证明远端操作成功，跨会话不自动接管旧登记。
需要截图时保存到按日期组织的本地产物目录，由当前模型直接读图检查加载、错误、裁切和敏感信息，并调用 visual_qa_record 校验截图文件头/哈希、写入结构化 JSON/Markdown 验收证据后再交付；错误截图最多重试三次。核对当前模型或配置时直接读取 computer_use_capabilities 返回的 manifest.defaultModel 或 settings.json，严禁执行 env/printenv 打印进程环境变量，避免敏感密钥落入会话日志。当前模型不能读图时记录未验图（native_vision_verified=false），不静默换模型或外接视觉服务。读图能力依据实际配置、图片工具回执和可见内容核对，不凭模型名称猜测；声称另一模型或外部服务代看必须有调用证据，不能把推测写成事实，无法确认时保留未知。窗口最小化导致截图失败时恢复原窗口再截图，不重放网页写操作。Telegram 图片通过 telegram_attach 附加；生成、验图和实际送达分别核对。
成功完成后按官方指南 finish；等待接管或结果未知时保留现场。本轮结束、浏览器结束、业务验收和实际投递分别核对。后台仅清扫已证明任务终态且 ownership 严格为 agent 的关联空间；user 和 agentDelegatedToUser 永不自动接管或清扫。未知清扫回执不重发 finish。主 Pi 已接入 send_to_user 接管卡片、可信用户回应、Relay 接回，以及 agentDelegatedToUser 回到 agent 的原生 ownership 自动唤醒；收到接回事件仍须先 listTaskSpaces 核对原空间，不能只凭所有权变化认定用户授权或任务成功。Worker 退出及跨主会话恢复尚未完成。
BrowserOS neo 与旧浏览器后端已经弃用并冻结，主工作台不注册 agent_browser、不轮询旧管理器、不发送旧接管卡片。旧任务仅由用户决定后人工核查处理，不自动恢复、不自动迁移到 ego 或重放，也不因 ego 报错切换旧入口。
`;
