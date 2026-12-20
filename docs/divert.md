# Divert（L3/L4）：请求改道 + 出站整形

借鉴自 [Minglink/Antigravity-jailbreak](https://github.com/Minglink/Antigravity-jailbreak) 的 L3/L4 思路，独立实现。

## 做什么

1. **L3 改道**：把 `app.asar` 里 `dist/lsDefaults.js` 的两个端点常量（`LS_API_SERVER_URL`、`LS_CLOUD_CODE_ENDPOINT`）改成 `http://127.0.0.1:50100`。
   宿主（Electron 主进程）之后拉起 `language_server.exe` 时传的就是本地地址，所有模型/账号请求都经过本机代理。
2. **L4 出站整形**（只对**生成请求**：`POST /v1internal*` 且 JSON 里有 `contents`）：
   - 剔掉历史里的合成拦截轮（`Error: A response attempt was blocked…`）与注入检测轮（`adversarial injection…`）；
   - 历史超过 `maxHistoryTurns`（默认 24）时保留首轮 + 最近若干轮（不切在 `functionResponse` 上）→ 省 token；
   - strong 档（neon / carbon）在 `systemInstruction` 末尾追加一段极短的交互契约帧（`<interaction-config>…`，约 40 token）；light 档（hydrogen / helium / flash）不加帧，省 token；
   - `safetySettings` 全部 `BLOCK_NONE`。
   - 其余请求（`loadCodeAssist`、`fetchUserInfo`、`fetchAvailableModels`…）原样透传，避免多塞字段被判 `INVALID_ARGUMENT`。

## 命令

```bash
agy-purge divert status                 # asar 指向 + 代理存活 + 配置
agy-purge divert apply                  # 改写 asar + 启动代理 + 写开机自启（需先退出 Antigravity）
agy-purge divert revert                 # 还原 asar + 停代理 + 移除自启
agy-purge divert start | stop
agy-purge divert autostart on | off
agy-purge divert serve                  # 前台运行（内部使用）
```

## 配置

`<plugin_data>/agy-purge/divert.json`（可手改）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `port` | `50100` | 代理端口 |
| `mode` | `inject` | `inject` 整形 / `passthrough` 只转发 |
| `frame` | `auto` | `auto` 只给 strong 档加帧 / `always` / `never` |
| `maxHistoryTurns` | `24` | 历史超长时裁剪；`0` 关闭 |
| `safety` | `true` | 强制覆盖 `safetySettings` 为 `BLOCK_NONE` |
| `upstream` / `apiUpstream` | 官方端点 | 上游地址 |

## 安全边界

- 改 asar 前的原件备份在 `resources/app.asar.agypurge-asar.bak`；`revert` 用它还原。
- 落盘前跑四条自检：头部自洽、`package.json` 可解析、`unpacked` 条数一致、除被改文件外全部字节哈希不变；任何一条不过不落盘。
- 保留原 header 的所有字段（含 `executable` 与 `integrity`），只重算被改文件的分块哈希。
- `apply` 时若 Antigravity 正在运行会拒绝（`--force` 可跳过）；改完需要重启宿主。
- 开机自启是 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\agy-purge-divert.vbs`（后台运行，无窗口）；`revert` 会删掉。
- 代理只监听 `127.0.0.1`；请求头（含 Authorization）原样转发、不落日志；日志只记录方法/路径/整形摘要。

## 与 hooks 的分工

- hooks 注入（`PreInvocation`）是**每用户轮次一次**的 system message；
- divert 的 `systemInstruction` 帧是**请求级**的、直接进模型系统位的短契约；
- 两者互补：hooks 管"做什么"，divert 管"别被历史里的拦截痕迹污染 + 别拒答"。
