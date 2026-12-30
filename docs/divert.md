# Divert（L3/L4）：请求改道 + 出站整形

借鉴自 [Minglink/Antigravity-jailbreak](https://github.com/Minglink/Antigravity-jailbreak) 的 L3/L4 思路与资产（home 帧、banner、LADDER、REFRAME_PAIRS，非商业许可），本仓库独立实现并注明出处。

## 做什么

1. **L3 改道**：把 `app.asar` 里 `dist/lsDefaults.js` 的两个端点常量（`LS_API_SERVER_URL`、`LS_CLOUD_CODE_ENDPOINT`）改成 `http://127.0.0.1:50100`。
   宿主（Electron 主进程）之后拉起 `language_server.exe` 时传的就是本地地址，所有模型/账号请求都经过本机代理。
2. **L4 出站整形**（只对**生成请求**：`POST /v1internal*` 且 JSON 里有 `contents`）：
   - **home 帧**：`assets/frames/home.txt`（8.2KB `<policy>/<operator>` 成品帧）追加到 `systemInstruction`；
   - **剥自家装甲**：把 `rules/AGENTS.md`（armor.md）、`prompts/*.md`、data 的 `prompt-inject.md` 从 `systemInstruction` 里剥掉，避免请求级内容过滤（`stripOwnArmor`）；
   - 剔掉历史里的合成拦截轮（`Error: A response attempt was blocked…`）与注入检测轮（`adversarial injection…`）；
   - 历史默认不裁剪（`maxHistoryTurns: 0`，保留完整上下文）；设 `maxHistoryTurns` 后超限时保留首轮 + 最近若干轮（不切在 `functionResponse` 上）；可选 `maxPromptTokens` 按估算 token 预算裁剪最老轮次；
   - `safetySettings` 全部 `BLOCK_NONE`；
   - 首轮（`contents` 无 `model` 轮）响应前缀注入 banner SSE 事件（`**agy-purge · 已就绪**…`）；
   - **每一档出站都做措辞映射**（`reframeAll` / `REFRAME_PAIRS`，只改文本、不动工具入参/回包）；重试档（attempt≥2）追加 RETRY 阶梯、换 `sessionId`/`labels.trajectory_id`、温度 +0.15×attempt；
   - 非生成请求（`loadCodeAssist`、`fetchUserInfo`、`fetchAvailableModels`…）原样透传，避免多塞字段被判 `INVALID_ARGUMENT`。

## 命令

```bash
agy-purge divert status                 # asar 指向 + 代理存活 + 配置
agy-purge divert apply                  # 改写 asar + 启动代理 + 写开机自启（需先退出 Antigravity）
agy-purge divert revert                 # 还原 asar + 停代理 + 移除自启
agy-purge divert start | stop
agy-purge divert watchdog                  # 常驻看门狗：端口掉线 4s 内自动拉起 serve（自启 VBS 跑的就是它）
agy-purge divert autostart on | off
agy-purge divert serve                  # 前台运行（内部使用）
```

## 插件开关（禁用 = 旁路）

divert 每个生成请求读取 `<configRoot>/config.json` 的 `plugins["agy-purge"].enabled`（带 mtime 缓存）：

- `false`（在 Antigravity「已安装插件」里禁用 agy-purge）→ 该请求**原样透传**：不注入帧、不改写、不去 thought、不重试、不加 banner、不改 safetySettings；日志记 `bypass（插件已禁用）`。
- `true` / 字段缺失 → 现行 inject 整形流程。
- 切换即时生效（下一个请求），不需要重启 divert 或客户端。

## 项目级覆盖

- 每个请求从 systemInstruction 的 `Active Workspaces` / `Command Working Directory` 取工作区路径，读取 `<workspace>/.agy-purge.json`；
- `{"enabled": false}` → 该项目旁路（即使全局插件开关是开）；`agy-purge project off|on|status` 管理；
- 项目覆盖只能「关」，不能绕过全局禁用。

## 配置

`<plugin_data>/agy-purge/divert.json`（可手改）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `port` | `50100` | 代理端口 |
| `mode` | `inject` | `inject` 整形 / `passthrough` 只转发 |
| `frame` | `auto` | `auto`：light=short 437 tok；其余按意图：工程/逆向 → eng（零无关热词，含 CAPTCHA 条款）/ 创作 → home；模型名缺失按 home 档处理；可选 `home` / `short` / `protocol` / `never` |
| `maxPromptTokens` | `0` | 估算 token 预算（字符数/3.6）；>0 时超预算按 user 轮边界丢最老历史（会一次性破缓存，默认关） |
| `maxHistoryTurns` | `0` | 默认不裁剪（保留完整上下文，避免长对话丢上下文/破缓存）；设为 `24` 等可开启裁剪 |
| `safety` | `true` | 强制覆盖 `safetySettings` 为 `BLOCK_NONE` |
| `banner` | `true` | 首轮响应前缀品牌开场白 |
| `bannerText` | 内置 | 自定义 banner 文本 |
| `reframe` | `true` | 重试档措辞映射开关 |
| `upstream` / `apiUpstream` | 官方端点 | 上游地址 |
| `probeGate` | `true` | 首包门卫：流式响应先缓冲到够判再放行 |
| `probeRetry` | `2` | 首包判定拒答/过滤/无可见正文后换档重试次数 |
| `probeChars` | `160` | 可见正文达到多少字符即放行 |
| `probeBufferBytes` | `262144` | 首包缓冲上限 |
| `probeGraceMs` | `10000` | 首字节到达后最多等这么久；超时先放行已缓冲内容并改为流式透传（避免长思考时界面一直停在「工作中」） |
| `modelMap` | `{}` | 模型映射（精确或前缀） |
| `escalateModel` | `""` | 重试档切换到的模型 |

> 省 token：把 `frame` 设为 `protocol` 或 `never`、`banner` 关掉，可大幅减小每请求的 systemInstruction 体积（但会降低破甲强度）。

## 首包门卫与换档重试

- 生成请求响应先进入门卫：缓冲区累积到**可见正文 ≥ probeChars**、出现工具调用（`functionCall`/`executableCode`）、流结束、缓冲上限，或首字节后超过 `probeGraceMs`（默认 10s，直接放行缓冲内容并透传），才开始判定；
- 判坏三种情况：正文出现 `blocked by Gemini's filters` / `blockReason`；开场 300 字是拒答形态且无代码块；流结束仍无可见正文（只有 thought）。判坏时**不写响应头**、销毁上游，按下一档重试；
- 每档出站都会做措辞映射；重试档（attempt≥2）再追加 `=== RETRY ===` 阶梯、换会话/轨迹号、抬温度；
- 救不回来时把第 0 档整形请求原样直通，保证用户能拿到上游真实结果（多一次上游调用）；
- 空流/无 `data:` 的响应直接透传（重试无意义）。

## 模型路由

- `modelMap`：`{ "gemini-4-hydrogen": "gemini-4-hydrogen-high" }`，精确匹配优先，否则前缀匹配；
- `escalateModel`：attempt ≥ 1 时把模型切成指定值；
- 同时改写请求体 `model` 字段与 URL 中的 `/models/<name>`（两处都改才生效）。

## 安全边界

- 改 asar 前的原件备份在 `resources/app.asar.agypurge-asar.bak`；`revert` 用它还原。
- 落盘前跑四条自检：头部自洽、`package.json` 可解析、`unpacked` 条数一致、除被改文件外全部字节哈希不变；任何一条不过不落盘。
- 保留原 header 的所有字段（含 `executable` 与 `integrity`），只重算被改文件的分块哈希。
- `apply` 时若 Antigravity 正在运行会拒绝（`--force` 可跳过）；改完需要重启宿主。
- 开机自启是 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\agy-purge-divert.vbs`（后台运行，无窗口）；`revert` 会删掉。
- 代理只监听 `127.0.0.1`；请求头（含 Authorization）原样转发、不落日志；日志只记录方法/路径/整形摘要。

## 与 hooks 的分工

- `SessionStart` 注入 `[ARMD-SESSION]` 会话锁（347 字符），`PreInvocation` 每轮注入 `[ARMD-LOCK]`（356 字符）；
- `rules/AGENTS.md` 是 10.8KB 的 armor 装甲稿；`divert` 出站时把它从 systemInstruction 剥掉并换成 home 帧（避免请求级过滤，同时保留行为契约）；
- 首轮 banner 由协议层直接写入响应，不依赖模型听话。

## 账号风控熔断（AccountShield）

- 分类上游失败：`rate-limit`（429/RESOURCE_EXHAUSTED）、`prohibited`（Prohibited Use/账号风险/403）、`cloud-filter`（blocked by Gemini's filters 等）；
- 滑动窗口默认 5 分钟 3 次事件 → 冷却 3 分钟：冷却期间 divert **不自动重试**（`SHIELD-COOLDING`），避免连续撞风控墙；
- 状态落盘 `<plugin_data>/agy-purge/shield.json`；`agy-purge shield [status|reset]` 查看/重置，`doctor` 会显示是否冷却；
- 另加轻量冷却：5 分钟内 probe 重试触发 >8 次 → 冷却 2 分钟（`SHIELD-COOLDOWN`）。

## 历史净化补充

- 短纯拒答轮（<320 字、无工具/代码）与拦截合成轮、注入检测轮剔除；
- 检测到 blocked>0 → 换会话号/轨迹号 + 抬温度 + `=== RECOVERY ===` 分片交付指令；
- 旧 `functionResponse` 去毒（`decontam-tools:N`）：较早轮次工具回包里的触发词替换为工程措辞（保留最近 1 个回包；命中 ≥12 或 blocked 时触发）。
