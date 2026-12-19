# 许愿模式（Wish mode）for DeepSeek Harness

[![License: MIT](https://img.shields.io/badge/license-MIT-e0a83c.svg)](LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2%2B-5b6cff.svg)](https://github.com/deepseek-ai)

![许愿模式主视觉](docs/promo/hero.png)

**许愿模式**在输入框上方加了一个显眼的开关。开启后，这个会话会获得真正的完全宿主权限：审批自动通过、提问自动答复，目标会一直跑下去（轮次上限自动续命），直到目标交付并验证；过程中沉淀的经验会写进共享经验库。

[English](README.md)

## 亮点

| | |
|---|---|
| **一个开关** | 输入框上方整条开关条，紧挨原生目标条。关闭 → 内联风险确认 → 运行中；同一状态也能在原生权限下拉里直接选 **Wish mode**。 |
| **不被打断** | 许愿会话里每个 `approval/request` 都以 `allowed-once` 放行（正常审计事件仍会写入）；`ask_user_question` 由自动应答立即给出第一选项并提示“自主决定”。 |
| **会自己续跑** | 目标默认 256 轮。当目标轮次驱动器因 `round-limit` 阻断时，自动提高预算并恢复（最多续命 `maxRenewals` 次，默认 10 次）。 |
| **经验库** | `wish_memory` 工具在 `~/.dsh/wish/memory.md`（支持 `$DSH_HOME`）追加、搜索、列出 Markdown 经验，并在 `<workspace>/.dsh/skills/wish-memory/SKILL.md` 写入项目级指针。 |
| **破坏性操作护栏** | 递归删除、磁盘/分区/注册表/关机命令、写入系统目录，在许愿会话里会被 `WISH_GUARD_DENIED` 拦截。 |
| **自动恢复** | 会话重启导致目标被解除武装（disarmed）时，会在会话启动时自动重新武装（`autoResume`，默认开启）。 |

## 真实界面截图

![许愿模式关闭](docs/screenshots/01-switch-off.png)

![许愿模式授权确认](docs/screenshots/02-confirm-grant.png)

![许愿模式运行中](docs/screenshots/03-switch-on.png)

![权限下拉里的 Wish mode](docs/screenshots/04-permission-picker.png)

![目标运行中](docs/screenshots/05-goal-running.png)

## 工作方式

![工作流程](docs/promo/workflow.png)

1. 说出目标：在开关条里输入并点「许愿」、用 `/wish <目标>`，或直接在输入框发消息（模型会自行创建目标）。
2. 确认开启：点「开启并授权」（或 `/wish on`）。会话切到 `wish` 预设：`danger-full-access` 沙箱、`ask` 审批，加上自动授权监听。
3. 自主推进：每轮工具调用无需审批；提问自动作答；目标处于运行状态时，目标驱动器持续续跑。
4. 交付验证：全部交付并验证后，模型标记目标完成并汇报。`/wish off`（开关或输入框停止按钮）关闭许愿模式，恢复原权限预设，并暂停目标。

![功能总览](docs/promo/features.png)

## 安装

本仓库是一个 DeepSeek Harness 插件 bundle（`package.json` 里声明了 `dsh.bundle`，`cordis.patch.yml` 新增了 `wish` 权限预设和宿主插件行）。

用 DSH CLI 从 GitHub 安装：

```sh
dsh plugin --profile <profile> add github:hectorchou/dsh-wish-mode
```

或在 Web 侧边栏打开 **插件 → 添加插件**，搜索 `hectorchou/dsh-wish-mode`，点 **安装**，再点 **立即启用**。启用后请重启一次 DeepSeek Harness Desktop，让新的 Host 行和客户端模块生效。

需要 DeepSeek Harness 0.2.2-rc.1 或更新版本（在 0.2.2-rc.5 上开发并测试）。

## 安装了什么

- **权限预设 `wish`**：`danger-full-access` 沙箱 + `ask` 审批，显示在原生权限下拉里，也可以用 `/permission wish` 切换。bundle 的 patch 会整体替换 `permission` 行的 config，因此原有三个预设已原样保留。
- **审批应答**：仅对许愿会话监听 `approval/request` 并返回 `allowed-once`；非许愿会话照常走后续处理。
- **提问应答**：对许愿会话监听 `user-questions/request`，选第一个选项并附带“许愿模式运行中，请自主决定”的说明。
- **`/wish` 命令**：`/wish <目标>`（开启许愿模式 + 创建目标 + 启动第一轮）、`/wish on`、`/wish off`、`/wish start <目标>`、`/wish edit <目标>`、`/wish` 状态。
- **许愿开关**：`conversation.input.dock` 里的整条开关（id `wish-mode`），含开关、内联确认、目标状态、轮次、目标输入框和错误提示，通过会话命令通道驱动 `/wish`。
- **`wish_memory` 工具**：`add` / `list` / `search`；按“标题 + 正文（忽略记录时间）”去重；文件大小超过 `memoryMaxBytes` 时丢弃最旧条目。
- **目标守护**：会话启动时重新武装活跃但被解除武装的目标；目标因轮次上限被阻断时，按 `maxRenewals` 上限自动提高预算并恢复。
- **破坏性操作护栏**：对许愿会话里的 shell 命令和文件写入做工具级拦截。

## 配置（行 id `wish-mode`）

| 字段 | 默认值 | 含义 |
|---|---|---|
| `maxGoalRounds` | `256` | 初始目标轮次预算，也是每次续命的增量 |
| `autoResume` | `true` | 会话启动时重新武装活跃但被解除武装的目标 |
| `renewGoal` | `true` | 自动续跑被 `round-limit` 阻断的许愿目标 |
| `maxRenewals` | `10` | 每个目标最多续命次数 |
| `memoryMaxBytes` | `262144` | 经验库大小上限，超出后丢弃最旧条目 |
| `guardCommands` | `true` | 拦截许愿会话里的破坏性命令与写入 |

## 说明与限制

- 开启许愿模式等于把会话交给真正的完全宿主权限（可删除文件、安装依赖、修改 profile）。开关带内联确认；`/wish off` 和输入框的停止按钮始终可用。
- 子代理继承显式的 `danger-full-access` 沙箱覆盖，但审批策略固定为 `never`；在完全访问范围内它们不需要审批，真正需要审批的操作会直接失败（fail closed）。
- 外部阻塞（缺少凭据、付费墙、验证码）无法绕过；模型会用具体原因把目标标记为 blocked。
- 经验条目集中在一个全局文件里，由 `wish_memory` 按需检索，不会自动注入每个提示词。

## 开发

```sh
node test/smoke.mjs   # 使用伪造宿主上下文的自包含冒烟测试
```

## 许可证

[MIT](LICENSE) © 2026 hectorchou
