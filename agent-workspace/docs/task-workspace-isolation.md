# Windows 任务工作区隔离

这是 Joye 工作流的本地 Windows 适配，不是上游公开配置仓库的完整产品实现。

新有限代码任务先登记创建意图，再创建 `codex/task-<goalId>` 分支和独立 Git worktree。执行与验收均使用该目录。脏源目录须显式提供 `delivery_goal_execute.base_ref`；这只选取已有提交，不会包含未提交修改。已准备的专属 worktree 可以通过 `reuse_worktree` 显式复用；原 checkout 不能当作专属 worktree。

登记保存在运行证据根目录的 `workspace-registry.db`。同任务重试核对已有目录，不重复创建；创建结果未知或目录被替换时拒绝启动。核对包括 Git worktree 注册、分支、顶层路径与 common-dir。旧 run 没有登记时仍按原目录恢复。

非 Git 任务使用明确指定的项目目录，登记期间禁止其他目标占用同目录或父子目录。只读研究应指定独立产物目录，不能把真实会话、凭据或运行目录作为产物项目。常驻 Herdr Agent 无法在派单时安全更换 cwd，因此新代码委派要求 Agent 已在专属 worktree 启动，并核对实际 cwd；否则拒绝派单，改用有限执行入口创建隔离工作区。

`delivery_workspace_archive` 仅在协议已确认取消，或有真实交付回执，且没有执行租约时归档登记。所有文件、分支及历史均保留；归档不删除 worktree、不合并源项目。未知退出、取消中、只执行完成或只验收通过均不能归档释放占用。

本改动需要在主 Pi 空闲时重载后生效。源码自动检查不等于真实模型、Herdr 或 Telegram 端到端验证。多任务容量、排队和会话焦点仍属于后续阶段，不能仅凭工作区隔离宣称已经支持可靠并行。
