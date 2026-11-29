---
title: 开发与构建
description: 配置 React、Vite 和 Tauri 开发环境，构建桌面应用。
group: 开发与维护
order: 1
icon: code
---

## 准备环境

安装 Node.js（22.13+ 的 22.x 或 24+）、Rust（通过 rustup 管理）和 Tauri 对应的系统依赖。项目的 Rust 工具链由根目录 `rust-toolchain.toml` 指定。

普通 SQLite 随应用编译，不依赖 SQLCipher 或 OpenSSL。

## 安装与启动

在项目根目录执行：

```powershell
npm install
npm run tauri:dev
```

需要启动时打开指定项目，可以使用：

```powershell
npm run tauri:dev -- -- -- --project "C:\Projects\MyProject"
```

## 代码检查

```powershell
npm run lint
npm run lint:rust
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
npm test
npm run test:rust
```

## Windows 打包

```powershell
npm run package:windows
npm run package:windows-no-stt-model
npm run package:windows-full
```

分别用于生成标准及内置模型包、仅轻量包、完整包。产物输出到根目录 `release/`。完整版需要提前准备软件资源，具体文件布局与迁移规则见仓库 README。
