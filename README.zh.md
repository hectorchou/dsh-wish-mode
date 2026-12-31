# 许愿模式（Wish mode）for DeepSeek Harness

[![License: MIT](https://img.shields.io/badge/license-MIT-e0a83c.svg)](LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2%2B-5b6cff.svg)](https://github.com/deepseek-ai)

![许愿模式主视觉](docs/promo/hero.png)

**许愿模式**在输入框上方加了一个显眼的开关。它支持两种授权形态：

- **单目标愿望合同（`/wish <目标>` 或在输入框许愿）**：带边界的自主执行——三级授权（绿/黄/红）、文件改动自动备份可撤回、时间/Token/无进展保险丝，目标完成后自动退回原权限预设。
- **会话级许愿（`/wish on`）**：保持会话持续拥有完全宿主权限，审批自动通过、提问自动答复，直到手动 `/wish off`。适合定时任务、例行自动化等需要长期保持 Wish mode 的场景。

过程中沉淀的经验仍会写进共享经验库（`wish_memory`）。

[English](README.md)

## 亮点

| | |
|---|---|
| **单目标 vs 会话级** | 输入目标许愿生成「单目标愿望合同」，完成后自动恢复原权限；点开关或 `/wish on` 则是「会话级」，适合定时任务等需要一直保持 Wish 的场景。 |
| **三级授权（绿/黄/红）** | 绿色（读、测试、工作区内写入）自动执行；黄色外部副作用（发邮件、发 Telegram、GitHub 操作、git push、付费生成、建定时任务、插件管理、工作区外写入等）只有合同预授权才自动，否则调用原生审批弹窗暂停问一次；红色（递归强删、系统目录、密钥/凭据文件、合同禁触路径）硬拒绝。 |
| **完成后自动降权** | 单目标合同下，goal 进入 `complete` 后自动切回原权限预设（默认 `workspace-write`）；熔断暂停/阻断时也会自动降权。 |
| **文件检查点与撤回** | 在 `write` / `edit` / `apply_patch` / `str_replace_editor` 及部分 shell 重定向写入前自动备份原文件；执行 `/wish rollback` 或在开关条点「撤回改动」即可恢复原文件、删除新建文件。 |
| **保险丝** | 单目标默认 90 分钟时长上限、40M Token 预算、连续 6 个无产出目标轮次熔断（有文件改动/构建等产出会清零计数），同时保留原有的轮次预算续命。 |
| **合同可见、可改** | 模型用 `wish_contract` 工具在首轮记录交付定义和关键假设；用户用 `/wish contract` 查看、`/wish allow <类别>` 追加预授权、`/wish deny <路径>` 添加禁区。 |
| **经验库与续跑** | 保留 `wish_memory` 共享经验库、`autoResume` 自动重新武装和 `maxRenewals` 轮次续命。 |

## 真实界面截图

![许愿模式关闭](docs/screenshots/01-switch-off.png)

![许愿模式授权确认](docs/screenshots/02-confirm-grant.png)

![许愿模式运行中](docs/screenshots/03-switch-on.png)

![权限下拉里的 Wish mode](docs/screenshots/04-permission-picker.png)

![目标运行中](docs/screenshots/05-goal-running.png)

## 工作方式

![工作流程](docs/promo/workflow.png)

1. 说出目标：在开关条里输入并点「许愿」或 `/wish <目标>`（单目标合同模式）；若想要长期保持 Wish 用于定时任务，用开关或 `/wish on`（会话级模式）。
2. 生成合同：单目标模式自动生成合同（保存于 `$DSH_HOME/wish/contracts.json`），并根据目标原文预授权明确提到的外部类别（如提到“邮件”预授权 `mail.send`）。模型首轮通过 `wish_contract` 补充交付定义与关键假设。
3. 按边界推进：绿色操作直接执行并自动打文件检查点；合同内黄色操作自动执行；合同外黄色操作触发一次原生人工审批；红色操作直接拒绝。
4. 交付或熔断：目标 `complete` 后自动恢复原权限预设。`/wish off` 随时手动关闭；`/wish rollback` 撤回文件改动。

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
| `goalYellowPolicy` | `contract-then-ask` | 单目标合同黄色策略：`contract-then-ask` / `auto` / `deny` |
| `sessionYellowPolicy` | `auto` | 会话级黄色策略（默认保持原全自主行为） |
| `autoDowngradeOnComplete` | `true` | 单目标合同完成后自动退回原权限预设 |
| `goalMaxMinutes` | `90` | 单目标运行时长上限（分钟，`0` 为不限） |
| `goalMaxTokens` | `40000000` | 单目标累计 Token 预算（`0` 为不限） |
| `goalMaxIdleRounds` | `6` | 连续无产出目标轮次熔断阈值（`0` 为关闭） |
| `sessionMaxMinutes` / `sessionMaxTokens` / `sessionMaxIdleRounds` | `0` | 会话级默认不设预算熔断，可按需配置 |
| `checkpointMaxFileBytes` / `checkpointMaxTotalBytes` | `2097152` / `52428800` | 单文件与单合同检查点备份大小上限 |

## 命令速查

- `/wish <目标>` 或 `/wish start <目标>`：开启单目标愿望合同。
- `/wish on` / `/wish off`：开启/关闭会话级完全权限。
- `/wish contract`：在对话中输出当前合同边界、预算、统计。
- `/wish allow <类别或工具>`：把黄色类别（如 `git.push`、`mail.send`、`github.write`、`network.http-write`）加入预授权。
- `/wish deny <路径>`：加入禁触路径（红线）。
- `/wish rollback`：恢复本次合同期间备份过的文件并删除新建文件。

## 说明与限制

- **定时任务兼容**：你现有的「保持 Wish mode」例行任务用的是会话级（`/wish on` 或历史持久化的 `wish` 预设），默认不会被单目标完成自动降权影响。
- 文件回滚只覆盖通过文件工具及部分 shell `>`/`>>`/`tee` 重定向记录且大小未超限的文件；bash 内部复杂脚本或外部 API 副作用不在回滚范围内。
- 外部阻塞（缺少凭据、付费墙、验证码）无法绕过；模型会用具体原因把目标标记为 blocked。
- 经验条目集中在一个全局文件里，由 `wish_memory` 按需检索。

## 开发

```sh
npm test   # test/smoke.mjs（兼容性冒烟） + test/contract.test.mjs（三级授权/回滚/自动降权/熔断）
```

## 许可证

[MIT](LICENSE) © 2026 hectorchou
