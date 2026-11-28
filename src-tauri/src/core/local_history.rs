use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

const RETENTION: i64 = 30 * 24 * 60 * 60 * 1000;
pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
pub fn init(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS local_history(id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, created_at INTEGER NOT NULL, patch TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS local_history_path ON local_history(path,id DESC);
        CREATE TABLE IF NOT EXISTS local_history_heads(path TEXT PRIMARY KEY, content TEXT NOT NULL);")?;
    prune(conn)
}
pub fn prune(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM local_history WHERE created_at < ?1",
        [now() - RETENTION],
    )?;
    conn.execute(
        "DELETE FROM local_history_heads WHERE path NOT IN (SELECT path FROM local_history)",
        [],
    )?;
    Ok(())
}
// 用于从已保存版本回退到前一版本的 UTF-8 字节拼接补丁。
#[derive(Serialize, Deserialize)]
struct Patch {
    start: usize,
    end: usize,
    text: String,
}
fn patch(new: &str, old: &str) -> Patch {
    let mut start = new
        .bytes()
        .zip(old.bytes())
        .take_while(|(a, b)| a == b)
        .count();
    while !new.is_char_boundary(start) || !old.is_char_boundary(start) {
        start -= 1;
    }
    let mut suffix = new[start..]
        .bytes()
        .rev()
        .zip(old[start..].bytes().rev())
        .take_while(|(a, b)| a == b)
        .count();
    while !new.is_char_boundary(new.len() - suffix) || !old.is_char_boundary(old.len() - suffix) {
        suffix -= 1;
    }
    Patch {
        start,
        end: new.len() - suffix,
        text: old[start..old.len() - suffix].into(),
    }
}
fn append(conn: &Connection, path: &str, old: &str, new: &str, time: i64) -> Result<(), String> {
    // 与最新存储的版本比较，而非仅与当前磁盘文件比较。
    // 保留首个基线，但绝不插入内容相同的相邻版本。
    let head: Option<String> = conn
        .query_row(
            "SELECT content FROM local_history_heads WHERE path=?1",
            [path],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if head.as_deref() == Some(new) {
        return Ok(());
    }
    let data = serde_json::to_string(&patch(new, old)).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO local_history(path,created_at,patch) VALUES (?1,?2,?3)",
        params![path, time, data],
    )
    .map_err(|e| e.to_string())?;
    conn.execute("INSERT INTO local_history_heads(path,content) VALUES (?1,?2) ON CONFLICT(path) DO UPDATE SET content=excluded.content", params![path,new]).map_err(|e| e.to_string())?;
    Ok(())
}
pub fn record(
    conn: &Connection,
    path: &str,
    old: &str,
    new: &str,
    original_time: i64,
) -> Result<(), String> {
    prune(conn).map_err(|e| e.to_string())?;
    let head: Option<String> = conn
        .query_row(
            "SELECT content FROM local_history_heads WHERE path=?1",
            [path],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let time = now();
    match head {
        None => append(
            conn,
            path,
            old,
            old,
            if original_time < time - RETENTION {
                time
            } else {
                original_time
            },
        )?,
        Some(head) if head != old => append(conn, path, &head, old, time)?,
        _ => (),
    }
    if old != new {
        append(conn, path, old, new, time)?;
    }
    Ok(())
}
#[derive(Serialize)]
pub struct Entry {
    pub id: i64,
    pub created_at: i64,
}
pub fn list(conn: &Connection, path: &str) -> Result<Vec<Entry>, String> {
    prune(conn).map_err(|e| e.to_string())?;
    conn.prepare("SELECT id,created_at FROM local_history WHERE path=?1 ORDER BY id DESC")
        .map_err(|e| e.to_string())?
        .query_map([path], |r| {
            Ok(Entry {
                id: r.get(0)?,
                created_at: r.get(1)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}
pub fn content(conn: &Connection, path: &str, id: i64) -> Result<String, String> {
    let mut text: String = conn
        .query_row(
            "SELECT content FROM local_history_heads WHERE path=?1",
            [path],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT id,patch FROM local_history WHERE path=?1 ORDER BY id DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([path], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (entry, data) = row.map_err(|e| e.to_string())?;
        if entry == id {
            return Ok(text);
        }
        let p: Patch = serde_json::from_str(&data).map_err(|e| e.to_string())?;
        if p.start > p.end || !text.is_char_boundary(p.start) || !text.is_char_boundary(p.end) {
            return Err("Invalid history patch".into());
        }
        text.replace_range(p.start..p.end, &p.text);
    }
    Err("History version expired or missing".into())
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/unit/core/local_history/tests.rs"
    ));
}
