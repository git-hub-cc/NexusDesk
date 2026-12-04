import os
import re
import sys

def main() -> int:
    input_file = '00code.md'
    print(f"正在读取 {input_file} ...")
    try:
        with open(input_file, 'r', encoding='utf-8') as file:
            content = file.read()
    except (OSError, UnicodeDecodeError) as error:
        print(f"读取 {input_file} 失败: {error}", file=sys.stderr)
        return 1

    # 🚀 终极优化的正则表达式：
    # 1. ([^\n]+) 限制文件名只能匹配到行尾，绝不跨行吞噬下一个文件
    # 2. (?P<ticks>```+) 动态捕获 3 个或更多反引号 (解决 07记忆提取.md 是 4 个反引号的问题)
    # 3. (?P=ticks) 确保结束的反引号数量与开头的完美匹配
    pattern = r'## 📄 文件:\s*([^\n]+)\n.*?(?P<ticks>```+)\w*\n(.*?)\n(?P=ticks)'

    matches = re.finditer(pattern, content, re.DOTALL)

    count = 0
    failed = 0
    for match in matches:
        path = match.group(1).replace('---', '').strip()
        if not path or '\0' in path:
            print(f"无效的文件路径: {path!r}", file=sys.stderr)
            failed += 1
            continue

        directory = os.path.dirname(path)
        if directory:
            try:
                os.makedirs(directory, exist_ok=True)
            except OSError as error:
                print(f"无法创建目录 {directory}: {error}", file=sys.stderr)
                failed += 1
                continue

        try:
            with open(path, 'w', encoding='utf-8') as file:
                file.write(match.group(3))
        except OSError as error:
            print(f"❌ 写入失败 {path}: {error}", file=sys.stderr)
            failed += 1
            continue

        print(f"✅ 已写入: {path}")
        count += 1

    if failed:
        print(f"生成文件成功 {count} 个，失败 {failed} 个。已保留输入。", file=sys.stderr)
        return 1
    if not count:
        print("未发现匹配的文件。请检查 Markdown 格式是否正确。", file=sys.stderr)
        return 1

    # 最后清空输入文件，便于在清理失败时重试。
    for cleanup_file in ('patch.md', 'res.md', input_file):
        try:
            with open(cleanup_file, 'w', encoding='utf-8'):
                pass
        except OSError as error:
            print(f"清空文件失败 {cleanup_file}: {error}", file=sys.stderr)
            return 1
        print(f"已清空 {cleanup_file}")

    print(f"--- 任务完成，共生成 {count} 个文件 ---")
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
