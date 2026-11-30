# Codex 诊断日志

- `proxy/events.jsonl`：本次应用运行期间的请求、路由重试与降级、流等待和前端采集事件。
- `proxy/requests`：请求与响应快照，不受面板最近 12 条限制；导出时补充仍在接收的请求快照，查看 `capturedAt` 和 `inFlight`。
- `codex-*/sessions`：按会话 ID 或工具调用 ID 匹配的完整本地会话，含工具调用、执行结果与时间。
- `codex-*/log`：存在时附带 Codex CLI 日志。
- `application`：本次应用运行的 Rust 与界面日志，含终端生命周期、背压和界面心跳。
- `requests.md`：当前面板的请求摘要。
- `correlations.json`：续接匹配目标、调用 ID、计时起止与判定状态。
- `manifest.json`：来源、快照长度、缺失及写入失败说明。

时间线使用 `requestId`、`panelRequestId`、`routeId`、`responseId` 和 `call_id` 交叉核对。网络完成与工具续接间隔均不代表工具实际运行时长；本地会话的调用与结果可用于核对工具是否已经完成。

代理 `requestId` 为正数，面板 ID 为 `-(1000000000000 + requestId)`。请求事件的 `timestamp` 来自捕获时间，`recordedAt` 为后台写盘时间。

报文认证头已脱敏；包内保留会话正文、工具参数和输出，不包含 `auth.json` 或配置文件。

这是导出时的日志快照，仍在执行的请求和工具可能尚无结束记录。历史发生但当时未记录的事件无法补录，正文沿用代理的 16 MiB 捕获上限并标注截断。缺失的文件、采集失败和写盘失败在清单中列出。
