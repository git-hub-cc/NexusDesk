# 项目协作规范

| 场景 | 要求使用 | 避免使用 |
| --- | --- | --- |
| PowerShell 5.1 | 命令分行或用 `;` 分隔。读取文件用 `Get-Content -Encoding UTF8`，搜索用 `Select-String`，取行用 `Select-Object` 的 `-First`、`-Last` 或 `-Skip`，替换用 `-replace`。 | `&&`、`\|\|`、Bash 大括号展开（如 `src/components/{editor,explorer}`）和当前环境不可用的 Unix 命令。 |
| 调用第三方命令 | 工具支持编码参数时，显式使用 UTF-8，并确保 PowerShell 按 UTF-8 解码命令输出。例如，调用 JDK 21 的 `javac` 时，使用 `-encoding UTF-8` 读取源文件，使用 `'-J-Dstderr.encoding=UTF-8'` 输出编译诊断。 |  |
| 文件定位 | 使用明确的相对路径或绝对路径定位文件；路径含空格、方括号、星号等特殊字符时，对支持该参数的 cmdlet 使用 `-LiteralPath`，避免通配符展开；将每个路径作为独立参数传递。多个目录可逐个列出，也可用数组展开传参，例如 `$searchPaths = 'src/components/editor', 'src/components/explorer'`，然后执行 `rg -n 'pattern' @searchPaths`。 | |
| 中文与文件编码 | 保持文件为 UTF-8；新生成的文件使用无 BOM 的 UTF-8 编码。PowerShell 5.1 写入无 BOM 的 UTF-8 文件时使用 `[System.IO.File]::WriteAllText($filePath, $content, (New-Object System.Text.UTF8Encoding($false)))`。 |  |
| PowerShell 诊断乱码 | 日志出现 `�` 时，先根据错误位置和 `ParserError` 等标识检查命令语法。若解析错误的中文信息不可读，用 `[System.Management.Automation.Language.Parser]::ParseInput()` 检查原命令，并通过标准输出读取错误信息。若需解码捕获的原始字节，先确认来源的代码页，再按该编码读取。 | 将日志乱码直接归因于项目文件编码或据此转码项目文件。 |
| 代码 | 遵循现有代码风格，遵循对应语言的 Google Style Guide；分别用 `npm run build`、`cargo fmt --check` 验证相关改动。 |  |
| 代码注释 | 使用中文，仅在确有助于理解时添加。 |  |
| 组件复用 | 当至少 3 处组件在结构、交互或状态处理上存在实质性重复时，可评估是否将重复部分提取为共享组件。 |  |
| 组件重构 | 当现有组件无法满足明确需求，且直接扩展会引入大量特例或使接口难以理解时，可重构组件。通过清晰的属性、插槽或组件组合支持已知变体，并同步更新和验证受影响的调用处。 |  |
| 链接输出 | 统一使用 Markdown 链接 `[说明文字](链接地址)`，文字应描述目标内容，外部链接同样适用。 | 嵌套括号格式 `(说明文字 (链接地址))`。 |
