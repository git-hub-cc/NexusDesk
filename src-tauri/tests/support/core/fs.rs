#[cfg(test)]
pub fn sync_workspace_to_db<P: AsRef<Path>>(path: P, conn: &Connection) -> Result<(), String> {
    apply_workspace_metadata(&collect_workspace_metadata(path.as_ref())?, conn)
}
