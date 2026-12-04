import os
import re
import sys
import subprocess
import tempfile
from urllib.parse import quote

# --- 配置 ---
# 起始搜索目录（'.' 表示当前目录）
START_DIRECTORY = '.'
# 输出文件名
OUTPUT_FILE = 'res.md'

# 【修改】要排除的文件扩展名 (即黑名单，请使用小写)
# 只要文件的后缀 *不在* 这个列表中，都会被合并
EXCLUDED_EXTENSIONS = [
    # 图片和媒体文件
    '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.mp3', '.mp4', '.avi', '.mov',
    # 压缩包和二进制文件
    '.zip', '.tar', '.gz', '.7z', '.rar', '.exe', '.dll', '.so', '.dylib', '.bin',
    # 编译产生的中间文件或字节码
    '.pyc', '.class', '.o', '.obj',
    # 办公文档 (通常无法直接作为纯文本读取)
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
    # 系统文件
    '.ds_store',
    # 临时文件
    '.tmp', '.gradle', '.jar', '.log', '.pro',

    '.apk', '.dex', '.ap_', '.flat',  '.lock', '.metainfo', '.ninja',

    '.msi',  '.check_cache', '.cmake', '.qmltypes', '.ttf','.iss', '.ps1', '.d','.jsc','.qmlc',
    '.a', '.lib', '.exp', '.pdb', '.bak', '.cmd', '.db', '.in', '.pri', '.recipe', '.user', '.vsidx',
    '.frag',
    '.fsh',
    '.vsh',
    '.md',
    '.qm',
    '.qrc',
    '.sqlite',
    '.ts_lst_file',
    '.generate',
    '.metagen', '.csv',
    '.svg', '.txt', '.json', '.py', '.onnx'
]

# 行数限制
LINE_LIMIT = 2000
# 要排除的目录名
EXCLUDED_DIRS = [
    # 依赖包与第三方库
    'node_modules', '.venv', 'venv',

    # 版本控制与编辑器配置
    '.git', '.idea', '.vite',

    # 编译输出、构建产物与缓存
    '__pycache__', 'out', 'gen', 'target', 'bin', 'obj',

    # 临时文件与日志
    'tmp', 'temp',

    # 文档、资源与非代码素材
    'docs', 'script', 'combiner',

    # 项目构建脚本与持续集成配置
    'scripts', '.github',

    'dist', 'build',

    '.svelte-kit',

    'tests', 'build', 'deploy', 'output', 'build_release',
  
    'QXlsx', 'lib', 'common', 'icons' , 'ocr', 'public', '.cargo', 'software', 'website'
]
# 要排除的文件名或相对于起始目录的文件路径
EXCLUDED_FILES = [
    'patch.md', 'res.md', '.gitignore',
    '.editorconfig', '.gitattributes', 'eslint.config.js', 'LICENSE',
    'postcss.config.js', 'rust-toolchain.toml', 'tailwind.config.js', 'vite.config.ts',
    'src-tauri/Cargo.toml',
    'src-tauri/build.rs',
    'src-tauri/installer-full-hooks.nsh',
    'src-tauri/installer-hooks.nsh',
    'src-tauri/installer.nsi',
    'src-tauri/installer.wxs',
    'src-tauri/resources/codex-config/config.toml',
]
# --- 配置结束 ---

def raise_walk_error(error: OSError) -> None:
    raise error


def find_files_recursively(start_dir: str) -> list[str]:
    """
    递归地在目录中查找符合条件的文件。
    """
    target_files = []
    excluded_files = {os.path.normpath(path) for path in EXCLUDED_FILES}
    # os.walk 会遍历指定目录下的所有子目录和文件
    for dirpath, dirnames, filenames in os.walk(start_dir, onerror=raise_walk_error):
        # 原地修改 dirnames 列表可以阻止 os.walk 进入这些目录
        dirnames[:] = [d for d in dirnames if d not in EXCLUDED_DIRS]

        for filename in filenames:
            full_path = os.path.join(dirpath, filename)
            relative_path = os.path.relpath(full_path, start_dir)
            file_ext = os.path.splitext(filename)[1].lower()

            if (filename != OUTPUT_FILE and
                    file_ext not in EXCLUDED_EXTENSIONS and
                    filename not in excluded_files and
                    relative_path not in excluded_files):

                target_files.append(os.path.normpath(full_path))

    return target_files

def write_output(path: str, content: str) -> None:
    directory = os.path.dirname(os.path.abspath(path))
    with tempfile.TemporaryDirectory(dir=directory) as temp_dir:
        temp_path = os.path.join(temp_dir, os.path.basename(path))
        with open(temp_path, 'w', encoding='utf-8') as file:
            file.write(content)
        os.replace(temp_path, path)


def main() -> int:
    """合并项目文件并导出最近一次提交的补丁。"""
    print('🚀 开始扫描文件 (黑名单模式)...')
    try:
        target_files = find_files_recursively(START_DIRECTORY)
    except OSError as error:
        print(f'❌ 扫描目录失败: {error}', file=sys.stderr)
        return 1

    if not target_files:
        print('🤷 在当前目录及子目录中未找到任何符合条件的文件。')
        return 0

    extensions = sorted({
        os.path.splitext(path)[1].lower() or '(无后缀)' for path in target_files
    })
    print(f'📊 统计到以下文件类型将被处理 (已去重): {extensions}')
    print(f'🔍 找到了 {len(target_files)} 个文件，准备合并...')

    merged_files = []
    failed_files = []
    for path in target_files:
        try:
            with open(path, 'r', encoding='utf-8', errors='ignore') as file:
                lines = file.readlines()
        except OSError as error:
            print(f'❌ 读取文件 {path} 失败: {error}', file=sys.stderr)
            failed_files.append(path)
            continue

        if len(lines) > LINE_LIMIT:
            print(f'[⚠️ 警告] 文件行数超限: {path}，截取前 {LINE_LIMIT} 行。')
        content = ''.join(lines[:LINE_LIMIT]).strip()
        language = os.path.splitext(path)[1][1:].lower() or 'text'
        header = f"\n\n---\n\n## 📄 文件: {path}\n\n---\n\n"
        # 围栏须比源码中的反引号串长，避免源码被当成 Markdown 正文。
        longest_run = max((len(run) for run in re.findall(r'`{3,}', content)), default=2)
        fence = '`' * (longest_run + 1)
        merged_files.append((path, f"{header}{fence}{language}\n{content}\n{fence}"))

    if failed_files:
        print(f'合并读取成功 {len(merged_files)} 个，失败 {len(failed_files)} 个。', file=sys.stderr)
    if not merged_files:
        return 1

    index = ['# 📚 项目代码合并清单\n\n']
    for number, (path, _) in enumerate(merged_files, 1):
        relative_path = os.path.relpath(path, START_DIRECTORY).replace(os.sep, '/')
        label = f'#-文件-{relative_path}'.replace('[', '\\[').replace(']', '\\]')
        index.append(f'{number}. [{label}]({quote(relative_path)})\n')

    output_path = os.path.join(START_DIRECTORY, OUTPUT_FILE)
    try:
        write_output(output_path, ''.join(index) + '\n' + ''.join(
            content for _, content in merged_files
        ))
    except OSError as error:
        print(f'❌ 写入合并文件 {output_path} 失败: {error}', file=sys.stderr)
        return 1

    print(f'   - 合并了 {len(merged_files)} 个文件。')
    print(f'   - 输出文件已保存至: {os.path.abspath(output_path)}')

    print('🚀 正在导出最近一次提交的 patch...')
    try:
        result = subprocess.run(
            ['git', 'format-patch', '-1', 'HEAD', '--stdout'],
            capture_output=True,
            check=True,
        )
    except (OSError, subprocess.CalledProcessError) as error:
        print(f'❌ Git 补丁导出失败: {error}', file=sys.stderr)
        return 1

    try:
        write_output('patch.md', result.stdout.decode('utf-8', errors='ignore'))
    except OSError as error:
        print(f'❌ 写入 patch.md 失败: {error}', file=sys.stderr)
        return 1

    if failed_files:
        return 1
    print('✅ 操作成功，合并文件和 patch.md 已生成。')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
