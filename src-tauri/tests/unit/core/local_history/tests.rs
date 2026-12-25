use super::*;

#[test]
fn existing_entries_keep_their_content_after_source_migration() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE local_history(id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, created_at INTEGER NOT NULL, patch TEXT NOT NULL);
        CREATE TABLE local_history_heads(path TEXT PRIMARY KEY, content TEXT NOT NULL);
        INSERT INTO local_history_heads VALUES ('old.txt', 'before migration');").unwrap();
    conn.execute(
        "INSERT INTO local_history(path,created_at,patch) VALUES ('old.txt',?1,'')",
        [now()],
    )
    .unwrap();
    init(&conn).unwrap();
    init(&conn).unwrap();
    observe(&conn, "old.txt", "after migration", true).unwrap();
    let entries = list(&conn, "old.txt").unwrap();
    assert!(entries[0].external);
    assert!(!entries[1].external);
    assert_eq!(
        content(&conn, "old.txt", entries[1].id).unwrap(),
        "before migration"
    );
}

#[test]
fn identical_adjacent_versions_are_not_stored() {
    let c = Connection::open_in_memory().unwrap();
    init(&c).unwrap();
    record(&c, "a", "", "", now()).unwrap();
    let baseline = list(&c, "a").unwrap();
    for _ in 0..3 {
        record(&c, "a", "", "", now()).unwrap();
    }
    assert_eq!(list(&c, "a").unwrap().len(), 1);
    assert_eq!(list(&c, "a").unwrap()[0].id, baseline[0].id);

    record(&c, "a", "", "changed", now()).unwrap();
    let latest = list(&c, "a").unwrap()[0].id;
    for _ in 0..3 {
        record(&c, "a", "changed", "changed", now()).unwrap();
    }
    // 插入边界也会直接拒绝重复内容。
    append(&c, "a", "changed", "changed", now(), false).unwrap();
    let entries = list(&c, "a").unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].id, latest);
    assert_eq!(content(&c, "a", latest).unwrap(), "changed");

    // 回到旧版本属于实际变更，必须保留。
    record(&c, "a", "changed", "", now()).unwrap();
    let entries = list(&c, "a").unwrap();
    assert_eq!(entries.len(), 3);
    assert_eq!(content(&c, "a", entries[0].id).unwrap(), "");
    assert_eq!(content(&c, "a", entries[1].id).unwrap(), "changed");
    assert_eq!(content(&c, "a", entries[2].id).unwrap(), "");
}
#[test]
fn round_trip_unicode_external_edits_and_retention() {
    let c = Connection::open_in_memory().unwrap();
    init(&c).unwrap();
    record(
        &c,
        "a",
        "\u{521d}\u{59cb}\r\n",
        "\u{65b0}\u{1f642}\n",
        now(),
    )
    .unwrap();
    record(&c, "a", "external", "", now()).unwrap();
    let entries = list(&c, "a").unwrap();
    let texts: Vec<_> = entries
        .iter()
        .map(|e| content(&c, "a", e.id).unwrap())
        .collect();
    assert_eq!(
        texts,
        vec![
            "",
            "external",
            "\u{65b0}\u{1f642}\n",
            "\u{521d}\u{59cb}\r\n"
        ]
    );
    c.execute(
        "UPDATE local_history SET created_at=0 WHERE id=?1",
        [entries.last().unwrap().id],
    )
    .unwrap();
    prune(&c).unwrap();
    assert_eq!(
        content(&c, "a", entries[2].id).unwrap(),
        "\u{65b0}\u{1f642}\n"
    );
    assert!(content(&c, "a", entries[3].id).is_err());
    record(&c, "a", "", "", now()).unwrap();
    assert_eq!(list(&c, "a").unwrap().len(), 3);
    record(&c, "old", "before", "after", 0).unwrap();
    let old = list(&c, "old").unwrap();
    assert_eq!(old.len(), 2);
    assert_eq!(content(&c, "old", old[1].id).unwrap(), "before");
}
