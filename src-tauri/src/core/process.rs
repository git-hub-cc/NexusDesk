use std::path::Path;

pub fn hidden_command(program: impl AsRef<Path>) -> std::process::Command {
    let mut command = std::process::Command::new(program.as_ref());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

pub fn hidden_async_command(program: impl AsRef<Path>) -> tokio::process::Command {
    hidden_command(program).into()
}
