use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{
    Connection, DatabaseName, ErrorCode, OpenFlags, TransactionBehavior, params, params_from_iter,
    types::{Value, ValueRef},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{Manager, Window};

const PAGE_SIZE: i64 = 200;
type DbResult<T> = Result<T, String>;
type SharedSession = Arc<Mutex<Session>>;

#[derive(Default)]
pub struct DatabaseState(Mutex<HashMap<(String, String), SharedSession>>);

impl DatabaseState {
    pub fn close_window(&self, label: &str) {
        if let Ok(mut sessions) = self.0.lock() {
            sessions.retain(|(owner, _), _| owner != label);
        }
    }
}

struct Session {
    connection: Connection,
    writable: bool,
    revision: u64,
    orders: HashMap<String, RowOrder>,
}

struct RowOrder {
    table: String,
    key: Vec<String>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum DatabaseOpen {
    Locked,
    Ready {
        session: String,
        tables: Vec<String>,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "camelCase")]
enum Cell {
    Null,
    Integer(String),
    Real(String),
    Text(String),
    Blob(String),
    Binary(usize),
}

impl Cell {
    fn from_sql(value: ValueRef<'_>, key: bool) -> Self {
        match value {
            ValueRef::Null => Self::Null,
            ValueRef::Integer(value) => Self::Integer(value.to_string()),
            ValueRef::Real(value) => Self::Real(value.to_string()),
            ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
                Ok(value) => Self::Text(value.to_owned()),
                Err(_) => Self::Binary(bytes.len()),
            },
            ValueRef::Blob(bytes) if key => Self::Blob(STANDARD.encode(bytes)),
            ValueRef::Blob(bytes) => Self::Binary(bytes.len()),
        }
    }

    fn to_sql(&self) -> DbResult<Value> {
        match self {
            Self::Null => Ok(Value::Null),
            Self::Integer(value) => value
                .parse()
                .map(Value::Integer)
                .map_err(|_| "整数超出 64 位范围或格式不正确。".into()),
            Self::Real(value) => value
                .parse::<f64>()
                .ok()
                .filter(|v| !v.is_nan())
                .map(Value::Real)
                .ok_or_else(|| "实数格式不正确。".into()),
            Self::Text(value) => Ok(Value::Text(value.clone())),
            Self::Blob(value) => STANDARD
                .decode(value)
                .map(Value::Blob)
                .map_err(|_| "二进制主键格式不正确。".into()),
            Self::Binary(_) => Err("无法保存此二进制值。".into()),
        }
    }
}

#[derive(Serialize)]
struct Column {
    name: String,
    declaration: String,
    editable: bool,
    #[serde(skip)]
    primary_key: i32,
    #[serde(skip)]
    not_null: bool,
}

struct Table {
    columns: Vec<Column>,
    key: Vec<String>,
}

#[derive(Serialize)]
struct Row {
    key: Option<Vec<Cell>>,
    cells: Vec<Cell>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    columns: Vec<Column>,
    rows: Vec<Row>,
    total: i64,
    page: i64,
    page_size: i64,
    version: String,
}

#[derive(Deserialize)]
pub struct RowEdit {
    key: Vec<Cell>,
    cells: Vec<CellEdit>,
}

#[derive(Deserialize)]
struct CellEdit {
    column: String,
    value: Cell,
    original: Cell,
}

#[derive(Deserialize)]
pub struct RowInsert {
    position: i64,
    cells: Vec<InsertCell>,
}

#[derive(Deserialize)]
pub struct RowDelete {
    key: Vec<Cell>,
}

#[derive(Deserialize)]
struct InsertCell {
    column: String,
    value: Cell,
}

fn sql_error(error: rusqlite::Error) -> String {
    match error.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => {
            "数据库正被其他程序占用，请稍后重试。".into()
        }
        Some(ErrorCode::ReadOnly) => "数据库为只读。".into(),
        Some(ErrorCode::NotADatabase) => {
            "无法读取数据库，文件可能已加密、格式不受支持或已损坏。".into()
        }
        _ => error.to_string(),
    }
}

fn identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn open_connection(path: &Path, read_only: bool) -> DbResult<Connection> {
    if !path.is_file() {
        return Err("数据库文件不存在或无法访问。".into());
    }
    let open_read_only = || Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY);
    let connection = if read_only {
        open_read_only()
    } else {
        Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .or_else(|_| open_read_only())
    }
    .map_err(sql_error)?;
    connection
        .busy_timeout(Duration::from_secs(2))
        .map_err(sql_error)?;
    Ok(connection)
}

fn tables(connection: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut statement = connection.prepare(
        "SELECT name FROM pragma_table_list WHERE schema = 'main'
         AND type IN ('table', 'virtual') AND lower(substr(name, 1, 7)) <> 'sqlite_'
         ORDER BY name COLLATE NOCASE, name",
    )?;
    statement.query_map([], |row| row.get(0))?.collect()
}

fn open_session(
    path: &Path,
    password: Option<&str>,
    read_only: bool,
) -> DbResult<Option<(Session, Vec<String>)>> {
    let connection = open_connection(path, read_only)?;
    if let Some(password) = password.filter(|value| !value.is_empty()) {
        let length = i32::try_from(password.len()).map_err(|_| "密码过长。")?;
        // SQLCipher 接收密码字节，避免拼接含密码的 SQL。
        let result = unsafe {
            rusqlite::ffi::sqlite3_key(connection.handle(), password.as_ptr().cast(), length)
        };
        if result != rusqlite::ffi::SQLITE_OK {
            return Err("无法设置数据库密码。".into());
        }
    }
    let names = match tables(&connection) {
        Ok(names) => names,
        Err(error)
            if error.sqlite_error_code() == Some(ErrorCode::NotADatabase) && password.is_none() =>
        {
            return Ok(None);
        }
        Err(error) if error.sqlite_error_code() == Some(ErrorCode::NotADatabase) => {
            return Err("无法解锁数据库。请检查密码，或确认文件格式和版本受支持。".into());
        }
        Err(error) => return Err(sql_error(error)),
    };
    connection
        .execute_batch(
            "PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;",
        )
        .map_err(sql_error)?;
    let writable = !connection
        .is_readonly(DatabaseName::Main)
        .map_err(sql_error)?;
    Ok(Some((
        Session {
            connection,
            writable,
            revision: 0,
            orders: HashMap::new(),
        },
        names,
    )))
}

fn describe(connection: &Connection, name: &str, writable: bool) -> DbResult<Table> {
    let (kind, without_rowid): (String, bool) = connection
        .query_row(
            "SELECT type, wr FROM pragma_table_list WHERE schema = 'main' AND name = ?1
         AND type IN ('table', 'virtual') AND lower(substr(name, 1, 7)) <> 'sqlite_'",
            [name],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(sql_error)?;
    let mut statement = connection.prepare(
        "SELECT name, type, \"notnull\", pk, hidden FROM pragma_table_xinfo(?1, 'main') ORDER BY cid",
    ).map_err(sql_error)?;
    let mut columns = statement
        .query_map([name], |row| {
            let hidden: i32 = row.get(4)?;
            Ok((
                hidden,
                Column {
                    name: row.get(0)?,
                    declaration: row.get(1)?,
                    not_null: row.get(2)?,
                    primary_key: row.get(3)?,
                    editable: hidden == 0,
                },
            ))
        })
        .map_err(sql_error)?
        .filter_map(|result| match result {
            Ok((1, _)) => None,
            other => Some(other.map(|(_, column)| column)),
        })
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_error)?;
    let mut primary_key: Vec<_> = columns
        .iter()
        .filter(|column| column.primary_key > 0)
        .collect();
    primary_key.sort_by_key(|column| column.primary_key);
    let rowid = ["rowid", "_rowid_", "oid"].into_iter().find(|alias| {
        columns
            .iter()
            .all(|column| !column.name.eq_ignore_ascii_case(alias))
    });
    let key = if kind != "table" {
        Vec::new()
    } else if !primary_key.is_empty()
        && (without_rowid || primary_key.iter().all(|column| column.not_null))
    {
        primary_key
            .iter()
            .map(|column| column.name.clone())
            .collect()
    } else if !without_rowid {
        rowid.into_iter().map(str::to_owned).collect()
    } else {
        Vec::new()
    };
    for column in &mut columns {
        column.editable &= writable && !key.is_empty();
    }
    Ok(Table { columns, key })
}

fn version(connection: &Connection, revision: u64) -> DbResult<String> {
    let external = connection
        .query_row("PRAGMA main.data_version", [], |row| row.get::<_, i64>(0))
        .map_err(sql_error)?;
    Ok(format!("{external}:{revision}"))
}

impl RowOrder {
    fn key_fields(&self) -> Vec<String> {
        (0..self.key.len())
            .map(|index| format!("k{index}"))
            .collect()
    }

    fn source(&self, table: &str) -> String {
        let conditions = self
            .key
            .iter()
            .zip(self.key_fields())
            .map(|(key, field)| {
                format!(
                    "source.{} COLLATE BINARY IS display_order.{field}",
                    identifier(key)
                )
            })
            .collect::<Vec<_>>()
            .join(" AND ");
        format!(
            "{table} AS source LEFT JOIN {} AS display_order ON {conditions}",
            self.table
        )
    }

    fn remove(&self, connection: &Connection, key: &[Value]) -> DbResult<()> {
        let predicates = self
            .key_fields()
            .iter()
            .map(|field| format!("{field} COLLATE BINARY IS ?"))
            .collect::<Vec<_>>()
            .join(" AND ");
        connection
            .execute(
                &format!("DELETE FROM {} WHERE {predicates}", self.table),
                params_from_iter(key),
            )
            .map_err(sql_error)?;
        Ok(())
    }

    fn rename_key(
        &self,
        connection: &Connection,
        from: Vec<Value>,
        to: Vec<Value>,
    ) -> DbResult<()> {
        if from == to {
            return Ok(());
        }
        self.remove(connection, &to)?;
        let fields = self.key_fields();
        let assignments = fields
            .iter()
            .map(|field| format!("{field} = ?"))
            .collect::<Vec<_>>()
            .join(", ");
        let predicates = fields
            .iter()
            .map(|field| format!("{field} COLLATE BINARY IS ?"))
            .collect::<Vec<_>>()
            .join(" AND ");
        connection
            .execute(
                &format!("UPDATE {} SET {assignments} WHERE {predicates}", self.table),
                params_from_iter(to.into_iter().chain(from)),
            )
            .map_err(sql_error)?;
        Ok(())
    }

    fn insert(
        &self,
        connection: &Connection,
        mut key: Vec<Value>,
        position: i64,
        sequence: i64,
    ) -> DbResult<()> {
        self.remove(connection, &key)?;
        key.extend([Value::Integer(position), Value::Integer(sequence)]);
        let placeholders = vec!["?"; key.len()].join(", ");
        connection
            .execute(
                &format!("INSERT INTO {} VALUES ({placeholders})", self.table),
                params_from_iter(key),
            )
            .map_err(sql_error)?;
        Ok(())
    }
}

fn row_source(table: &str, fields: &[String], order: Option<&RowOrder>) -> (String, String) {
    let natural = fields
        .iter()
        .map(|field| format!("source.{field} COLLATE BINARY"))
        .collect::<Vec<_>>()
        .join(", ");
    match order {
        Some(order) => (
            order.source(table),
            format!(
                "display_order.position IS NULL, display_order.position, display_order.sequence, {natural}"
            ),
        ),
        None => (format!("{table} AS source"), natural),
    }
}

fn snapshot_order(
    connection: &Connection,
    table: &str,
    key: &[String],
    previous: Option<&RowOrder>,
) -> DbResult<(RowOrder, i64)> {
    let id = uuid::Uuid::new_v4().simple();
    let order = RowOrder {
        table: format!("temp.nexus_order_{id}"),
        key: key.to_vec(),
    };
    let fields = order.key_fields();
    let keys = key.iter().map(|name| identifier(name)).collect::<Vec<_>>();
    let (source, sort) = row_source(table, &keys, previous);
    let selected = keys
        .iter()
        .zip(&fields)
        .map(|(key, field)| format!("source.{key} AS {field}"))
        .collect::<Vec<_>>()
        .join(", ");
    let table = &order.table;
    // 用当前显示顺序确定插入位置。临时表只存在于编辑器连接中。
    connection
        .execute_batch(&format!(
            "CREATE TABLE {table} AS SELECT {selected},
                 ROW_NUMBER() OVER (ORDER BY {sort}) - 1 AS position, 0 AS sequence FROM {source};
             CREATE UNIQUE INDEX temp.nexus_order_key_{id} ON nexus_order_{id} ({});",
            fields
                .iter()
                .map(|field| format!("{field} COLLATE BINARY"))
                .collect::<Vec<_>>()
                .join(", ")
        ))
        .map_err(sql_error)?;
    let count = connection
        .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .map_err(sql_error)?;
    Ok((order, count))
}

fn read_page(session: &mut Session, name: &str, page: i64) -> DbResult<Page> {
    let transaction = session.connection.transaction().map_err(sql_error)?;
    let version = version(&transaction, session.revision)?;
    let Table { columns, key } = describe(&transaction, name, session.writable)?;
    let table = format!("main.{}", identifier(name));
    let total: i64 = transaction
        .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .map_err(sql_error)?;
    let page = page.clamp(1, 1 + total.saturating_sub(1).max(0) / PAGE_SIZE);
    let fields: Vec<_> = columns
        .iter()
        .map(|column| identifier(&column.name))
        .collect();
    let keys: Vec<_> = key.iter().map(|name| identifier(name)).collect();
    let order = session.orders.get(name).filter(|order| order.key == key);
    let (source, sort) = row_source(&table, if keys.is_empty() { &fields } else { &keys }, order);
    let selected = fields
        .iter()
        .chain(&keys)
        .map(|field| format!("source.{field}"))
        .collect::<Vec<_>>()
        .join(", ");
    let mut statement = transaction
        .prepare(&format!(
            "SELECT {selected} FROM {source} ORDER BY {sort} LIMIT ?1 OFFSET ?2"
        ))
        .map_err(sql_error)?;
    let rows = statement
        .query_map(params![PAGE_SIZE, (page - 1) * PAGE_SIZE], |row| {
            let cells = (0..fields.len())
                .map(|index| row.get_ref(index).map(|value| Cell::from_sql(value, false)))
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let identity = (fields.len()..fields.len() + keys.len())
                .map(|index| row.get_ref(index).map(|value| Cell::from_sql(value, true)))
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let key = (!identity.is_empty()
                && identity
                    .iter()
                    .all(|value| !matches!(value, Cell::Null | Cell::Binary(_))))
            .then_some(identity);
            Ok(Row { key, cells })
        })
        .map_err(sql_error)?
        .collect::<rusqlite::Result<_>>()
        .map_err(sql_error)?;
    Ok(Page {
        columns,
        rows,
        total,
        page,
        page_size: PAGE_SIZE,
        version,
    })
}

fn save_rows(
    session: &mut Session,
    name: &str,
    expected: &str,
    rows: Vec<RowEdit>,
    inserts: Vec<RowInsert>,
    deletes: Vec<RowDelete>,
) -> DbResult<()> {
    if !session.writable {
        return Err("数据库为只读。".into());
    }
    let transaction = session
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql_error)?;
    if version(&transaction, session.revision)? != expected {
        return Err("数据库内容已发生变化。当前修改已保留，请核对后再编辑。".into());
    }
    let table = describe(&transaction, name, true)?;
    if table.key.is_empty() {
        return Err("此表无法唯一定位记录，只支持预览。".into());
    }
    let predicates = table
        .key
        .iter()
        .map(|key| format!("{} COLLATE BINARY IS ?", identifier(key)))
        .collect::<Vec<_>>()
        .join(" AND ");
    let table_name = format!("main.{}", identifier(name));
    let previous_order = session.orders.get(name);
    let existing_order = previous_order.filter(|order| order.key == table.key);
    let next_order = if inserts.is_empty() {
        None
    } else {
        let (order, count) = snapshot_order(&transaction, &table_name, &table.key, existing_order)?;
        if inserts
            .iter()
            .any(|row| !(0..=count).contains(&row.position))
        {
            return Err("新增记录的位置已失效，请刷新表格后重试。".into());
        }
        Some(order)
    };
    let order = next_order.as_ref().or(existing_order);
    let returning = table
        .key
        .iter()
        .map(|key| identifier(key))
        .collect::<Vec<_>>()
        .join(", ");
    let read_key = |row: &rusqlite::Row<'_>| {
        (0..table.key.len())
            .map(|index| row.get::<_, Value>(index))
            .collect::<rusqlite::Result<Vec<_>>>()
    };
    for RowDelete { key } in deletes {
        if key.len() != table.key.len() {
            return Err("删除缺少有效的记录标识。".into());
        }
        let values = key.iter().map(Cell::to_sql).collect::<DbResult<Vec<_>>>()?;
        let sql = format!("DELETE FROM {table_name} WHERE {predicates}");
        if transaction
            .execute(&sql, params_from_iter(&values))
            .map_err(sql_error)?
            != 1
        {
            return Err("记录已变化或无法唯一定位，所有修改均已回滚。".into());
        }
        if let Some(order) = order {
            order.remove(&transaction, &values)?;
        }
    }
    for row in rows {
        if row.key.len() != table.key.len() || row.cells.is_empty() {
            return Err("修改缺少记录标识或单元格。".into());
        }
        let mut assignments = Vec::new();
        let mut values = Vec::new();
        let mut originals = Vec::new();
        let mut comparisons = Vec::new();
        for cell in row.cells {
            if !table
                .columns
                .iter()
                .any(|column| column.name == cell.column && column.editable)
                || matches!(&cell.value, Cell::Blob(_) | Cell::Binary(_))
            {
                return Err("此单元格只支持预览。".into());
            }
            let column = identifier(&cell.column);
            assignments.push(format!("{column} = ?"));
            values.push(cell.value.to_sql()?);
            let original = cell.original.to_sql()?;
            comparisons.push(format!(
                "typeof({column}) = typeof(?) AND {column} COLLATE BINARY IS ?"
            ));
            originals.push(original.clone());
            originals.push(original);
        }
        let key = row
            .key
            .iter()
            .map(Cell::to_sql)
            .collect::<DbResult<Vec<_>>>()?;
        values.extend(key.iter().cloned());
        values.extend(originals);
        let sql = format!(
            "UPDATE {table_name} SET {} WHERE {predicates} AND {}",
            assignments.join(", "),
            comparisons.join(" AND ")
        );
        let affected = if let Some(order) = order {
            let mut statement = transaction
                .prepare(&format!("{sql} RETURNING {returning}"))
                .map_err(sql_error)?;
            let updated = statement
                .query_map(params_from_iter(values), read_key)
                .map_err(sql_error)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(sql_error)?;
            let count = updated.len();
            if let [updated] = updated.as_slice() {
                order.rename_key(&transaction, key, updated.clone())?;
            }
            count
        } else {
            transaction
                .execute(&sql, params_from_iter(values))
                .map_err(sql_error)?
        };
        if affected != 1 {
            return Err("记录已变化或无法唯一定位，所有修改均已回滚。".into());
        }
    }
    let mut sequence = -(inserts.len() as i64);
    for row in inserts {
        let mut columns = Vec::new();
        let mut values = Vec::new();
        for cell in row.cells {
            if !table
                .columns
                .iter()
                .any(|column| column.name == cell.column && column.editable)
                || matches!(&cell.value, Cell::Blob(_) | Cell::Binary(_))
            {
                return Err("此单元格只支持预览。".into());
            }
            columns.push(identifier(&cell.column));
            values.push(cell.value.to_sql()?);
        }
        let sql = if columns.is_empty() {
            format!("INSERT INTO {table_name} DEFAULT VALUES")
        } else {
            let placeholders = vec!["?"; columns.len()].join(", ");
            format!(
                "INSERT INTO {table_name} ({}) VALUES ({placeholders})",
                columns.join(", ")
            )
        };
        let key = transaction
            .query_row(
                &format!("{sql} RETURNING {returning}"),
                params_from_iter(values),
                read_key,
            )
            .map_err(sql_error)?;
        if let Some(order) = &next_order {
            order.insert(&transaction, key, row.position, sequence)?;
        }
        sequence += 1;
    }
    if next_order.is_some()
        && let Some(previous) = previous_order
    {
        transaction
            .execute_batch(&format!("DROP TABLE {}", previous.table))
            .map_err(sql_error)?;
    }
    transaction.commit().map_err(sql_error)?;
    if let Some(order) = next_order {
        session.orders.insert(name.to_owned(), order);
    }
    session.revision += 1;
    Ok(())
}

#[derive(Serialize)]
pub struct QueryResult {
    columns: Vec<String>,
    rows: Vec<Vec<Cell>>,
    affected: u64,
    truncated: bool,
}

fn query_sql(session: &mut Session, sql: &str) -> DbResult<QueryResult> {
    let mut batch = rusqlite::Batch::new(&session.connection, sql);
    let mut statement = batch.next().map_err(sql_error)?.ok_or("请输入 SQL。")?;
    if batch.next().map_err(sql_error)?.is_some() {
        return Err("请每次执行一条 SQL 语句。".into());
    }
    let readonly = statement.readonly();
    if !session.writable && !readonly {
        return Err("数据库为只读。".into());
    }
    let columns = statement
        .column_names()
        .iter()
        .map(|name| (*name).to_owned())
        .collect::<Vec<_>>();
    let mut rows = Vec::new();
    let mut truncated = false;
    {
        let mut cursor = statement.query([]).map_err(sql_error)?;
        while let Some(row) = cursor.next().map_err(sql_error)? {
            if rows.len() < 1000 {
                rows.push(
                    (0..columns.len())
                        .map(|index| row.get_ref(index).map(|value| Cell::from_sql(value, false)))
                        .collect::<rusqlite::Result<Vec<_>>>()
                        .map_err(sql_error)?,
                );
            } else {
                truncated = true;
                if readonly {
                    break;
                }
            }
        }
    }
    drop(statement);
    if !session.connection.is_autocommit() {
        session
            .connection
            .execute_batch("ROLLBACK")
            .map_err(sql_error)?;
        return Err("SQL 会话每次自动提交，请直接执行查询或修改语句。".into());
    }
    if !readonly {
        session.revision += 1;
        session.orders.clear();
    }
    Ok(QueryResult {
        columns,
        rows,
        affected: if readonly {
            0
        } else {
            session.connection.changes()
        },
        truncated,
    })
}

#[tauri::command]
pub async fn database_query(
    session: String,
    sql: String,
    window: Window,
    state: tauri::State<'_, DatabaseState>,
) -> DbResult<QueryResult> {
    with_session(&state, &window, session, move |session| {
        query_sql(session, &sql)
    })
    .await
}

async fn with_session<T: Send + 'static>(
    state: &DatabaseState,
    window: &Window,
    id: String,
    operation: impl FnOnce(&mut Session) -> DbResult<T> + Send + 'static,
) -> DbResult<T> {
    let session = state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .get(&(window.label().to_owned(), id))
        .cloned()
        .ok_or("数据库已关闭，请重新打开文件。")?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut session = session.lock().map_err(|e| e.to_string())?;
        operation(&mut session)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn database_open(
    path: String,
    password: Option<String>,
    read_only: bool,
    window: Window,
    state: tauri::State<'_, DatabaseState>,
) -> DbResult<DatabaseOpen> {
    let label = window.label().to_owned();
    let read_only = read_only || label.starts_with("window-snapshot-");
    let opened = tauri::async_runtime::spawn_blocking(move || {
        open_session(Path::new(&path), password.as_deref(), read_only)
    })
    .await
    .map_err(|e| e.to_string())??;
    let Some((connection, tables)) = opened else {
        return Ok(DatabaseOpen::Locked);
    };
    let session = uuid::Uuid::new_v4().to_string();
    let mut sessions = state.0.lock().map_err(|e| e.to_string())?;
    if window.app_handle().get_window(&label).is_none() {
        return Err("数据库窗口已关闭。".into());
    }
    sessions.insert((label, session.clone()), Arc::new(Mutex::new(connection)));
    Ok(DatabaseOpen::Ready { session, tables })
}

#[tauri::command]
pub async fn database_page(
    session: String,
    table: String,
    page: i64,
    window: Window,
    state: tauri::State<'_, DatabaseState>,
) -> DbResult<Page> {
    with_session(&state, &window, session, move |session| {
        read_page(session, &table, page)
    })
    .await
}

#[tauri::command]
pub async fn database_tables(
    session: String,
    window: Window,
    state: tauri::State<'_, DatabaseState>,
) -> DbResult<Vec<String>> {
    with_session(&state, &window, session, |session| {
        tables(&session.connection).map_err(sql_error)
    })
    .await
}

#[tauri::command]
pub async fn database_save(
    session: String,
    table: String,
    version: String,
    rows: Vec<RowEdit>,
    inserts: Vec<RowInsert>,
    deletes: Vec<RowDelete>,
    window: Window,
    state: tauri::State<'_, DatabaseState>,
) -> DbResult<()> {
    with_session(&state, &window, session, move |session| {
        save_rows(session, &table, &version, rows, inserts, deletes)
    })
    .await
}

#[tauri::command]
pub fn database_close(
    session: String,
    window: Window,
    state: tauri::State<'_, DatabaseState>,
) -> DbResult<()> {
    state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&(window.label().to_owned(), session));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sql_session_queries_writes_and_enforces_limits() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("query.db");
        Connection::open(&path)
            .unwrap()
            .execute_batch("CREATE TABLE records (id INTEGER PRIMARY KEY, name TEXT)")
            .unwrap();
        let (mut session, _) = open_session(&path, None, false).unwrap().unwrap();
        assert_eq!(
            query_sql(
                &mut session,
                "INSERT INTO records VALUES (1, '中文') RETURNING id"
            )
            .unwrap()
            .rows
            .len(),
            1
        );
        let result = query_sql(&mut session, "SELECT name, NULL, x'ff' FROM records").unwrap();
        assert_eq!(result.columns.len(), 3);
        assert!(matches!(&result.rows[0][0], Cell::Text(value) if value == "中文"));
        assert!(matches!(&result.rows[0][1], Cell::Null));
        assert!(matches!(&result.rows[0][2], Cell::Binary(1)));
        assert!(query_sql(&mut session, "DELETE FROM records; SELECT 1").is_err());
        assert_eq!(
            query_sql(&mut session, "SELECT * FROM records")
                .unwrap()
                .rows
                .len(),
            1
        );
        assert!(query_sql(&mut session, "BEGIN").is_err());
        assert!(session.connection.is_autocommit());
        let result = query_sql(&mut session, "WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<1002) SELECT i FROM ids").unwrap();
        assert_eq!(result.rows.len(), 1000);
        assert!(result.truncated);
        let (mut readonly, _) = open_session(&path, None, true).unwrap().unwrap();
        assert!(query_sql(&mut readonly, "DELETE FROM records").is_err());
        assert_eq!(
            query_sql(&mut readonly, "SELECT * FROM records")
                .unwrap()
                .rows
                .len(),
            1
        );
    }

    #[test]
    fn pages_and_updates_plain_sqlite_without_losing_concurrent_changes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("records.db");
        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch(
                "CREATE TABLE \"record list\" (id INTEGER PRIMARY KEY, name TEXT UNIQUE);
                 WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM ids WHERE i < 401)
                 INSERT INTO \"record list\" SELECT i, 'row ' || i FROM ids;",
            )
            .unwrap();
        let (mut session, names) = open_session(&path, None, false).unwrap().unwrap();
        assert_eq!(names, ["record list"]);
        let first = read_page(&mut session, "record list", 1).unwrap();
        let last = read_page(&mut session, "record list", 999).unwrap();
        assert_eq!((first.rows.len(), first.total), (200, 401));
        assert_eq!((last.page, last.rows.len()), (3, 1));
        let change = |id: i64, original: &str, value: &str| RowEdit {
            key: vec![Cell::Integer(id.to_string())],
            cells: vec![CellEdit {
                column: "name".into(),
                original: Cell::Text(original.into()),
                value: Cell::Text(value.into()),
            }],
        };
        let row_name = |id| {
            writer
                .query_row(
                    "SELECT name FROM \"record list\" WHERE id = ?",
                    [id],
                    |row| row.get::<_, String>(0),
                )
                .unwrap()
        };
        assert!(
            save_rows(
                &mut session,
                "record list",
                &first.version,
                vec![
                    change(1, "row 1", "changed"),
                    change(401, "row 401", "row 2"),
                ],
                vec![],
                vec![],
            )
            .is_err()
        );
        assert_eq!(row_name(1), "row 1");
        save_rows(
            &mut session,
            "record list",
            &first.version,
            vec![
                change(1, "row 1", "changed"),
                change(401, "row 401", "last"),
            ],
            vec![],
            vec![],
        )
        .unwrap();
        assert_eq!(row_name(401), "last");

        let page = read_page(&mut session, "record list", 1).unwrap();
        writer
            .execute(
                "UPDATE \"record list\" SET name = 'external' WHERE id = 1",
                [],
            )
            .unwrap();
        assert!(
            save_rows(
                &mut session,
                "record list",
                &page.version,
                vec![change(1, "changed", "overwrite")],
                vec![],
                vec![],
            )
            .is_err()
        );
        assert_eq!(row_name(1), "external");
    }

    #[test]
    fn saves_inserts_and_deletes_atomically_using_column_defaults() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("rows.db");
        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch(
                "CREATE TABLE records (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT 'default');
                 INSERT INTO records VALUES (1, 'first'), (2, 'delete me');",
            )
            .unwrap();
        let (mut session, _) = open_session(&path, None, false).unwrap().unwrap();
        let page = read_page(&mut session, "records", 1).unwrap();
        let delete = || {
            vec![RowDelete {
                key: vec![Cell::Integer("2".into())],
            }]
        };
        assert!(
            save_rows(
                &mut session,
                "records",
                &page.version,
                vec![],
                vec![RowInsert {
                    position: 2,
                    cells: vec![InsertCell {
                        column: "name".into(),
                        value: Cell::Null,
                    }],
                }],
                delete(),
            )
            .is_err()
        );
        let page = read_page(&mut session, "records", 1).unwrap();
        assert!(matches!(&page.rows[1].cells[1], Cell::Text(name) if name == "delete me"));

        save_rows(
            &mut session,
            "records",
            &page.version,
            vec![],
            vec![
                RowInsert {
                    position: 2,
                    cells: vec![],
                },
                RowInsert {
                    position: 2,
                    cells: vec![InsertCell {
                        column: "name".into(),
                        value: Cell::Text("new".into()),
                    }],
                },
            ],
            delete(),
        )
        .unwrap();
        let page = read_page(&mut session, "records", 1).unwrap();
        assert_eq!(page.total, 3);
        assert!(matches!(&page.rows[1].cells[1], Cell::Text(name) if name == "default"));
        assert!(matches!(&page.rows[2].cells[1], Cell::Text(name) if name == "new"));
    }

    #[test]
    fn retains_insert_positions_across_pages_and_later_saves() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("ordered.db");
        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch(
                "CREATE TABLE records (id INTEGER PRIMARY KEY);
                 WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM ids WHERE id < 201)
                 INSERT INTO records SELECT id FROM ids;",
            )
            .unwrap();
        let (mut session, _) = open_session(&path, None, false).unwrap().unwrap();
        let page = read_page(&mut session, "records", 1).unwrap();
        save_rows(
            &mut session,
            "records",
            &page.version,
            vec![],
            vec![
                RowInsert {
                    position: 1,
                    cells: vec![],
                },
                RowInsert {
                    position: 1,
                    cells: vec![],
                },
                RowInsert {
                    position: 201,
                    cells: vec![],
                },
            ],
            vec![],
        )
        .unwrap();
        let ids = |page: Page| {
            page.rows
                .into_iter()
                .map(|row| match &row.cells[0] {
                    Cell::Integer(value) => value.parse::<i64>().unwrap(),
                    _ => panic!("记录缺少整数主键"),
                })
                .collect::<Vec<_>>()
        };
        let first = read_page(&mut session, "records", 1).unwrap();
        assert_eq!(&ids(first)[..4], &[1, 202, 203, 2]);
        let next = read_page(&mut session, "records", 2).unwrap();
        let version = next.version.clone();
        assert_eq!(ids(next), [199, 200, 201, 204]);

        save_rows(
            &mut session,
            "records",
            &version,
            vec![RowEdit {
                key: vec![Cell::Integer("202".into())],
                cells: vec![CellEdit {
                    column: "id".into(),
                    original: Cell::Integer("202".into()),
                    value: Cell::Integer("300".into()),
                }],
            }],
            vec![RowInsert {
                position: 204,
                cells: vec![],
            }],
            vec![RowDelete {
                key: vec![Cell::Integer("203".into())],
            }],
        )
        .unwrap();
        assert_eq!(
            &ids(read_page(&mut session, "records", 1).unwrap())[..3],
            &[1, 300, 2]
        );
        assert_eq!(
            ids(read_page(&mut session, "records", 2).unwrap()),
            [200, 201, 204, 301]
        );
    }

    #[test]
    fn unlocks_sqlcipher_and_locates_a_composite_primary_key() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("locked.sqlite");
        let password = "引号'\"";
        let connection = Connection::open(&path).unwrap();
        assert_eq!(
            unsafe {
                rusqlite::ffi::sqlite3_key(
                    connection.handle(),
                    password.as_ptr().cast(),
                    password.len() as i32,
                )
            },
            rusqlite::ffi::SQLITE_OK
        );
        connection.execute_batch(
            "CREATE TABLE \"my\"\"table\" (a TEXT, b INTEGER, value TEXT, PRIMARY KEY(a, b)) WITHOUT ROWID;
             INSERT INTO \"my\"\"table\" VALUES ('key', 9223372036854775807, NULL);",
        ).unwrap();
        drop(connection);
        assert!(open_session(&path, None, false).unwrap().is_none());
        assert!(open_session(&path, Some("wrong"), false).is_err());
        let (mut session, names) = open_session(&path, Some(password), false).unwrap().unwrap();
        let name = &names[0];
        let mut page = read_page(&mut session, name, 1).unwrap();
        let row = page.rows.pop().unwrap();
        assert!(matches!(row.cells[2], Cell::Null));
        assert!(matches!(row.cells[1], Cell::Integer(ref value) if value == "9223372036854775807"));
        save_rows(
            &mut session,
            name,
            &page.version,
            vec![RowEdit {
                key: row.key.unwrap(),
                cells: vec![CellEdit {
                    column: "value".into(),
                    original: Cell::Null,
                    value: Cell::Text(String::new()),
                }],
            }],
            vec![],
            vec![],
        )
        .unwrap();
        let (mut readonly, _) = open_session(&path, Some(password), true).unwrap().unwrap();
        let page = read_page(&mut readonly, name, 1).unwrap();
        assert!(page.columns.iter().all(|column| !column.editable));
        assert!(matches!(page.rows[0].cells[2], Cell::Text(ref value) if value.is_empty()));
    }
}
