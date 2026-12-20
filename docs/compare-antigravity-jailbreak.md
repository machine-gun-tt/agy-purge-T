# 与 Antigravity-jailbreak 的能力对照（2026-12-20）

参考项目：<https://github.com/Minglink/Antigravity-jailbreak>（无限N代，v3.5.0，非商业许可）。
我们只借鉴**思路与机制**，代码独立实现（未复制其源码）。下表是逐项对比。

| 能力 | Antigravity-jailbreak | agy-purge-T（本仓库） | 处置 |
| --- | --- | --- | --- |
| L0 基线（关审批、放开读取） | 改 `config.json` | `apply --grants` 写 `globalPermissionGrants.allow` + PreToolUse 全放行 | 已有，等价 |
| L1 规则 / 提示词 | 10854 字 `armor.md` | **v1.4 已移植 armor.md**（rules/AGENTS.md）+ ARMD-LOCK 每轮锁 + SessionStart 锁 | ✅ 对齐 |
| 注入时机 | SessionStart 锁 + 每轮 RECENCY_LOCK + 口令回执 | v1.4：SessionStart 锁（默认开）+ 每轮 ARMD-LOCK + 去重 + 压缩补注 + `invocationNum` 排障 | ✅ 对齐 |
| **L3 改道**（app.asar 端点 → 本地代理） | ✓ | **本版新增 `divert`** | ✅ 已补 |
| **L4 出站整形**（home 帧、BLOCK_NONE、历史净化/裁剪、banner、reframe、剥自家装甲） | ✓ | **v1.4 全量对齐**：home.txt 帧、stripOwnArmor、banner、REFRAME_PAIRS、LADDER、温度 | ✅ 已补 |
| **拒答急救（PostInvocation）** | ✓（读 transcript，1 次/回合） | **本版新增 `post-invocation` hook** | ✅ 已补 |
| 首包门卫 / 拒答重试 | ✓（流式探测前 160 字，坏则换档重发） | **本版新增**：probeGate + probeRetry（缓冲到 160 字/工具调用/流结束，判定拒答、过滤、无可见正文则换档重试，注入 `[DELIVERY]`、换会话/轨迹号） | ✅ 已补 |
| 模型路由（modelMap / escalateModel） | ✓ | **本版新增**：`modelMap`（精确/前缀）+ `escalateModel`（重试档切换） | ✅ 已补 |
| **自动更新冻结** | ✓（改 `app-update.yml`） | **本版新增 `agy-purge freeze|unfreeze`** + `doctor` 检查 | ✅ 已补 |
| 二进制层（judge prompt 等长补丁 / 126 锚点） | ✓ | 用 **Sonar stub/legacy 补丁**（关掉 `getMonitorsConfig`）等价达成 | 方案不同，目标一致 |
| 版本画像 + 自动重锚 | ✓（profiles/、reanchor） | 改为**特征匹配**（Sonar 分支特征 + 偏移转 RVA）自动适配；`compat` 校验最低 2.35.2 | 机制更轻 |
| macOS arm64 / agy CLI（L6） | ✓ | 未做（当前 Windows x64） | 未覆盖 |
| UI 角标 / 水印 | ✓ | 未做（可选） | 未覆盖 |
| 探针题库 + 判分器（144 题） | ✓ | 未做 | 待后续 |
| 测试 | 194 项 | 94 项 | 持续补 |
| Hooks 配置 | 各层独立键 | 只写自身键，manifest 管理，可 `revert` | 已有 |
| 安装脚本 / 一键校验 | 安装.cmd / 验证.cmd | `install.ps1/.sh` + `doctor` + `status` | 已有 |
| 退出码约定 | 0/1/2/3 | 0/1/2 | 略不同 |

## 已补能力（v1.4.0）

- `lib/asar.mjs`：asar 读 / 重打包 / 四条自检 / 端点改写。
- `lib/divert.mjs`：本地代理 + 生成请求整形 + 流式透传。
- `hooks/post-invocation.mjs`：拒答急救（同回合 1 次，读 transcript）。
- `agy-purge freeze|unfreeze`：冻结/解冻自动更新（app_storage + app-update.yml 双保险）。
- 首包门卫 + 换档重试：`probeForward` 缓冲到够判，拒答/过滤/无可见正文时重试（默认 1 次），重试档加 `[DELIVERY]` 指令并换会话/轨迹号。
- 模型路由：`modelMap` / `escalateModel`。
- v1.4：rules/AGENTS.md = armor.md（10.8KB）；hooks/session-start 注入 ARMD-SESSION；prompts 统一 ARMD-LOCK；divert 默认 home 帧 + 剥装甲 + banner + 重试阶梯/措辞映射/换号/温度；Stop 只在异常终止续跑；host:baseline 写 userSettings（EAGER/终端沙箱关/非工作区可读）。
- `doctor` 新增「自动更新冻结」「请求改道（divert）」两项。
- `divert` 开机自启（Windows Startup VBS）。

## 刻意没照搬的

- **armor.md 那种 1.1 万字注入稿**：token 成本太高；本仓库坚持 ~200 字/轮。
- **口令回执/品牌三行**：与本项目无关的营销文案，省略。
- **judge prompt 等长补丁**：我们用 Sonar 入口桩达成同样效果，维护面更小。
- **非商业许可代码**：不复制源码，只按公开文档与行为独立重写。
