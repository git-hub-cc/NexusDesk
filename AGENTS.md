# 项目协作规范

| 场景 | 要求使用 | 禁止使用 |
| --- | --- | --- |
| PowerShell 5.1 | 命令分行或用 `;` 分隔。读取文件用 `Get-Content -Encoding UTF8`，搜索用 `Select-String`，取行用 `Select-Object` 的 `-First`、`-Last` 或 `-Skip`，替换用 `-replace`。 | 禁止`&&`、`\|\|`、Bash 大括号展开（如 `src/components/{editor,explorer}`）和当前环境不可用的 Unix 命令。 |
| PowerShell 5.1 保存测试或命令输出 | 用下方的 `StreamWriter` 示例回显并写入无 BOM 的 UTF-8 日志。 | 避免用 `命令 *> <路径>` 保存日志，该重定向会生成 UTF-16LE 文件。 |
| 文件定位 | 使用明确的相对路径或绝对路径。路径含空格、方括号、星号等特殊字符时，对支持该参数的 cmdlet 使用 `-LiteralPath`，避免通配符展开。将每个路径作为独立参数传递。多个目录可逐个列出，也可用数组展开传参，例如先设置 `$searchPaths = 'src/components/editor', 'src/components/explorer'`，再执行 `rg -n 'pattern' @searchPaths`。 | |
| 文件编码 | 保持文件为 UTF-8，新生成的文件使用无 BOM 的 UTF-8。PowerShell 5.1 写入无 BOM 的 UTF-8 文件时，使用 `[System.IO.File]::WriteAllText($filePath, $content, (New-Object System.Text.UTF8Encoding($false)))`。 | |
| 调用第三方命令 | 工具支持编码参数时，显式使用 UTF-8，并确保 PowerShell 按 UTF-8 解码命令输出。例如，调用 JDK 21 的 `javac` 时，用 `-encoding UTF-8` 读取源文件，用 `'-J-Dstderr.encoding=UTF-8'` 输出编译诊断。 | |
| 代码风格 | 遵循现有代码风格和对应语言的 Google Style Guide。 | |
| 代码注释 | 使用中文，仅在确有助于理解时添加。 | |
| 样式取值 | 优先复用 `src/App.css` 中语义匹配的 CSS 变量和样式类。 | 非必要不硬编码样式数值。 |
| 组件复用 | 日常开发中，优先复用能满足需求的现有组件及其逻辑，减少重复代码。 | 禁止重复实现已有组件能够提供的功能。 |
| 组件重构 | 发现 3 处或以上存在相似的结构、交互或状态处理逻辑时，建议提取共享组件。若现有组件无法满足明确需求，且直接扩展会引入大量特例或使接口难以理解，也可提出重构建议。先说明涉及位置、建议方案和影响范围，与用户共同评估。经用户明确同意后方可修改相关代码实施重构。通过清晰的属性、插槽或组件组合支持已知变体，并同步更新和验证受影响的调用处。 | 禁止未经用户同意直接修改代码实施重构。 |
| 改动验证 | 前端改动运行 `npm run build` 验证构建，并运行 `npm run lint` 执行 ESLint 检查。Rust 改动运行 `cargo fmt --check` 检查格式，并运行 `npm run lint:rust` 执行 Clippy 检查。测试不通过，给出明显提示。 | |

## PowerShell 5.1 日志示例

```powershell
$logPath = Join-Path (Get-Location).Path 'rust-lint.log'
$logWriter = [System.IO.StreamWriter]::new($logPath, $false, [System.Text.UTF8Encoding]::new($false))
try {
    npm run lint:rust 2>&1 | Out-String -Stream | ForEach-Object {
        $logWriter.WriteLine($_)
        $_
    }
} finally {
    $logWriter.Dispose()
}
```

