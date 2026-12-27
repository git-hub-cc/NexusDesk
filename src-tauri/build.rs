use std::path::{Path, PathBuf};

// 先运行 sherpa-onnx-sys 的构建脚本，准备下方复制所需的 Windows DLL。
#[cfg(windows)]
use sherpa_onnx_sys as _;

fn main() {
    // 图标变化时重新嵌入应用资源。
    println!("cargo:rerun-if-changed=icons");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let out_dir = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR"));
        let profile_dir = out_dir
            .ancestors()
            .find(|path| path.file_name().is_some_and(|name| name == "build"))
            .and_then(|path| path.parent())
            .expect("Cargo profile directory");
        prepare_speech_runtime(profile_dir);
        prepare_conpty_runtime(profile_dir);
        if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
            println!("cargo:rerun-if-env-changed=NEXUSDESK_RUST_TEST_HOST");
            // Cargo 的 rustc-link-arg-tests 仅覆盖集成测试，测试宿主还需要链接库单元测试。
            let test_host = std::env::var_os("NEXUSDESK_RUST_TEST_HOST").is_some();
            let link_arg = if test_host {
                "rustc-link-arg"
            } else {
                "rustc-link-arg-tests"
            };
            println!("cargo:{link_arg}=/MANIFEST:EMBED");
            println!(
                "cargo:{link_arg}=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
            );
            if test_host {
                // 测试宿主的应用二进制也由链接器嵌入清单，避免与 Tauri 的资源重复。
                let attributes = tauri_build::Attributes::new()
                    .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
                tauri_build::try_build(attributes).expect("构建 Tauri 测试宿主资源失败");
                return;
            }
        }
    }
    tauri_build::build()
}

fn prepare_speech_runtime(profile_dir: &Path) {
    let resources =
        PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"))
            .join("resources/stt-runtime");
    std::fs::create_dir_all(&resources).expect("create speech runtime resources");
    let deps = profile_dir.join("deps");
    std::fs::create_dir_all(&deps).expect("create Cargo test directory");
    // 与安装包使用同一份 DirectML，供开发版和 Cargo 测试加载。
    copy_runtime_files(
        Path::new("resources/runtime/DirectML.dll"),
        [profile_dir.join("DirectML.dll"), deps.join("DirectML.dll")],
    );
    // 动态库随安装包放到主程序旁，同时为 Cargo 测试提供独立的 DLL 搜索路径。
    for name in [
        "sherpa-onnx-c-api.dll",
        "onnxruntime.dll",
        "onnxruntime_providers_shared.dll",
    ] {
        let source = profile_dir.join(name);
        copy_runtime_files(&source, [resources.join(name), deps.join(name)]);
    }
}

fn prepare_conpty_runtime(profile_dir: &Path) {
    let architecture = std::env::var("CARGO_CFG_TARGET_ARCH").expect("CARGO_CFG_TARGET_ARCH");
    let architecture_directory = match architecture.as_str() {
        "x86" => "x86",
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => panic!("没有适用于 {architecture} 的 Windows ConPTY 运行库"),
    };
    let source_directory = Path::new("resources/runtime/conpty").join(architecture_directory);
    let resources = Path::new("resources/conpty-runtime");
    let deps = profile_dir.join("deps");
    std::fs::create_dir_all(resources).expect("创建 ConPTY 打包目录");
    // 开发版加载程序旁的副本，避免 Tauri 下一次构建覆盖正在使用的 DLL。
    for name in ["conpty.dll", "OpenConsole.exe"] {
        copy_runtime_files(
            &source_directory.join(name),
            [
                profile_dir.join(name),
                deps.join(name),
                resources.join(name),
            ],
        );
    }
}

fn copy_runtime_files(source: &Path, destinations: impl IntoIterator<Item = PathBuf>) {
    println!("cargo:rerun-if-changed={}", source.display());
    let content =
        std::fs::read(source).unwrap_or_else(|error| panic!("read {}: {error}", source.display()));
    for destination in destinations {
        if std::fs::read(&destination).ok().as_deref() != Some(content.as_slice()) {
            std::fs::write(&destination, &content)
                .unwrap_or_else(|error| panic!("write {}: {error}", destination.display()));
        }
    }
}
