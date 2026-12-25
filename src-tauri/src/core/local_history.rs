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
    conn.execute_batch("CREATE TABLE IF NOT EXISTS local_history(id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, created_at INTEGER NOT NULL, patch TEXT NOT NULL, external INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS local_history_path ON local_history(path,id DESC);
        CREATE TABLE IF NOT EXISTS local_history_heads(path TEXT PRIMARY KEY, content TEXT NOT NULL);")?;
    let has_external = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_history') WHERE name='external')",
        [],
        |row| row.get::<_, bool>(0),
    )?;
    if !has_external {
        conn.execute_batch(
            "ALTER TABLE local_history ADD COLUMN external INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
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
#[cfg(windows)]
fn stored_path(conn: &Connection, path: &str) -> rusqlite::Result<Option<String>> {
    let expression = super::db::indexed_path_expression("path");
    let key = super::fs::index_path_key(path);
    conn.prepare_cached(&format!(
        "SELECT path FROM local_history_heads WHERE {expression}=?1 ORDER BY path<>?2,path LIMIT 1"
    ))
    .and_then(|mut statement| {
        statement
            .query_row(params![key, path], |row| row.get(0))
            .optional()
    })
}

fn history_path<'a>(conn: &Connection, path: &'a str) -> Result<std::borrow::Cow<'a, str>, String> {
    #[cfg(windows)]
    {
        if let Some(stored) = stored_path(conn, path).map_err(|error| error.to_string())? {
            return Ok(stored.into());
        }
    }
    #[cfg(not(windows))]
    let _ = conn;
    Ok(path.into())
}

fn head(conn: &Connection, path: &str) -> Result<Option<String>, String> {
    conn.prepare_cached("SELECT content FROM local_history_heads WHERE path=?1")
        .and_then(|mut statement| statement.query_row([path], |row| row.get(0)).optional())
        .map_err(|error| error.to_string())
}

fn append(
    conn: &Connection,
    path: &str,
    old: &str,
    new: &str,
    time: i64,
    external: bool,
) -> Result<(), String> {
    // 与最新存储的版本比较，而非仅与当前磁盘文件比较。
    // 保留首个基线，但绝不插入内容相同的相邻版本。
    if head(conn, path)?.as_deref() == Some(new) {
        return Ok(());
    }
    let data = serde_json::to_string(&patch(new, old)).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO local_history(path,created_at,patch,external) VALUES (?1,?2,?3,?4)",
        params![path, time, data, external],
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
    let stored = history_path(conn, path)?;
    let path = stored.as_ref();
    let current = head(conn, path)?;
    let time = now();
    match current.as_deref() {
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
            false,
        )?,
        Some(head) if head != old => append(conn, path, head, old, time, true)?,
        _ => (),
    }
    if old != new {
        append(conn, path, old, new, time, false)?;
    }
    Ok(())
}

pub(super) fn observe(
    conn: &Connection,
    path: &str,
    content: &str,
    external: bool,
) -> Result<bool, String> {
    let path = history_path(conn, path)?;
    let current = head(conn, &path)?;
    if current.as_deref() == Some(content) {
        return Ok(false);
    }
    append(
        conn,
        &path,
        current.as_deref().unwrap_or(content),
        content,
        now(),
        external,
    )?;
    Ok(true)
}

#[derive(Serialize)]
pub struct Entry {
    pub id: i64,
    pub created_at: i64,
    pub external: bool,
}
pub fn list(conn: &Connection, path: &str) -> Result<Vec<Entry>, String> {
    prune(conn).map_err(|e| e.to_string())?;
    let path = history_path(conn, path)?;
    conn.prepare("SELECT id,created_at,external FROM local_history WHERE path=?1 ORDER BY id DESC")
        .map_err(|e| e.to_string())?
        .query_map([path.as_ref()], |r| {
            Ok(Entry {
                id: r.get(0)?,
                created_at: r.get(1)?,
                external: r.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}
pub fn content(conn: &Connection, path: &str, id: i64) -> Result<String, String> {
    let path = history_path(conn, path)?;
    let mut text = head(conn, &path)?.ok_or("History version expired or missing")?;
    let mut stmt = conn
        .prepare("SELECT id,patch FROM local_history WHERE path=?1 ORDER BY id DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([path.as_ref()], |r| {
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
