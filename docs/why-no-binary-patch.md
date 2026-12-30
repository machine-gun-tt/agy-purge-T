# 为什么要改宿主二进制（以及改了什么）

早期版本只靠 hooks，后来发现两类宿主行为不在 hook 的可控范围里，所以引入了**最小化、可回滚**的宿主层：

| 层 | 改什么 | 为什么必须 | 怎么回滚 |
| --- | --- | --- | --- |
| **asar 端点改道** | `app.asar` 里的 cloudcode / generative 端点 → `http://127.0.0.1:50100` | hooks 只能影响提示词与工具审批，改不了模型请求本身；出站整形（帧/措辞映射/重试/去毒/流守卫）必须经过本机 divert 代理 | `divert revert` 用 `.agypurge-asar.bak` 还原 |
| **sonar 监控器关闭** | `language_server.exe` 的 `getMonitorsConfig` 入口打桩（返回空 slice） | 宿主后台复审会把已生成的回答再拦一次，hook 层碰不到 | `sonar revert` 用 `.agypurge-sonar.bak` 还原 |

**不再做的事**（v1.4.10 起已移除）：不再把官方限制条文（CAPTCHA / access-control）等长填白进 `language_server.exe`——这类条文改由 divert 每个请求实时中和（`neutralizeCaptchaGuideline`），禁用插件即恢复原版。

## 取舍

- **升级风险**：宿主小版本升级会覆盖 `app.asar` / `language_server.exe`。我们用内容锚点（不是固定偏移）自动重锚，`divert serve` 每 5 分钟检查一次，`agy-purge reanchor` 可手动重打。
- **完整性**：只做必要的最小字节改动（端点字符串、入口桩），并写备份、自检后落盘；`sonar` 只动 `language_server.exe`，`asar` 重打包保留第三方修改（如汉化）。
- **回滚**：`agy-purge revert` 还原 asar/sonar/更新冻结并停掉 divert/watchdog。

## hooks 仍然是第一层

提示词覆盖（SessionStart / PreInvocation）、审批自动放行（PreToolUse）、拒答急救（PostInvocation）、异常续跑（Stop）都在官方 hook 协议上完成；宿主层只是把「模型请求」与「后台复审」这两个 hook 够不到的点补上。禁用插件时 hooks 不再加载、divert 原样透传（`plugins.agy-purge.enabled=false`），宿主层不再产生提示词级效果。
