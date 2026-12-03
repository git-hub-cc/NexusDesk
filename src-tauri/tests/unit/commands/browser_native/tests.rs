use super::*;
use windows_sys::Win32::UI::WindowsAndMessaging::{CWP_SKIPINVISIBLE, ChildWindowFromPointEx};

#[test]
fn webview2_creation_failure_rolls_back_and_hidden_view_releases_its_area() {
    let profile = tempfile::tempdir().unwrap();
    let app = tauri::Builder::<tauri::Wry>::default()
        .any_thread()
        .build(tauri::generate_context!())
        .unwrap();
    let mut ran = false;
    let exit = app.run_return(move |app, event| {
        if ran || !matches!(event, tauri::RunEvent::Ready) {
            return;
        }
        ran = true;
        let window = tauri::window::WindowBuilder::new(app, "browser-native-test")
            .visible(false)
            .build()
            .unwrap();
        let parent = window.hwnd().unwrap().0 as HWND;
        let builder = |label: &str, args: &str| {
            tauri::webview::WebviewBuilder::new(
                label,
                tauri::WebviewUrl::External("about:blank".parse().unwrap()),
            )
            .data_directory(profile.path().into())
            .additional_browser_args(args)
        };
        let baseline = child_containers(parent);
        let view = add_child(&window, "working", builder("working", "--lang=en-US")).unwrap();
        let working = child_containers(parent);
        let hwnd = *working.difference(&baseline).next().unwrap();
        let result = add_child(&window, "failing", builder("failing", "--lang=fr-FR"));
        assert!(result.unwrap_err().contains("0x8007139F"));
        assert_eq!(child_containers(parent), working);

        let hit =
            |x, y| unsafe { ChildWindowFromPointEx(parent, POINT { x, y }, CWP_SKIPINVISIBLE) };
        let assert_released = || {
            for (x, y) in [(32, 32), (128, 80), (128, 160)] {
                assert_eq!(hit(x, y), parent);
            }
        };
        assert_released();
        show(
            &view,
            tauri::Rect {
                position: tauri::PhysicalPosition::new(16, 16).into(),
                size: tauri::PhysicalSize::new(256, 192).into(),
            },
            1.,
            false,
        )
        .unwrap();
        try_suspend(&view).unwrap();
        assert_eq!(hit(128, 80), hwnd);
        show(
            &view,
            tauri::Rect {
                position: tauri::PhysicalPosition::new(0, 0).into(),
                size: window.inner_size().unwrap().into(),
            },
            1.,
            true,
        )
        .unwrap();
        for (x, y) in [(2, 32), (128, 80), (128, 300)] {
            assert_eq!(hit(x, y), hwnd);
        }
        hide(&view).unwrap();
        resume(&view).unwrap();
        assert_released();
        assert_eq!(hit(2, 32), parent);
        assert_eq!(hit(128, 300), parent);

        let verify_muted = |expected: bool| {
            with_controller(&view, move |controller, _| {
                let check = || unsafe {
                    let audio = controller.CoreWebView2()?.cast::<ICoreWebView2_8>()?;
                    let mut muted = Default::default();
                    audio.IsMuted(&mut muted)?;
                    assert_eq!(muted.as_bool(), expected);
                    Ok::<(), windows::core::Error>(())
                };
                check().map_err(|error| error.to_string())
            })
            .unwrap();
        };
        verify_muted(false);
        set_home_audio_hidden(&view, true).unwrap();
        set_home_audio_hidden(&view, true).unwrap();
        verify_muted(true);
        set_home_audio_hidden(&view, false).unwrap();
        verify_muted(false);

        set_home_audio_hidden(&view, true).unwrap();
        with_controller(&view, |controller, _| {
            let update = || unsafe {
                let audio = controller.CoreWebView2()?.cast::<ICoreWebView2_8>()?;
                set_audio_muted("working", &audio, false)
            };
            update().map_err(|error| error.to_string())
        })
        .unwrap();
        verify_muted(true);

        let page_bounds = || tauri::Rect {
            position: tauri::PhysicalPosition::new(16, 16).into(),
            size: tauri::PhysicalSize::new(256, 192).into(),
        };
        show_with_audio_restore(&view, page_bounds(), 1., false, || {
            Err("测试注入的音频恢复错误".into())
        })
        .unwrap();
        assert_eq!(hit(128, 80), hwnd);
        verify_muted(true);

        show_with_audio_restore(&view, page_bounds(), 1., false, || {
            set_home_audio_hidden(&view, false)
        })
        .unwrap();
        assert_eq!(hit(128, 80), hwnd);
        verify_muted(false);

        view.close().unwrap();
        assert_eq!(child_containers(parent), baseline);
        app.exit(0);
    });
    assert_eq!(exit, 0);
}
