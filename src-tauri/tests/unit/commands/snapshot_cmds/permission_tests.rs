#[test]
fn snapshot_commands_exclude_all_mutation_channels() {
    for command in [
        "write_file",
        "write_binary_file",
        "stage_git_file",
        "undo_git_commit",
        "start_terminal",
        "write_terminal",
        "init_project_db",
        "sync_project_index",
        "import_asset",
        "open_git_snapshot",
    ] {
        assert!(!super::allowed_command(command), "{command}");
    }
    for command in [
        "read_file",
        "read_directory",
        "search_everywhere",
        "get_git_log",
        "write_file_clipboard",
        "write_text_clipboard",
    ] {
        assert!(super::allowed_command(command), "{command}");
    }
}
