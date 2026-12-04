use chrono::Local;
use std::{
    fs::{File, OpenOptions},
    io::{self, Write},
    path::PathBuf,
    sync::{Mutex, OnceLock},
};

const MAX_BYTES: u64 = 10 * 1024 * 1024;
static LOGGER: OnceLock<Logger> = OnceLock::new();

struct Output {
    day: String,
    file: Option<File>,
    bytes: u64,
    sequence: u64,
}

struct Logger {
    root: PathBuf,
    session: String,
    rust: Mutex<Output>,
    console: Mutex<Output>,
}

impl Logger {
    fn write(&self, console: bool, level: &str, target: &str, message: &str) -> io::Result<()> {
        let now = Local::now();
        let day = now.format("%Y-%m-%d").to_string();
        let line = format!(
            "{} [{level}] [{target}] {}\n",
            now.to_rfc3339(),
            message.replace('\r', "\\r").replace('\n', "\\n")
        );
        let mut output = (if console { &self.console } else { &self.rust })
            .lock()
            .map_err(|_| io::Error::other("Log lock poisoned"))?;
        let file = match &mut *output {
            Output {
                day: file_day,
                file: Some(file),
                bytes,
                ..
            } if *file_day == day && *bytes + line.len() as u64 <= MAX_BYTES => file,
            output => {
                let directory = self.root.join(&day);
                std::fs::create_dir_all(&directory)?;
                let file = loop {
                    output.sequence += 1;
                    let path = directory.join(format!(
                        "{}-{}-{:04}.log",
                        if console { "console" } else { "rust" },
                        self.session,
                        output.sequence
                    ));
                    match OpenOptions::new().write(true).create_new(true).open(path) {
                        Ok(file) => break file,
                        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                        Err(error) => return Err(error),
                    }
                };
                output.day = day;
                output.bytes = 0;
                output.file.insert(file)
            }
        };
        file.write_all(line.as_bytes())?;
        file.flush()?;
        output.bytes += line.len() as u64;
        Ok(())
    }
}

impl log::Log for Logger {
    fn enabled(&self, _: &log::Metadata<'_>) -> bool {
        true
    }
    fn log(&self, record: &log::Record<'_>) {
        if let Err(error) = self.write(
            false,
            record.level().as_str(),
            record.target(),
            &record.args().to_string(),
        ) {
            eprintln!("Cannot write Rust log: {error}");
        }
    }
    fn flush(&self) {}
}

pub fn init() -> Result<(), Box<dyn std::error::Error>> {
    let root = dirs::home_dir()
        .ok_or("Cannot find home directory")?
        .join(".nexus/logs");
    std::fs::create_dir_all(&root)?;
    let output = || {
        Mutex::new(Output {
            day: String::new(),
            file: None,
            bytes: 0,
            sequence: 0,
        })
    };
    let logger = LOGGER.get_or_init(|| Logger {
        root,
        session: format!(
            "{}-{}",
            Local::now().format("%H%M%S-%f"),
            std::process::id()
        ),
        rust: output(),
        console: output(),
    });
    logger.write(false, "INFO", "app", "Application starting")?;
    log::set_logger(logger)?;
    log::set_max_level(log::LevelFilter::Info);
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log::error!(target: "panic", "{info}");
        previous(info);
    }));
    Ok(())
}

#[derive(serde::Deserialize)]
pub struct ConsoleEntry {
    level: String,
    message: String,
}

pub(crate) fn active_log_paths() -> Vec<PathBuf> {
    let Some(logger) = LOGGER.get() else {
        return Vec::new();
    };
    let mut files = Vec::new();
    if let Ok(days) = std::fs::read_dir(&logger.root) {
        for day in days.flatten() {
            if let Ok(entries) = std::fs::read_dir(day.path()) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if (name.starts_with("rust-") || name.starts_with("console-"))
                        && name.contains(&logger.session)
                        && name.ends_with(".log")
                    {
                        files.push(entry.path());
                    }
                }
            }
        }
    }
    files.sort();
    files
}

#[tauri::command]
pub fn write_console_logs(entries: Vec<ConsoleEntry>) -> Result<(), String> {
    let logger = LOGGER.get().ok_or("Logger is not initialized")?;
    for entry in entries.into_iter().take(100) {
        let level = match entry.level.as_str() {
            "debug" => "DEBUG",
            "info" => "INFO",
            "warn" => "WARN",
            "error" => "ERROR",
            _ => "LOG",
        };
        logger
            .write(true, level, "webview", &entry.message)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
