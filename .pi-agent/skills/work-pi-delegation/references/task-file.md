# 任务文件

仅在当前会话已注册 `delivery_task_dispatch` 时使用。该工具参数为 `task_file`（UTF-8 JSON 文件的绝对路径）；字段以当前工具及任务文件校验器为准。

## 完整示例

以下示例用于说明结构。执行前替换示例 ID、项目目录、任务内容和验收标准，不直接派发示例任务。

```json
{
  "task_id": "project-startup-guide-001",
  "title": "整理项目启动指南",
  "instruction": "阅读项目 README、启动脚本与依赖配置，整理一份手机可读的 report.html，说明 Windows 启动步骤、前置条件和已知限制。只读取源码并生成报告，不修改业务代码，不启动生产服务，不公开上传。每项事实注明仓库内来源；未实际运行的命令标为未验证。将最终 report.html 列为本轮产物。",
  "workspace": "D:/projects/example-app",
  "acceptance": [
    {
      "text": "报告包含 Windows 启动步骤、前置条件和已知限制，关键事实可定位到源码或配置。",
      "method": "读取最终 HTML，逐项对照本轮工作区的 README、启动脚本和依赖配置；确认未把静态检查描述为实机运行。"
    },
    {
      "text": "report.html 在 375px 视口可读，整页没有横向溢出。",
      "method": "在浏览器以 375px 视口打开本轮 HTML，检查正文和表格；宽表在自己的容器内横向滚动。"
    }
  ],
  "review_strategy": "main-pi-review",
  "max_reworks": 2,
  "timeout_seconds": 900,
  "delivery_file_name": "report.html"
}
```

将任务 JSON 保存到项目工作树之外的本次任务目录，避免任务说明文件本身使源项目出现未提交改动，再调用工具：

```json
{
  "task_file": "D:/task-specs/project-startup-guide-001.json"
}
```

示例未登记页面渠道，沿运行时已有附件交付协议处理。需要 HTTPS 页面链接时，在派发前确认内容可公开且 `reports` 渠道已配置、已授权：删除示例任务说明中的“不公开上传”，并向完整任务 JSON 加入以下字段。私密报告只填写实际已授权的私密目的地，不猜测渠道名称。

```json
{
  "page_delivery": {
    "destination": "reports",
    "visibility": "public"
  }
}
```

## 字段要点

- `task_id`：同一次委托保持稳定。只含字母、数字、横线和下划线，1–100 位。相同 ID、相同内容用于幂等识别；同 ID 改正文会被拒绝，不能用于覆盖已有需求。
- `workspace`：具体项目的绝对目录，不是磁盘根目录或用户主目录。代码任务由运行时从该项目准备隔离工作区。
- `worker_kind`：可选 `codex` 或 `claude`，由 Herdr 启动具名会话执行并支持交互；省略时使用一次性后台 runner，没有窗格，也不加载 Telegram、Relay、邮件和后台服务。返工复用同一会话与工作区，单独登记新 run。
- `acceptance`：至少一项，每项只包含非空 `text`、`method`。说明可观察结果与实际检查方法，不写“完成任务”这类循环定义。
- `review_strategy`：所有新任务固定 `main-pi-review`，包括 `delivery_goal_create` / `delivery_goal_execute`。不创建或升级到专门 Reviewer，也不把另一入口作为专审旁路。
- `max_reworks`：0–5，默认 2。用户明确指定上限时按要求填写；只写进自然语言说明不会设置运行器上限。
- `timeout_seconds`：60–1800，默认 900。超时不是未执行证明，也不是安全重跑许可。
- `delivery_file_name`：单个文件名，不能含目录。worker 必须生成同名的最终产物；页面交付须使用 `.html`。
- `page_delivery`：只包含 `destination`、`visibility`，后者为 `public` 或 `private`。目的地配置和授权须在登记时通过检查。
- `base_ref`：代码任务可明确选择隔离基线。源目录有未提交改动时，先核对这些改动是否属于任务，并明确基线；worktree 不自动包含源目录未提交改动，不擅自丢弃或搬运。预检拒绝时任务包尚未固定，可补 `base_ref` 后用同一 `task_id` 提交。

任务文件描述任务，不包含凭据、任意 shell 命令或环境变量。`report_format` 是其他工具的参数，任务文件不接受；HTML 格式要求写入 `instruction` 并使用 `.html` 文件名。
