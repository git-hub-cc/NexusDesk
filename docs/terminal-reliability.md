# 终端挂起修复与排障

## 现场依据

2026-11-24（日志时区 UTC+8），Codex 会话出现 111382 ms、159935 ms 的输出队列阻塞。13:36:02 关闭时，子进程等待已经结束，但会话关闭未完成。Windows 在 13:36:31 记录 AppHangXProcB1，等待对象为 conhost.exe。这支持 ConPTY 释放阻塞的判断；首次输出停滞的具体触发点仍需要新增日志或线程转储确认。

## 调度与资源生命周期

- `start_terminal` 使用异步命令和 `spawn_blocking`，启动检测、创建 PTY、启动进程不会占用界面命令线程。
- 全局会话表仅负责查找、插入和移除。输入和 resize 分别获取会话内 writer/master 的引用，释放全局锁后执行 I/O。Windows Job Object 表同样先移除记录，再执行进程终止。
- `close_terminal` 是异步命令，先关闭前端输出通道，再移除会话。Session 析构整体转移资源到独立线程，后台执行进程树终止、子进程等待及 PTY 释放。窗口关闭和应用退出复用此析构路径。
- 前端输出通道关闭后，读取线程继续读取并丢弃余下输出，直到 EOF 或读取错误；避免管道未排空而阻塞 ClosePseudoConsole。后台先释放输入 writer，再释放 master 控制句柄。
- 关闭命令返回表示会话已经移除，后台资源清理可能仍在进行。`cleanup worker complete` 表示清理线程已交还资源；若 `master_refs` 或 `writer_refs` 大于 1，最终释放由仍持有引用的 I/O 工作线程承担。
- 窗口关闭标记与启动登记共用生命周期锁。启动期间窗口已关闭时，拒绝登记会话，先启动读取线程排空输出，再后台终止进程并释放资源。
- 应用退出禁止新启动，并等待已接受的启动收尾及所有会话的进程终止调用完成（包括已移出会话表的会话）；不等待子进程回收或 PTY 释放。`terminal shutdown termination complete` 表示终止调用已结束，终止失败仍会单独记录，底层终止或启动调用阻塞时退出仍可能等待。
- 操作超时告警只用于观察，不伪装成系统调用已经取消。若底层调用永久阻塞，相关工作线程仍可能留存，但不再占用全局会话锁或界面线程。
- ConPTY 启动光标查询尚未收到终端响应时，系统关闭仍可能停滞；后台隔离和 cleanup 告警覆盖此边界，不向正常应用输入中注入伪造响应。真实运行测试先完成该启动握手。

## 高频事件合并

| 事件 | 策略 | 保证 |
| --- | --- | --- |
| 输入、粘贴、终端协议响应 | 合并同一轮及等待前次写入期间的输入，串行发送 | 保留所有字节及顺序，包括 Ctrl+C；关闭后不再发送待写入内容 |
| 输出解析确认 | 同一微任务周期发送一次累计确认；已有请求在途时继续累计 | 不因合并遗漏解析批次；本地及 SSH 均使用本地终端通道 ID 确认 |
| resize | 复用单请求串行队列，读取最新布局；拖动期间延后到释放时提交，相同行列不重复提交 | 在途 resize 完成前不改变网格，最终布局不遗漏 |
| 后端输出 | 保留 8 ms / 16 KiB 批处理、4 批在途上限、有界队列 | 正常会话不丢弃输出；关闭后才进入排空丢弃模式 |

## 日志

日志仍位于 `%USERPROFILE%\.nexus\logs\日期\`。Rust 和 console 日志按既有机制轮转。通过终端 `id` 串联前后端；进程相关日志同时带 PID。新增日志不记录输入正文、命令正文或输出正文。

| 日志关键词 | 用途 |
| --- | --- |
| `session startup begin` / `session started` | 启动起止、PID、初始尺寸及耗时 |
| `session resize begin` / `session resize complete` | resize 起止、目标尺寸、错误及耗时 |
| `session input complete` | 慢写入、失败写入和 Ctrl+C 的字节数与耗时 |
| `session operation stalled` | startup/input/resize/cleanup 超过 5 秒后每 5 秒告警 |
| `session output acknowledgement stalled` / `resumed` | 发送批次、已解析批次、等待时间和恢复状态 |
| `session output backpressure` | 读取线程实际等待输出队列的耗时（恢复后记录） |
| `Terminal interrupt queued` | 前端收到 Ctrl+C，尚待发送的字符数 |
| `Terminal IPC stalled` / `completed` / `failed` | 前端请求超过 5 秒、慢请求完成或失败 |
| `session detached` | 会话已从全局表移除，不代表资源已完全释放 |
| `session cleanup worker begin` / `child wait begin` / `child wait complete` | 后台清理及进程等待阶段 |
| `session PTY release begin` / `cleanup worker complete` | PTY 释放阶段，包含引用计数 |
| `session output drain begin` / `output ended` | 关闭后的排空过程、累计及丢弃字节数 |
| `session output read ended` | 读取错误类型和 Windows 错误码 |

排查时先找同一 ID 最后一个 begin 和缺失的 complete，再对照 stalled 日志：

1. 前端记录 Ctrl+C，但后端没有 input complete：检查 input/IPC stalled。
2. acknowledgement stalled 的 parsed 不增长：检查 WebView 心跳、长任务和 IPC 告警。
3. child wait complete 后停在 PTY release begin：重点检查 conhost 和输出 drain/ended。
4. 清理线程完成但 refs 大于 1：检查同 ID 尚未完成的 input 或 resize。
5. 若再次出现系统“未响应”，保留日志并对 NexusDesk 和对应 conhost 抓取线程转储；单靠时间戳不能确定具体系统调用栈。

## 验证

- 前端终端交互回归覆盖启动探测响应、累计确认合并、输入顺序及 Ctrl+C、在途输入合并、resize 合并和慢 resize 时输出继续解析。
- Rust 回归覆盖有界输出顺序、关闭确认通道后解除队列等待、前端关闭后持续排空，以及 Windows 真实 ConPTY 输出期间关闭后快速返回并最终读到 EOF。
- 项目检查：`npm run build`、`cargo fmt --check`。
- 压力验收：两个终端并行，一路持续输出，一路运行 Codex；反复拖动终端尺寸、关闭输出会话并新建终端，检查页面响应和上述清理日志。

本机 Cargo 测试二进制生成在 `target/debug/build/.../out`，直接启动可能因运行时 DLL 搜索失败返回 `0xc000007b`。验证时可将测试 EXE 复制到已有语音运行时 DLL 的 `target/debug/deps` 再执行相同测试过滤器；这属于测试启动环境问题，不能把它记为测试通过。
