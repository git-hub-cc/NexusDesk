#[cfg(test)]
fn remap_entry_paths(
    conn: &rusqlite::Connection,
    source_path: &str,
    target: &str,
) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    update_moved_paths(
        &tx,
        &[fs::MovedPath {
            source: source_path.into(),
            target: target.into(),
            subtree: true,
        }],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}
