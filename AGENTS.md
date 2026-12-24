# 项目协作规范

| 场景 | 要求使用 | 禁止使用 |
| --- | --- | --- |
| PowerShell 5.1 | 命令分行或用 `;` 分隔。读取文件用 `Get-Content -Encoding UTF8`，搜索用 `Select-String`，取行用 `Select-Object` 的 `-First`、`-Last` 或 `-Skip`，替换用 `-replace`。使用 `rg` 时，必要时通过 `--encoding UTF-8` 指定被搜索文件的编码；该参数只控制文件内容解码，不会修复 PowerShell 命令解析或终端输出编码。保存测试或命令输出时，在终端实时显示标准输出和标准错误，并将两者完整写入无 BOM 的 UTF-8 日志。 | 禁用 `&&`、`\|\|`和当前环境不可用的 Unix 命令。禁用 `命令 *> <路径>` 保存日志，该重定向会生成 UTF-16LE 文件。 |
| PowerShell 命令引用 | 按 PowerShell 的引号规则构造命令。无需变量展开的参数优先用单引号包裹。单引号字符串内的字面单引号写成 `''`，双引号字符串内的字面双引号用 PowerShell 反引号转义。给 `rg` 传递匹配引号的正则时，可用 `\x22` 和 `\x27` 分别匹配双引号和单引号，例如 `rg -n 'setStatus\([\x22\x27]connected[\x22\x27]' @searchPaths`。遇到 `ParserError` 时，先用最小只读命令验证路径、引号和正则，再重跑原操作。跨行替换用 `-replace`，正则中的 `\r?\n` 可匹配 LF 和 CRLF。批量替换写入前先核对命中位置和次数。 | 禁用反斜杠作为 PowerShell 的引号转义符。禁用不必要的引号嵌套。`.Replace()` 仅用于字面替换。单引号字符串中的反引号按字面解释。 |
| 文件定位 | 使用明确的相对路径或绝对路径。路径含空格、方括号、星号等特殊字符时，对支持该参数的 cmdlet 使用 `-LiteralPath`。将每个路径作为独立参数传递。多个目录可先放入数组，例如 `$searchPaths = 'src/components/editor', 'src/components/explorer'`，再执行 `rg -n 'pattern' @searchPaths`。 | 禁用对含空格、方括号、星号等特殊字符的路径进行通配符展开。禁用 Bash 的路径大括号展开语法，例如 `src/components/{editor,explorer}`。PowerShell 5.1 无法用这种语法生成多个路径参数。 |
| 路径输出 | 输出 Windows 文件路径时，从盘符开始，例如 `main.tsx (C:/Users/user/Desktop/NexusDesk/src/main.tsx:144)`。 | 禁止在盘符前添加 `/`，例如 `main.tsx (/C:/Users/user/Desktop/NexusDesk/src/main.tsx:144)`。 |
| 文件编码 | 保持文件为 UTF-8，新生成的文件使用无 BOM 的 UTF-8。PowerShell 5.1 写入无 BOM 的 UTF-8 文件时，使用 `[System.IO.File]::WriteAllText($filePath, $content, (New-Object System.Text.UTF8Encoding($false)))`。对于安装器调用的 PowerShell 脚本（`.ps1`），必须使用 UTF-8 with BOM 编码，以兼容 Windows PowerShell 5.1。 | |
| 调用第三方命令，例如javac, git等 | 工具支持编码参数时，显式使用 UTF-8，并确保 PowerShell 按 UTF-8 解码命令输出。例如，调用 JDK 21 的 `javac` 时，用 `-encoding UTF-8` 读取源文件，用 `'-J-Dstderr.encoding=UTF-8'` 输出编译诊断。调用 Git 时显式指定 UTF-8 编码，例如使用 `git show --encoding=UTF-8 --stat --oneline --decorate --no-renames eeedaa02c7164ce156e84c1d321c6405a28bb8ac`。 | |
| 代码风格 | 遵循现有代码风格和对应语言的 Google Style Guide。 | |
| 代码注释 | 使用中文，仅在确有助于理解时添加。 | |
| 样式取值 | 优先复用 `src/App.css` 中语义匹配的 CSS 变量和样式类。 | 非必要不硬编码样式数值。 |
| 组件复用 | 日常开发中，优先复用能满足需求的现有组件及其逻辑，减少重复代码。 | 禁止重复实现已有组件能够提供的功能。 |
| 组件重构 | 发现 3 处或以上存在相似的结构、交互或状态处理逻辑时，建议提取共享组件。若现有组件无法满足明确需求，且直接扩展会引入大量特例或使接口难以理解，也可提出重构建议。先说明涉及位置、建议方案和影响范围，与用户共同评估。经用户明确同意后方可修改相关代码实施重构。通过清晰的属性、插槽或组件组合支持已知变体，并同步更新和验证受影响的调用处。 | 禁止未经用户同意直接修改代码实施重构。 |
| 改动验证 | 前端改动运行 `npm run build` 验证构建，并运行 `npm run lint` 执行 ESLint 检查。Rust 改动运行 `cargo fmt --check` 检查格式，并运行 `npm run lint:rust` 执行 Clippy 检查。测试不通过，给出明显提示。 | |
