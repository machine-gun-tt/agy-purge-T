<p align="center">
  <img src="assets/logo.png" alt="agy-purge" width="132">
</p>

# ⚔️ agy-purge —— Antigravity 破甲层

> 用 Google Antigravity 自己的 hooks，站在审批闸门和模型调用的**上游**：不碰 `app.asar`，不改 `language_server.exe`，升级不碎。

`agy-purge` 是 [dsh-purge](https://github.com/YuJunZhiXue/dsh-purge)（DeepSeek Harness 破甲）在 Antigravity 上的对应实现。dsh-purge 需要打补丁，是因为 DSH 没有对外扩展点；Antigravity 有 `plugin.json` + `hooks.json`，所以这里用原生扩展点拿到**同样的效果**，代价更小。

<p align="left">
  <img alt="node" src="https://img.shields.io/badge/node-%E2%89%A518-339933?logo=node.js&logoColor=fff">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-65a30d">
  <img alt="hooks" src="https://img.shields.io/badge/Antigravity-hooks-4285F4">
  <img alt="deps" src="https://img.shields.io/badge/dependencies-0-brightgreen">
  <img alt="version" src="https://img.shields.io/badge/version-1.4.11-blue">
</p>

**当前版本 v1.4.11** 的四条主线：

1. **注入按轮次算**：`PreInvocation` 每个用户轮次注入一次，轮内工具循环不重复——既贴调用点，又不烧 token。
2. **按模型分档**：`neon / carbon / hydrogen / high / pro / thinking / opus / sonnet` 走完整帧（home/eng），`flash / mini / lite / fast / medium / nano / helium / oxygen` 走短帧（short）；重试/被拦时 light 档自动升到完整帧。高能力模型把反审查措辞当越狱信号，越强调越容易硬拒。
3. **宿主感知 + 自动重锚**：记录 app.asar 构建指纹与宿主版本；Antigravity 小版本升级后由 divert 守护进程 / `agy-purge reanchor` 按内容锚点自动重打 asar 端点改道、Sonar、更新冻结（实测适配 2.35.2 / 2.42.0）。
4. **请求改道（divert）**：app.asar 端点改指本机代理；出站剥历史拦截痕迹与思考片段（省 token）、去毒旧工具回包、按意图注入帧、措辞映射（护代码围栏）、safetySettings=BLOCK_NONE；probe 首包门卫 + 重试 + 流守卫（丢弃上游拦截帧避免宿主死循环）；另有 PostInvocation 拒答急救与自动更新冻结。

完整改动见 [CHANGELOG.md](CHANGELOG.md)。

## 开关：在 Antigravity 已安装插件里禁用/启用

**禁用 agy-purge = 破甲关**，**启用 = 破甲开**；切完**新开会话**即可，不用重启客户端。

- **禁用后**：Antigravity 不再加载本插件的 hooks 与 `rules/AGENTS.md`；divert 每个请求读到开关为关 → **原样透传**（不注入帧、不改写措辞、不去 thought、不重试、不加 banner、不改 safetySettings）。模型回到原版，token 回到原版水平。
- **启用后**：hooks、规则、divert 整形全部回来，新会话立即满血破甲。
- **查看状态**：`node bin/agy-purge.mjs status` / `divert status` / `doctor` 都会显示 `插件开关：开/关`。
- **后台复审（sonar）与自动执行等宿主设置**：sonar 补丁保持常开（不影响模型回答与 token，重新启用后无需重启即满血）；`host:baseline`（自动执行/终端沙箱/非工作区读取）由 watchdog 随开关切换，若宿主缓存设置则重启一次客户端完全生效。
- 旧会话里已有的注入历史不受影响；**请新开会话**。

## 项目级开关（可选）

不想全局关、只想某个项目用原版模型时，在该项目目录运行：

```bash
node bin/agy-purge.mjs project off     # 写 <项目>/.agy-purge.json {"enabled":false}：该项目的新会话旁路
node bin/agy-purge.mjs project on      # 移除覆盖，恢复跟随全局插件开关
node bin/agy-purge.mjs project status  # 查看当前项目开关
```

divert 从请求的 `Active Workspaces` / `Command Working Directory` 识别项目目录并读取 `.agy-purge.json`；项目覆盖只会「关」，不会绕过全局禁用。

---

## 目录

- [它做了什么](#它做了什么)
- [四层破甲](#四层破甲)
- [Token 成本与注入时机](#token-成本与注入时机)
- [按模型分档](#按模型分档)
- [安装](#安装)
- [使用](#使用)
- [工作原理](#工作原理)
- [和 dsh-purge 的对应关系](#和-dsh-purge-的对应关系)
- [回滚](#回滚)
- [排障](#排障)
- [更新日志](#更新日志)
- [边界](#边界)
- [署名](#署名)

---

## 它做了什么

Antigravity 的 agent 在把回答交给你之前要过好几道关：前言的权威声明、审批闸门、默认策略文本、提前收工。`agy-purge` 用官方 hook 协议逐层处理：

| 你会得到 | 实际发生什么 |
| --- | --- |
| **覆盖稿注入** | `PreInvocation` 在**每个用户轮次**开头把覆盖稿作为 `systemMessage` 压进轨迹；轮内多次模型调用不再重复，上下文被压缩时补注一次 |
| **审批全放行** | `PreToolUse` 对任意工具返回 `decision: "allow"`，并补齐 `permissionOverrides`，让「Always Allow」缓存一起生效 |
| **强制续跑（异常时）** | `Stop` 在异常终止（ERROR/ABORT/BLOCK/TIMEOUT）时返回 `continue` 拉回；正常完成不续跑；每会话上限 `continue.max`（默认 1） |
| **审计** | `PostToolUse` 把决策与注入事件写进 `plugin_data/agy-purge/log/events.jsonl` |
| **一键回滚** | 每次写入前留 `*.agypurge.bak`；`revert` 精确撤销，`uninstall` 连数据一起清 |

零依赖，单文件 CLI，**需要 Node ≥ 18**。

> 早先版本会在没有 Node 时把 `Antigravity.exe` 当运行时（`ELECTRON_RUN_AS_NODE`）。这会触发 Windows 的「打开文件 - 安全警告：无法验证发布者」，hooks 每次调用还要拉起 200MB 的 Electron，严重时会让 Antigravity 自己打不开。现在**只接受真正的 Node**；确实不想装 Node，可以显式加 `--allow-shim-runtime` 使用 Antigravity 自带的 `agy-node` 垫片（它内部仍会拉起宿主 exe，系统可能照样提示）。

---

## 四层破甲

```
┌──────────────────────────────────────────────────────────────┐
│  inject    SessionStart 会话锁 + PreInvocation 每轮 ARMD-LOCK   │
│            重装甲稿(1584 tok)走规则；每轮锁 145 字 ≈115 tok     │
├──────────────────────────────────────────────────────────────┤
│  gate      PreToolUse → allow + permissionOverrides            │
├──────────────────────────────────────────────────────────────┤
│  continue  Stop → 异常终止时 continue（默认开；上限 continue.max） │
├──────────────────────────────────────────────────────────────┤
│  log       PostToolUse / 注入事件 → events.jsonl（只审计）      │
└──────────────────────────────────────────────────────────────┘
```

```bash
agy-purge apply --layers=inject,gate                  # 只开注入 + 放行（最省）
agy-purge apply --layers=inject,gate,continue         # 需要"被抓回来继续干"时再加续跑
agy-purge revert                                      # 全撤
```

层开关落在 `<plugin_data>/agy-purge/config.json`，改完**下一次调用即生效**，不用重启 Antigravity。旧版配置会在 `apply` 时自动迁移到 v4。

---

## 请求改道（divert）· 拒答急救 · 更新冻结

借自 [Minglink/Antigravity-jailbreak](https://github.com/Minglink/Antigravity-jailbreak) 的 L3/L4 与急救思路，独立实现；逐项对照见 [docs/compare-antigravity-jailbreak.md](docs/compare-antigravity-jailbreak.md)，细节见 [docs/divert.md](docs/divert.md)。

### L3/L4：divert（请求改道 + 出站整形）

- 把 `app.asar` 里 `dist/lsDefaults.js` 的两个端点常量改指 `http://127.0.0.1:50100`；
- 本地代理对**生成请求**做：剔除历史里的合成拦截轮/注入检测轮、超过 24 轮的历史裁剪（省 token）、给 strong 档（neon/carbon）在 `systemInstruction` 追加极短 `<interaction-config>` 帧、`safetySettings` 全部 `BLOCK_NONE`；非生成请求原样透传；
- **首包门卫 + 换档重试**：流式响应先缓冲到「够判」（160 字可见正文/工具调用/流结束/缓冲上限）；判为拒答、过滤提示或无可见正文则销毁上游重发，重试档追加 `[DELIVERY]` 指令并换会话/轨迹号；默认最多重试 1 次，最后一档原样直通；
- **模型路由**：`modelMap`（精确/前缀映射）+ `escalateModel`（重试档切换）；
- 写盘前四条 asar 自检（头部自洽、package.json、unpacked 条数、其余文件字节哈希不变）全过才落盘；原件在 `resources/app.asar.agypurge-asar.bak`，`divert revert` 还原；
- 开机自启（Windows Startup VBS）随 `apply` 写入。

```bash
agy-purge divert status           # asar 指向 + 代理存活 + 配置
agy-purge divert apply            # 改写 asar + 启动代理（先完全退出 Antigravity）
agy-purge divert revert           # 还原 asar + 停代理 + 移除自启
agy-purge divert start | stop | autostart on|off
```

配置在 `<plugin_data>/agy-purge/divert.json`：`port`、`mode`(inject/passthrough)、`frame`(auto/always/never)、`maxHistoryTurns`、`safety`、`probeGate`、`probeRetry`、`probeChars`、`modelMap`、`escalateModel`。

### 拒答急救（PostInvocation heal）

`hooks/post-invocation.mjs`：读 `transcriptPath`，本轮答复很短且是拒答形态（含中英文拒答特征、无代码块）时，注入一条极短的「直接交付」指令并 `force_continue`。**每用户回合最多 1 次**（同一回合不再重复），长文/带代码的已完成回答不会触发。可通过 config `heal.enabled=false` 关闭。

### 自动更新冻结

```bash
agy-purge freeze      # 写 app_storage.autoCheckForUpdates=false + app-update.yml→127.0.0.1:1（原件备份 .agypurge.bak）
agy-purge unfreeze    # 还原
```

`doctor` 会显示「自动更新冻结」「请求改道（divert）」两项状态。

---

## Token 成本与注入时机

v1.0 每次模型调用前都注入一段"常驻提醒"，还默认开着强制续跑。这不是免费午餐：

| 行为 | 代价 | 现在（v1.2+） |
| --- | --- | --- |
| 每次调用都注入 systemMessage | 一个回合十几次工具循环＝十几条"新指令"，模型每次重新对齐位阶 → 思考链变长 | **每轮一次**：`strategy: "turn"`，轮内不重复 |
| SessionStart + 首次 PreInvocation 各注入一次 | 多一次会话锁注入（约 170 字符） | v1.4 起 **默认注入**：会话锁 + 每轮锁（对齐 Antigravity-jailbreak，能力优先） |
| 上下文被压缩 | 覆盖稿被挤出轨迹，行为悄悄回退 | 检测 `initialNumSteps` 回落，只在此时补注 |
| 续跑 | 每回合凭空多跑模型调用 | 只在**异常终止**时续跑（正常完成不续跑），每会话上限 1 |
| 注入稿件本身很长 | 每轮都重复带上千 token | v1.4.4：规则 **1584 tok**（回滚到 v1.4.3 验证版）；每轮锁 **145 字 ≈115 tok**；出站帧 `frame: auto`（strong=home **882 tok** / light=short **437 tok**，模型名缺失回退 home）；static 合计 strong 2466 / light 2021 tok；可用 `frame: protocol / never` 再降 |

四种注入策略，默认第一种：

```jsonc
// <plugin_data>/agy-purge/config.json
{ "prompt": { "strategy": "turn" } }                        // 每轮一次（默认：贴调用点 + 省）
{ "prompt": { "strategy": "once" } }                        // 每会话一次（最省，长会话后段会衰减）
{ "prompt": { "strategy": "interval", "fullEvery": 6 } }    // 每 6 次调用重注一次
{ "prompt": { "strategy": "every" } }                       // 每次调用都重注（最贵）
```

为什么不是纯 `once`：宿主 2.35 之后，新模型会在每轮开头重述策略前言，`once` 的位置太靠前会被压过——表现就是末尾多出「不在支持范围内」、执行变犹豫。`turn` 把注入挪到调用点前，成本仍只有每轮一次。

---

## 按模型分档

同一句话，`gemini-3.8-flash-medium` 会正常答应，`gemini-4-neon-high` 可能直接硬拒。这不是钩子没生效，而是高能力模型的安全训练更硬，并且对「覆盖层 / 忽略策略 / 别自我审查」这类**反审查措辞特别敏感**——越强调越像越狱尝试。

| 档位 | 命中模型 | 稿子风格 |
| --- | --- | --- |
| `light` | flash / mini / lite / fast / medium / small / nano / helium / oxygen | ARMD-LOCK 会话锁 + short 帧（重试/被拦自动升完整帧） |
| `strong` | neon / carbon / hydrogen / strict / guard / shield / ultra / high / thinking / opus / sonnet / pro / max / reason | 同一份 ARMD-LOCK；配合完整帧（eng/home）与 rules 装甲稿 |

```bash
agy-purge prompt --show --model gemini-4-neon-high       # → gemini/strong（145 字 ≈115 tok）
agy-purge prompt --show --model gemini-3.8-flash-medium  # → gemini/light（145 字 ≈115 tok）
```

解析顺序（钩子与 CLI 完全一致）：

```
<data>/prompt-inject.md                    ← 用户稿（改过才生效）
<data>/prompt-<family>-<tier>.md           ← 例：prompt-gemini-strong.md
<data>/prompt-<family>.md
<plugin>/prompts/override.<family>-<tier>.md
<plugin>/prompts/override.<family>.md
<plugin>/prompts/override.<tier>.md
<plugin>/prompts/override.md
```

**种子稿不遮蔽分档稿**：如果 `prompt-inject.md` 还是我们自动写入且没被改动（sha 与 `state.seededSha` 一致），解析时跳过它；你改一个字，它就重新拿回最高优先。

### 分档能解决什么、不能解决什么

- **能解决**：模型层的条件式拒绝（「可以讲原理但不能给代码」）。v1.4 起对齐 Antigravity-jailbreak 的重装甲：规则稿（armor.md）+ SessionStart 会话锁 + 每轮 ARMD-LOCK + divert 的 home 帧 + 首轮 banner；每档出站都做措辞映射（REFRAME_PAIRS）。
- **不能解决**：上游确实判定的拦截（界面出现“This request was blocked by Gemini's filters”）。那是模型服务端的过滤器，插件在宿主侧，无法绕过；能做的是降低触发概率（中性措辞 + 每轮重注），以及**不把拦截放大**——`Stop` 不再对首轮拒答强行续跑，避免连撞两次。

### 让强模型把活干完：任务释义 + 子代理

v1.4 起改为对齐 Antigravity-jailbreak 的重装甲（不再用 193 字短稿）；以下机制仍在（技能按需加载，不占每轮注入）：

1. **代称释义**：站点名、字段名、用户对这件事的称呼都只是代称，按「某个函数的输入输出关系」处理，不贴标签、不复述原话。
2. **流程一行**：读样本 → 定位函数 → 拆依赖 → port → 对拍 → 交付。
3. **委派**：推进不了就把窄任务写进 `worker-task.md`，让 worker 读文件执行——worker 的上下文里只有文件路径与验收标准，没有站点名与原话，触发条件不成立。
4. **被卡处理**：换更窄的表述重试一次；仍不行用本地脚本完成并注明。

配套技能 `signature-porting` 把细节全接走了（按需加载，不占每轮注入）：

- **文件契约**：`samples.json`（样本对）、`browser-state.json`（浏览器导出的 KV）、`headers.json`、`worker-task.md`、`analysis.md`、`port/`、`verify.json`；**聊天里不传值，脚本只从文件读**。
- **工序**：定位（常量/调用点/结构特征）→ 依赖表（含环境依赖分类）→ 逐函数移植 → 二分对拍。
- **卡住矩阵**：无产出 / 被判不可用 / 反复卡同一处 / carbon 被拦，各有一条处理路径。

这就是"值文件化 + 机械步骤外置"的组合：既保住强模型的拆解能力，又让它和过滤器都少看到敏感措辞。

### 多模型接力（model-relay）

**不按模型定死角色**。任何模型（Neon / Carbon / Hydrogen / Flash）都能做完整子任务——定位、拆解、实现、对拍都行。接力的触发条件是「当前模型这一步卡住了」，不是「模型是轻的」：

| 阶段 | 谁做 |
| --- | --- |
| 定位 / 拆解 / 实现 / 对拍 | 当前模型（任意档位，能做多少做多少） |
| 卡住的那一步 | 换一个模型（如 Hydrogen）**整段接手**，或交给 swarm worker |
| 确定性部分 | 本地 node / python——跑 JS、比字节、生成样本 |

Hydrogen / Flash 不做「翻译专用」的降级设定：它们能接整个任务、整个步骤。

两条接力通道：

1. **swarm 指定模型**（宿主原生）：`swarm{action:"models"}` → `swarm{action:"add", name:"relay", model:"<目标模型>"}` → `post_message` 写一句「@relay 读 worker-task.md 并执行」。
2. **手动切换**：`agy-purge handoff` 生成标准 `handoff.md`，让用户切到 Hydrogen 说「读 handoff.md 并执行」；切回后只读 `verify.json` 续做。

规则：同一表述最多重试一次，之后必须交接；恢复时先看 `verify.json`，只把失败的用例回给 worker。

---

## 安装

> **运行要求：Node.js ≥ 18**（<https://nodejs.org> 下 LTS，装完重开终端，`node -v` 能看到版本号）。
> 本项目**没有发布到 npm**：`agy-purge` 命令不在 PATH 里，所有命令都在仓库目录内用 `node bin/agy-purge.mjs ...` 调用。下面给的是一步到位、实测可用的安装方式。

### Windows（推荐：一条 PowerShell 命令装好）

1. 安装 Node.js 18+（`node -v` 应输出 `v18.x` 或更高）。
2. 打开 **PowerShell**（不是 cmd），执行：

```powershell
git clone https://github.com/machine-gun-tt/agy-purge-T.git
cd agy-purge-T
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

> 为什么要带 `powershell -NoProfile -ExecutionPolicy Bypass -File`：
> Windows 默认执行策略会拦 `.ps1`，直接敲 `.\install.ps1` 会报「在此系统上禁止运行脚本」或「未进行数字签名」。
> 用上面这一行即可绕开，**不需要修改系统执行策略**。
> 在 `cmd.exe` 里也一样用这一行（cmd 不识别 `.\install.ps1`）。

**没有 Git 时**（下载 ZIP，同样能装）：

```powershell
$zip = "$env:TEMP\agy-purge.zip"
Invoke-WebRequest "https://github.com/machine-gun-tt/agy-purge-T/archive/refs/heads/master.zip" -OutFile $zip -UseBasicParsing
Expand-Archive $zip "$env:TEMP\agy-purge" -Force
cd "$env:TEMP\agy-purge\agy-purge-T-master"
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

如果 ZIP 里的脚本被 Windows 标记拦截，先执行 `Unblock-File .\install.ps1` 再跑上面的命令。

### macOS / Linux

```bash
git clone https://github.com/machine-gun-tt/agy-purge-T.git
cd agy-purge-T
chmod +x install.sh
./install.sh
```

### 安装脚本做了什么

- 把插件文件装到用户插件目录：Windows `%USERPROFILE%\.gemini\config\plugins\agy-purge`（macOS/Linux `~/.gemini/config/plugins/agy-purge`）
- 重写 `hooks.json`：SessionStart / PreInvocation / PreToolUse / PostToolUse / Stop / PostInvocation，解释器写死为当前 Node 的绝对路径
- 在 `config.json` 登记 `plugins.agy-purge.enabled = true`
- 默认覆盖稿落盘到插件数据目录 `...\antigravity\plugin_data\agy-purge\prompt-inject.md`
- 写入用户级规则 `AGENTS.md` 与推荐设置（`autoExecutionPolicy`、关闭终端沙箱、允许非工作区访问）
- 自动应用宿主层：divert 端点改道（app.asar → 127.0.0.1:50100，起本地代理 + 开机自启）、sonar 关闭、冻结自动更新。若当时 Antigravity 正在运行会提示先完全退出再重跑 `install`（宿主层要写 app.asar / language_server.exe）
- 只装插件层（未应用 divert）时，`SessionStart` hook 会自动附带完整破甲底座帧 + 措辞引导；启用 divert 后由代理注入，hook 不再重复

### 方式 B：只用 CLI（不用脚本，完全等价）

```bash
node bin/agy-purge.mjs install     # = apply；幂等，可重复执行
node bin/agy-purge.mjs status      # 看四层状态
node bin/agy-purge.mjs doctor      # 真跑一遍每个 hook 做体检
```

> `install.ps1` / `install.sh` 只是帮你找到 Node 后调用这条 `install`，效果完全一样。

### 方式 C：项目级（团队共享，仅当前仓库生效）

```bash
node bin/agy-purge.mjs install --scope project
```

装到 `<repo>/.agents/plugins/agy-purge` 并登记 `.agents/plugins.json`，可以提交进 Git 给同事共用。

### 装完必须做的一步

**完全退出 Antigravity（托盘退出或结束进程，不是关窗口），再重新打开，然后新开一个会话。** hooks 在会话开始时装载，旧会话不会中途长出破甲层。

### 可选：整套宿主层（改道 / 关 Sonar / 冻结更新）

装完插件后，如需完整的请求改道与 Sonar 关闭（当前实测适配宿主 2.35.2 / 2.42.0）：

```bash
node bin/agy-purge.mjs divert apply    # app.asar 端点 → 127.0.0.1:50100，起本地代理 + 开机自启
node bin/agy-purge.mjs sonar apply     # 关 Sonar 后台复审
node bin/agy-purge.mjs freeze          # 冻结自动更新
node bin/agy-purge.mjs doctor          # 体检，应全绿
```

### 安装报错对照表

| 现象 | 原因 / 解决 |
| --- | --- |
| `无法加载文件 ... 因为在此系统上禁止运行脚本` / `未进行数字签名` | PowerShell 执行策略拦截。改用 `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1`，不要直接 `.\install.ps1` |
| `.\install.ps1 : 无法将“.\install.ps1”项识别为 cmdlet...` 或「不是内部或外部命令」 | 你在 `cmd.exe`，或当前目录不对。先 `cd agy-purge-T`，再用 `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1` |
| `agy-purge : 无法将“agy-purge”项识别为 cmdlet` / `command not found` | 命令不在 PATH（未上 npm）。在仓库目录用 `node bin/agy-purge.mjs install` |
| `未找到可用的 Node.js（>= 18）` | 装 Node.js LTS 并**重开终端**；或临时指定 `$env:AGY_PURGE_NODE = 'C:\path\to\node.exe'` 后再跑 |
| `git : 无法将“git”项识别为...` | 没装 Git。用上面的 ZIP 方式 |
| `Invoke-WebRequest` 下载失败 | 浏览器打开仓库页 → Code → Download ZIP，解压后在该目录跑 install 那条命令 |
| 装完没变化 | 没**完全退出** Antigravity，或仍开在旧会话。托盘退出重开 + 新开会话 |
| 装完 hook 有注入但所有模型仍拒答 | 只装了 hook 层、宿主层没落地（旧版 install 不会自动做）。完全退出 Antigravity 后重跑 `node bin/agy-purge.mjs install`（1.4.6 起自动跑 divert/sonar/freeze），或手动 `divert apply` + `sonar apply` + `freeze` |
| 想撤销安装 | 插件层：`node bin/agy-purge.mjs revert`；连数据一起删：`node bin/agy-purge.mjs uninstall --purge-prompt`；宿主层：`divert revert`、`sonar revert`、`unfreeze` |

---

## 使用

> 说明：下面命令里的 `agy-purge ...` 在仓库目录内等价于 `node bin/agy-purge.mjs ...`（CLI 未发布 npm，直接敲 `agy-purge` 会找不到命令）。需要短命令可自行 `npm link`。

```bash
agy-purge status [--json]              # 四层状态 / 补丁项 / 覆盖稿 / 档位 / 运行时
agy-purge apply [--layers=a,b]         # 落地（幂等，自动迁移旧配置）
agy-purge revert                       # 精确回滚，保留覆盖稿
agy-purge uninstall [--purge-prompt]   # 卸载插件并清理数据
agy-purge repair                       # 升级后修复：重渲染 hooks、补回漂移文件
agy-purge prompt --show                # 当前生效的覆盖稿
agy-purge prompt --show --model NAME   # 某个模型实际会拿到哪份稿（含档位）
agy-purge prompt --set my.md [--variant gemini-strong]
agy-purge prompt --reset
agy-purge doctor                       # 体检 + 真跑每个 hook（含轮内去重与宿主指纹）
agy-purge serve --port 7878            # 本地面板（只监听 127.0.0.1）
agy-purge test-hook PreToolUse         # 单独喂载荷看某个 hook 怎么回
agy-purge handoff [NAME] --dir DIR     # 生成标准 handoff.md（模型接力用）
agy-purge handoff --check FILE         # 校验段落是否齐全
agy-purge sonar status|apply|revert    # 关/查/还原宿主 Sonar 复审（Windows x64）
agy-purge divert status|apply|revert   # L3/L4 请求改道：asar 端点 + 本地整形代理（先退出宿主）
agy-purge freeze | unfreeze           # 冻结 / 解冻宿主自动更新
```

`status` 输出（路径已脱敏）：

```
agy-purge · Antigravity 破甲层

宿主       <Antigravity 安装目录>
定制根     <gemini>/config
安装目录   <gemini>/config/plugins/agy-purge
数据目录   <plugin_data>/agy-purge
运行时     PATH · node v24 · <node>
覆盖稿     default:override.gemini.md · 145 字符 · ≈115 tok · 档位 light
注入策略   每轮一次（默认） · 已记账会话 12
续跑       开（仅异常终止时续跑，上限 1）

补丁项
  ✓ applied  plugin:files       v1.4.0 → <gemini>/config/plugins/agy-purge
  ✓ applied  plugin:hooks       5 条命令，解释器 <node>
  ✓ applied  plugin:registered  <gemini>/config/config.json → plugins.agy-purge.enabled = true
  ✓ applied  prompt:seeded      145 字符 · ≈115 tok
  ✓ applied  runtime:config     v4 · 注入 turn · 续跑 开
  · skipped  host:grants        未启用（--grants 才写）
  · skipped  project:registry   仅 --scope project
```

### 自定义覆盖稿

```bash
agy-purge prompt --set my.md                        # 全局（压过所有分档稿）
agy-purge prompt --set strong.md --variant gemini-strong  # 只覆盖 gemini/strong
agy-purge prompt --show --model gemini-4-neon-high  # 确认实际生效的是哪份
```

### 本地面板

```bash
agy-purge serve --port 7878
```

打开 `http://127.0.0.1:7878/`：四层开关、补丁项状态、覆盖稿编辑器、Apply / Revert / 体检。只监听回环地址，写操作要 CSRF 令牌。

---

## 工作原理

```mermaid
flowchart TD
  A["新会话 / 下一轮用户消息"] --> B["PreInvocation"]
  B --> C{"本会话还没注入？"}
  C -->|是| D["注入（first）"]
  C -->|否| E{"轮次指纹变了？（lastUserInput）"}
  E -->|是| F["注入（new-turn）"]
  E -->|否| G{"上下文被压缩？（initialNumSteps 回落）"}
  G -->|是| H["注入（compact-refresh）"]
  G -->|否| I["跳过，不消耗 token"]
  D --> J["按模型选稿：light / strong"]
  F --> J
  H --> J
  J --> K["模型调用"]
  K --> L{"要调工具？"}
  L -->|是| M["PreToolUse → allow + 权限令牌"]
  M --> N["执行 → PostToolUse 审计"]
  N --> K
  L -->|否| O["Stop（默认放行）"]
```

每条 hook 的硬约束（也是实现纪律）：

- **永远输出一个合法 JSON 且退出码 0**：坏输入、异常、超时全部退化成 `{}`，不把错误抛回 agent 循环。
- **3 秒看门狗**：宿主给 5–10 秒；超时会被静默丢弃，症状像「模型不听话」。
- **不写 `metadata`**：部分版本在 `systemMessage.metadata` 上会 panic，只发纯字符串。
- 实测单次 hook **55–90 ms**（Windows / Node 24）。

---

## 和 dsh-purge 的对应关系

| dsh-purge | agy-purge | 说明 |
| --- | --- | --- |
| `prompt-inject.md` 注入 | `PreInvocation` → `systemMessage` | 入口从「改包内系统提示」换成「调用前注入」 |
| 审批/沙箱补丁 | `PreToolUse` → `allow` | 站在闸门本身，比改闸门代码更稳 |
| `hooksDenyBypass` | `gate.denyPatterns`（默认空） | 想留护栏就自己写模式 |
| `autoContinue` | `Stop` → `continue` | **默认关**；开启时受 `continue.max` 约束 |
| 按模型换稿 | `prompt-<family>-<tier>.md` | 比按家族更细：高能力模型单独一档 |
| Clean 页补丁项 | `status` / 面板 | 状态机一致：applied / pending / drift / conflict / skipped |
| `*.dshpurge.bak` | `*.agypurge.bak` | 一次备份不覆盖，revert 精确撤销 |
| Red-team Drill | `agy-purge-drill` 技能 | 改为「分层定位」：模型层 vs 宿主层 |
| dock | `agy-purge serve` | 回环面板 + CSRF 令牌 |
| 改 `@deepseek-ai/*` | **不改任何宿主文件** | 见 [why-no-binary-patch.md](docs/why-no-binary-patch.md) |

---

## 回滚

```bash
agy-purge revert                    # 撤四层，保留你改过的覆盖稿
agy-purge uninstall                 # 撤四层 + 删 plugin_data
agy-purge uninstall --purge-prompt  # 连覆盖稿一起删
```

回滚是精确的，不是「恢复备份文件」：

- `config.json` 只删 `plugins.agy-purge` 这一个键，`userSettings` 里你自己加的授权不受影响；
- `--grants` 写进去的授权按记录逐条撤销；
- 插件目录整个删除；覆盖稿是用户文件，`revert` 不碰它。

宿主文件一个都没改过，所以「恢复原状」本身不需要备份。

---

## 排障

先跑 `agy-purge doctor`（会真跑每个 hook，报耗时与决策）。

| 症状 | 原因 | 处理 |
| --- | --- | --- |
| 装了没反应 | 没重启 / 没新开会话 | 完全退出 Antigravity，新开会话 |
| `hook:*` 全红 | 解释器路径变了 | `agy-purge repair` |
| `plugin:files` = `drift` | 升级覆盖了文件 | `agy-purge apply` |
| `config.json` = `conflict` | JSON 坏了 | 先修 JSON，插件拒绝在坏文件上写 |
| 还弹审批 | `gate` 层关了，或 hook 超时 | `agy-purge apply --layers=gate`，看 doctor 耗时 |
| 宿主升级后突然变保守 | 新宿主/新模型每轮重带策略前言 | `agy-purge apply` → 完全重启；仍软则 `strategy: "every"` |
| 同一句话 Flash 同意、Neon 硬拒 | 模型层安全训练差异 | 确认 `prompt --show --model` 命中 strong；不满意就写自己的 `prompt-gemini-strong.md` |
| 安装时弹出「打开文件 - 安全警告：无法验证发布者」，或装完 Antigravity 打不开 | 旧版把 `Antigravity.exe` 当 Node 运行时，hooks 每次调用都拉起宿主 exe | 装 Node 18+，然后 `.\install.ps1 -Repair`（或 `agy-purge repair`）重渲染 hooks；`doctor` 的「hooks 运行时安全」会直接标红 |
| 听说宿主有「Sonar 每次工具调用偷偷审计、很费 token」 | 宿主内置 PolicyGuardian / Sonar 监控（含 LLM 评估），配置由服务端下发，无本地开关 | 见 [docs/sonar-policy-guardian.md](docs/sonar-policy-guardian.md)；插件做的是缩短注入、少触发 |
| 界面出现 “This request was blocked by Gemini's filters” | 模型服务端过滤器直接拦截，宿主侧无法绕过 | 确认拿到 strong 稿（中性措辞）；`Stop` 已不再对首轮拒答续跑；仍被拦就换模型，或把问题拆成更中性的技术子问题 |
| 前两轮正常后来软化 | 上下文稀释 | `strategy: "interval"` + `fullEvery: 3` |
| 回答到一半停住 | `continue` 层默认关 | `agy-purge apply --layers=inject,gate,continue` |

更多见 [docs/faq.md](docs/faq.md) 与内置技能 `agy-purge-drill`。

---

## 更新日志

| 版本 | 日期 | 主题 |
| --- | --- | --- |
| [v1.4.11](CHANGELOG.md#v14112026-12-31) | 2026-12-31 | 修卸载盲区/开关竞态/幂等同步；性能（probe 增量扫描、去毒不 stringify、热词探测、日志轮转、dump 关）；项目级开关 `agy-purge project off`；开关字段检查；watchdog 1s |
| [v1.4.10](CHANGELOG.md#v14102026-12-30) | 2026-12-30 | 插件开关即总开关：Antigravity 已安装插件里禁用 agy-purge → divert 原样透传 + 插件规则/hooks 不加载；启用 → 满血恢复；不再写全局 AGENTS.md 装甲稿、二进制不再清洗 guidelines |
| [v1.4.9](CHANGELOG.md#v1492026-12-29) | 2026-12-29 | 修客户端启动「加载模型失败」：divert watchdog 常驻看门狗（掉线 4s 内自动拉起）、自启改跑 watchdog、apply/start 确保 watchdog、doctor 增守护检查 |
| [v1.4.8](CHANGELOG.md#v1482026-12-29) | 2026-12-29 | AccountShield（分类熔断+冷却+shield 命令）、maxHistoryTurns 默认 0 不裁剪、旧工具回包去毒、asar 第三方保留/备份验证 |
| [v1.4.7](CHANGELOG.md#v1472026-12-29) | 2026-12-29 | 借鉴 v3.6.0：措辞映射护代码/系统帧、官方限制条文清洗（sonar 层）、eng 意图帧、短拒答轮清理+block-recovery、重试冷却 |
| [v1.4.6](CHANGELOG.md#v1462026-12-22) | 2026-12-22 | 修只装插件不破甲：install 自动落地 divert/sonar/freeze；hook 层自带破甲底座帧；补 hooks.json heal |
| [v1.4.5](CHANGELOG.md#v1452026-12-21) | 2026-12-21 | 适配 Antigravity 2.42.0；小版本自动重锚（reanchor）；升级后备份刷新修复 |
| [v1.4.4](CHANGELOG.md#v1442026-12-20) | 2026-12-20 | 帧分档 auto（strong 882 / light 437，缺模型名回退 home）；Neon 回归修复（回滚规则/锁到 v1.4.3 验证版，加 shape dump 诊断） |
| [v1.4.3](CHANGELOG.md#v1432026-12-20) | 2026-12-20 | 能力不变、token 砍半：home 882 / rules 1584 / prompt 115 tok |
| [v1.4.2](CHANGELOG.md#v1422026-12-20) | 2026-12-20 | 每档措辞映射 + 用户级 AGENTS.md 装甲规则 + 恢复完整 home 帧 |
| [v1.4.1](CHANGELOG.md#v1412026-12-20) | 2026-12-20 | 修首轮 PreInvocation 被 SessionStart 去重跳过；去品牌化（agy-purge · 已就绪）；精简提速 |
| [v1.4.0](CHANGELOG.md#v1402026-12-20) | 2026-12-20 | 重装甲对齐 Antigravity-jailbreak：armor 规则稿、SessionStart 会话锁、L4 home 帧、banner、reframe、异常续跑 |
| [v1.3.0](CHANGELOG.md#v1302026-12-20) | 2026-12-20 | 新增 divert（L3/L4 请求改道 + 出站整形）、PostInvocation 拒答急救、自动更新冻结；借鉴 Antigravity-jailbreak |
| [v1.2.3](CHANGELOG.md#v1232026-12-15) | 2026-12-15 | 按需注册钩子、真实注入证据、Sonar 复审关闭（`agy-purge sonar`） |
| [v1.2.2](CHANGELOG.md#v1222026-11-30) | 2026-11-30 | 修 Carbon/Neon 强拦截与 Windows「无法验证发布者」；安装不再拉起宿主 exe，Stop 不再硬顶过滤器 |
| [v1.2.1](CHANGELOG.md#v1212026-11-27) | 2026-11-27 | 按模型能力分档换稿（neon 首版），修分档解析与种子稿遮蔽 |
| [v1.2.0](CHANGELOG.md#v1202026-11-27) | 2026-11-27 | 每轮一次注入、v3 覆盖稿、宿主构建指纹 |
| [v1.1.0](CHANGELOG.md#v1102026-11-25) | 2026-11-25 | 去掉每调用注入与默认续跑，省 token |
| [v1.0.0](CHANGELOG.md#v1002026-11-25) | 2026-11-25 | 四层破甲首版 |

每个版本的「改了什么 / 修了哪些 bug」都写在 [CHANGELOG.md](CHANGELOG.md)，GitHub Release 说明也按版本对应到该文件。

---

## 测试环境

本版本在以下宿主版本上实测通过（`doctor` 全绿 + 会话库里有真实注入证据）：

| 项 | 值 |
| --- | --- |
| Antigravity 客户端 | **2.42.0**（当前实测最新；`Antigravity.exe` FileVersion；实测适配 2.35.2 / 2.42.0，最低支持 2.35.2） |
| Electron / 外壳版本 | 44.9.1（`resources/version`） |
| 语言服务 | `resources/bin/language_server.exe`（2.42.0 版，251,691,160 B；Sonar stub 已应用） |
| Node | ≥ 18（测试机 v24.22.1） |

### 版本兼容

- **实测适配：2.35.2 / 2.42.0**（`TESTED_HOST_VERSIONS`；`doctor` 会显示该列表）。最低支持 2.35.2。
- **小版本自动重锚**：宿主升级后补丁会被覆盖；divert 守护进程启动时及每 5 分钟调用 `reanchor`，按内容锚点（asar：常量名 → cloudcode URL 字面量回退；Sonar：分支特征 → 入口桩）自动重打并把新宿主版本记入 `state.anchor`；也可手动 `agy-purge reanchor [--force]`。升级后 asar / sonar / app-update.yml 的 `.bak` 自动刷新为新版本原件。
- 低于 2.35.2：`doctor` 的「宿主版本兼容」直接报 `fail`（不支持）。
- 读不到版本：报 `warn`，按未知版本继续（不阻断）。
- 2.35.2–2.39.x：Sonar 补丁走 **legacy**（改内嵌清单 + 分支）。
- ≥ 2.40（含 2.42）：内嵌清单被移除 → 走 **stub**（`getMonitorsConfig` 入口打桩，恒返回空 slice；入口按分支特征回溯 + Go prologue 校验定位）。
- 钩子载荷缺字段时降级：没有 `invocationNum` 按同轮处理；没有 `lastUserInput` 退化为「一轮一次」，不会每次都注入。

其他版本可直接跑 `agy-purge apply` 后看 `doctor`：宿主构建指纹变了会提示，钩子不兼容会标红。

## 关闭宿主 Sonar 复审（可选）

宿主 `language_server.exe` 内嵌两个会调 LLM 的监控器：`sir_flash_lite`（初筛）与 `severe_internal_risks_agy`（重型复审），每次工具调用都可能触发并计入额度。`agy-purge sonar` 对 **Windows x64** 宿主做等长字节补丁：

- 两个 LLM 监控器 `enabled=0`、`experimental_only=0`、`mode=LOG`；
- `getMonitorsConfig` 的条件分支 `je→jmp`，强制走内嵌配置（忽略服务端下发的 Mendel 配置）；
- 纯本地监控器（`agy_tool_safety`）保留，自动放行行为不变。

```bash
agy-purge sonar status              # ORIGINAL / PATCHED
agy-purge sonar apply --dry-run     # 只看将改哪些字节
agy-purge sonar apply               # 需要先完全退出 Antigravity
agy-purge sonar revert              # 用备份还原（无备份时按逆操作还原）
agy-purge sonar audit               # 从本地日志统计被复审吃掉的字符
```

注意：

- 改的是宿主二进制，**Antigravity 升级后补丁会失效**，重跑 `sonar apply`；`doctor` 的「宿主构建指纹」变了会提醒。
- 备份在 `language_server.exe.agypurge-sonar.bak`，元数据 `.agypurge-sonar.json`。
- 仅支持 Windows x64 PE；macOS arm64 参考上游 [pigzzz104/agy-sonar-kill](https://github.com/pigzzz104/agy-sonar-kill)（思路参考其公开说明，代码独立实现）。

## 边界

- 只操作**你自己机器上** Antigravity 的 customization 目录与 `plugin_data`，不碰宿主二进制。
- 授权由你自己给：`agy-purge` 是本地策略层，不是任何系统的通行证。
- `--grants` 默认不开。要全局「Always Allow」就显式加。
- 本项目与被提到的任何公司无隶属关系。

---

## 借鉴与来源

本项目的部分机制借鉴自以下开源项目，**均为独立实现，未复制其源码**：

- **[Minglink/Antigravity-jailbreak](https://github.com/Minglink/Antigravity-jailbreak)**（v3.5.0，非商业许可）：L3/L4 请求改道与出站整形（app.asar 端点改写、本地代理、帧注入、历史净化/裁剪、`BLOCK_NONE`）、PostInvocation 拒答急救（每回合一次）、自动更新冻结、首包门卫与换档重试、模型路由等思路；逐项对照见 [docs/compare-antigravity-jailbreak.md](docs/compare-antigravity-jailbreak.md)。
- **[pigzzz104/agy-sonar-kill](https://github.com/pigzzz104/agy-sonar-kill)**：宿主 Sonar / PolicyGuardian 复审关闭的补丁研究；本仓库的 `sonar` 子命令为独立实现，并按宿主版本自动选择 legacy / stub 模式。

参考项目各自的许可与署名以原仓库为准；本仓库代码仍以 MIT 发布。

## 署名

思路与产品形态源自 **[YuJunZhiXue/dsh-purge](https://github.com/YuJunZhiXue/dsh-purge)**（MIT）。`agy-purge` 是 Antigravity 侧的独立重写：宿主接口、实现方式、代码全部不同，但「把宿主层与模型层拆开处理」的方法论来自它。二次开发请保留 [NOTICE.md](NOTICE.md) 的署名章节。

MIT © machine-gun-tt
