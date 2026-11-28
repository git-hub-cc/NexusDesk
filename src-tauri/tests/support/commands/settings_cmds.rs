#[cfg(test)]
use std::{fs::OpenOptions, path::Path};

#[cfg(test)]
fn transaction<T>(
    path: &Path,
    operation: impl FnOnce(&mut Settings) -> Result<T, String>,
    write: bool,
) -> Result<T, String> {
    std::fs::create_dir_all(path.parent().ok_or("Missing settings directory")?)
        .map_err(|e| e.to_string())?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_extension("lock"))
        .map_err(|e| e.to_string())?;
    lock.lock().map_err(|e| e.to_string())?;
    let mut values = match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice::<Settings>(&bytes)
            .map_err(|e| format!("Invalid global settings: {e}"))?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Settings::new(),
        Err(error) => return Err(error.to_string()),
    };
    let result = operation(&mut values)?;
    if write {
        use std::io::Write;
        let temporary = path.with_extension("json.tmp");
        let mut file = std::fs::File::create(&temporary).map_err(|e| e.to_string())?;
        file.write_all(&serde_json::to_vec_pretty(&values).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        std::fs::rename(&temporary, path).map_err(|e| e.to_string())?;
    }
    Ok(result)
}

#[cfg(test)]
fn import_entries(values: &mut Settings, entries: Settings) {
    for (key, value) in entries {
        if allowed(&key) {
            values.entry(key).or_insert(value);
        }
    }
}
