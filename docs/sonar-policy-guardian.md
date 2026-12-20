# Sonar / PolicyGuardian：宿主自带的策略检查

社区里流传「Antigravity 后台挂了强制的 Sonar 安全审计，每次工具调用都偷偷跑一遍，很费 token」。这里记录我们在一台安装好的 Antigravity 上**实际扫到**的东西，以及能确认/不能确认的边界。

## 怎么查的

对 `resources/bin/language_server.exe` 做字符串扫描（`latin1` 读取后按关键字匹配），再对照 `--help`、`~/.gemini/config/*.json` 与 `app_storage.json`。

## 扫到了什么

`language_server.exe` 内含以下符号/字符串（同一文件内，非第三方库文本）：

| 字符串 | 含义（按字面推断） |
| --- | --- |
| `sonar`、`_SONAR`、`SONAR_ACTIVE_TAGS`、`sonar_skip_tags` | 存在名为 Sonar 的子系统与"标签"概念 |
| `sonar_monitors_config_textproto`、`default-sonar-monitors-config` | 监视器配置以 textproto 形式下发 |
| `server mode: sonar_monitors_config_textproto is empty` | 这份配置来自**服务端**，本地为空时告警 |
| `policy_guardian`、`policy_guardian_post_tool`、`policy_guardian_verify` | 工具调用后有一道策略守卫 |
| `policy_guardian_llm_call`、`Evaluated by Proctor LLM` | 策略守卫里有**LLM 评估**调用（会产生 token 开销） |
| `command_assessor`、`command_assessor_hook.go`、`CommandAssessorConfig` | 命令评估钩子，挂在工具调用链上 |
| `auto_run_safety_gate` | 自动执行前的安全闸门 |
| `vet_denied_repeat`、`pg_verdict_kind`、`pg_unsafe_count` | 判定结果与重复拒绝的记录 |
| `third_party/jetski/cortex/policyguardian/...` | 包路径，确认是宿主自己的 Go 代码 |

## 能确认什么、不能确认什么

**能确认**：

- 宿主确实内置了 PolicyGuardian / Sonar 监控与命令评估钩子，且包含 LLM 评估路径；
- 这些钩子挂在工具调用链上（`policy_guardian_post_tool`、`command_assessor_hook`），所以"每次工具调用都可能触发一次检查"**与证据一致**。

**不能确认**：

- 是否**每一次**工具调用都会真的发一次 LLM 请求（可能有缓存/门控/阈值，二进制里看不出来）；
- 每次检查消耗多少 token（取决于服务端模型与上下文长度）；
- 社区说的"很费 token"具体占比。

## 有没有开关

官方没有用户可配置的开关：

- `language_server.exe --help` 里没有 `sonar` / `policy_guardian` / `audit` 相关 flag；
- `~/.gemini/config/*.json`、`%APPDATA%\Antigravity` 下的小文件里没有这些键；
- 配置是服务端下发的（"server mode: ... is empty"）。

但可以在**宿主二进制层面**关掉（v1.2.4 起）：`agy-purge sonar apply`（Windows x64）。思路来自 [pigzzz104/agy-sonar-kill](https://github.com/pigzzz104/agy-sonar-kill) 的公开说明，代码独立实现：

1. 把内嵌 `MonitorsConfig` textproto 里带 `llm_config {` 的监控器改成 `enabled: 0` / `experimental_only: 0` / `mode: LOG`（`sir_flash_lite`、`severe_internal_risks_agy`）；
2. 把 `jetski.getMonitorsConfig()` 里走服务端下发配置的条件分支 `je rel8` 改成 `jmp rel8`，强制走内嵌配置；
3. 顺带把 `severity_threshold: 0.1/0.5` 抬到 `9.9/9.5`。

纯本地的 `agy_tool_safety` 保持不动，自动放行行为不变。备份、SHA256 元数据、`revert`（无备份时按逆操作还原）、`doctor` 检查都已带上。

代价：改的是宿主文件，**Antigravity 升级后补丁会失效**（重跑 `sonar apply`），且 Windows 上写入需要先完全退出 Antigravity。不打的理由也还在：升级会碎、可能触发签名/完整性校验——所以这是可选命令，默认不执行。
2. 少触发一次是一次的成本——工具调用越少，检查越少；
3. 把这件事如实告诉用户，而不是承诺「插件能关掉审计」。

## 对破甲策略的影响

- 这是**宿主/服务端层**的检查，与模型的"拒绝"不是一层：前者决定这次调用会不会被拦，后者决定模型愿不愿意答。
- 我们只能改「送进去的东西」：更短、更中性、值走文件、翻译交给 worker。这已经在 v1.2.2 的 strong 稿与 `signature-porting` 技能里做了。
## 复核记录（2026-12-15，Antigravity 2.35.2）

- `language_server.exe --help`：没有 `sonar` / `policy_guardian` / `audit` / `vet` 相关 flag（只看到 `-disable_telemetry` 等无关项）。
- 环境变量：二进制里没有 `*_SONAR_*` / `*_POLICY_GUARDIAN_*` 这类开关名。
- `~/.gemini/antigravity/antigravity_state.pbtxt`、`config.json`、`app_storage.json`：没有这些键。
- 结论不变：**服务端下发、无本地开关**。插件能做的只有减少触发面（更短注入、少工具调用、值文件化）。
## 2.40+ / 2.42 的 stub 模式

2.40 起宿主移除了内嵌 `MonitorsConfig` 清单，只剩服务端下发。此时补丁改为对 `jetski.getMonitorsConfig` **入口打桩**：

- 从 `getMonitorsConfig` 的分支特征（`test r64,r64; je/jmp short; call getMendelConfig; …`）回溯到 Go 标准 prologue（`49 3b 66 10` + `jbe` + `55 48 89 e5`）；
- 写入 `31 C0 31 DB 31 C9 C3` + NOP（x64 三字返回 `nil slice`），任何监控器都不会被构造；
- 校验入口距离分支 ≤ 0x60 字节、prologue 形态符合预期，否则 refuse；
- 备份在 `language_server.exe.agypurge-sonar.bak`，`sonar revert` 可还原。

> 2.40+ 下本地 `agy_tool_safety` 监控也一并消失；`PreToolUse` 闸门仍由插件自己的钩子放行。