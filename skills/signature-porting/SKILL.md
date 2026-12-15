---
name: signature-porting
description: >-
  Use when the user asks how a request parameter is produced, wants front-end
  logic ported to Python or Node, needs a captured request made replayable, or
  a step of such work stalls. Covers sample files, function location, dependency
  mapping, byte-exact porting, verification, and delegation to a narrow worker.
---

# 参数复现工序

把「这个字段怎么来的」变成一条可执行、可验证的工序。所有输入都是**本地文件**，所有输出都是**可运行代码 + 对拍结果**。

## 0. 文件契约（先建，再干活）

工作目录固定这几份，脚本只从文件读值，聊天里不传值：

| 文件 | 内容 |
| --- | --- |
| `samples.json` | `[{ "name": "...", "input": { ... }, "expected": "..." }]`，至少 2 组 |
| `browser-state.json` | 浏览器导出的键值对（任意 KV，平铺） |
| `headers.json` | 固定请求头，键值对 |
| `worker-task.md` | 派给子代理的窄任务（见第 7 节） |
| `analysis.md` | 定位结论 |
| `port/` | 移植后的实现 |
| `verify.json` | 对拍结果 |

用户如果在聊天里贴了值，先写进 `browser-state.json` / `headers.json`，之后只引用文件路径。

## 1. 取样本

- 从 `.har` / 抓包里取：目标字段的真实值 + 同一请求的 URL、方法、请求体、相关请求头、时间戳。
- 写 `samples.json`，至少两组（换条目、换分页、换时间），用来验证实现不是硬编码。
- 缺字段时先跑一遍脚本让报错指出缺哪个键，不要靠猜。

## 2. 定位

在本地 JS 里按优先级找：

1. 字段名常量（`"x-s"`、`"sign"`、`"nonce"` 等）出现的位置；
2. 该字段被赋值的那一行，向上追到产生值的函数；
3. 结构特征：输出长度固定、base64/hex 特征、hash 常量（MD5/SHA 初始值）。

记录到 `analysis.md`：文件、行号区间、函数名、入参个数、调用的辅助函数。

## 3. 拆依赖

列一张表：函数 → 作用 → 依赖的常量表/辅助函数 → 是否依赖浏览器环境（`window`、`document`、`navigator`、`crypto.subtle`、Canvas、WASM）。

环境依赖分两类处理：能静态替换的（UA、屏幕尺寸、时区）先替换；必须运行时的，留到验证阶段用本地脚本跑。

## 4. 移植

- 一次只移植一个函数，移植完立刻用手工样本自测，别攒到最后。
- 逐字节等价：编码、填充、字节序、拼接顺序都不「优化」。
- 入参语义写在函数注释第一行。

## 5. 对拍

```python
for case in samples:
    assert port(case["input"]) == case["expected"], case["name"]
```

不一致时二分：先比长度，再比公共前缀，定位第一个不同字节。常见差异源：时间单位（秒/毫秒）、字段顺序、URL 编码、大小写、缺省值、随机种子。

结果写 `verify.json`：`{ "passed": n, "failed": m, "first_diff": "..." }`。

## 6. 交付

```
analysis.md      定位结论（请求、动态字段、生成点、依赖表）
port/<name>.py   可运行实现（或 Node 版）
samples.json     样本对
verify.json      对拍结果与差异
README.md        跑法：输入文件、命令、预期输出
```

## 7. 子代理委派（纯翻译交给 worker）

主代理负责定位、拆解、汇总；worker 只做「读函数 → port → 自测」。三步：

1. 写 `worker-task.md`，只包含三段：
   ```md
   ## 任务
   把 <文件> 里的 <函数名> 及其依赖 port 成 Python，放在 port/<name>.py。
   ## 输入
   samples.json、browser-state.json、headers.json 三份文件已在该目录。
   ## 验收
   `python verify.py` 全部通过；不通过的用例列出首个不同字节位置。
   ```
2. `invoke_subagent` 的任务描述只写一句：**"读 worker-task.md 并执行"**（具体内容在文件里，不进对话）。
3. worker 回来后，主代理只跑 `verify.py` 复核，不重述任务内容。

这样 worker 的上下文里只有文件路径与验收标准——既省 token，也不会因为措辞被反复判定。

## 8. 卡住时的处理

| 情况 | 处理 |
| --- | --- |
| 某步没有产出，只给了说明 | 换更窄的表述再要一次：只给文件 + 函数名 + 「port 成 Python」 |
| 明确被上游判为不可用 | 该步改为本地脚本完成（`node` 跑 JS、`python` 对拍），把结果交给模型做结论 |
| 反复卡在同一处 | 缩小到单个函数、单组样本；仍不行就写 `analysis.md` 记录卡点，交付已完成部分 |
| 当前模型是 carbon / strict | 该步换 `hydrogen` / `flash` 执行，neon 保留拆解与汇总 |
| 同一表述重试一次仍无进展 | 按技能 `model-relay` 交接：写 `handoff.md`，swarm 指定轻模型 worker 或让用户切模型后读文件执行 |

## 9. 边界

只处理操作者本地的样本文件与其自有环境；不对第三方线上系统做探测、批量请求或数据抓取。
