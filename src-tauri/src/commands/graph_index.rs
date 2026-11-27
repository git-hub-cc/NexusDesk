use super::graph_cmds::{GraphCategory, get_graph_categories};
use crate::state::AppState;
use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;
use std::time::SystemTime;
use tauri::State;

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    id: i64,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    comment: Option<String>,
    children: Vec<Node>,
    source_path: String,
    source_line: i64,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    chain_id: Option<usize>,
}
struct Entry {
    version: (Option<SystemTime>, u64),
    overlay: Option<String>,
    nodes: Vec<Node>,
    names: HashMap<String, Vec<Vec<usize>>>,
}
#[derive(Default)]
struct Index {
    root: Option<String>,
    files: BTreeMap<String, Entry>,
    counts: HashMap<String, usize>,
}
static INDEX: Mutex<Option<Index>> = Mutex::new(None);

fn parse(content: &str, path: &str) -> (Vec<Node>, HashMap<String, Vec<Vec<usize>>>) {
    let mut roots: Vec<Node> = Vec::new();
    let mut stack: Vec<(usize, Vec<usize>)> = Vec::new();
    let mut names: HashMap<String, Vec<Vec<usize>>> = HashMap::new();
    for (id, line) in content
        .trim_start_matches('\u{feff}')
        .split('\n')
        .enumerate()
    {
        if line.trim().is_empty() {
            continue;
        }
        let indent = line
            .chars()
            .take_while(|c| *c == ' ' || *c == '\t')
            .fold(0, |n, c| if c == '\t' { n + 4 - n % 4 } else { n + 1 });
        while stack.last().is_some_and(|(n, _)| *n >= indent) {
            stack.pop();
        }
        let (name, comment) = line
            .trim()
            .split_once("//")
            .map_or((line.trim(), None), |(n, c)| (n.trim(), Some(c.trim())));
        if name.is_empty() {
            continue;
        }
        let mut address = stack.last().map(|(_, p)| p.clone()).unwrap_or_default();
        let mut children = &mut roots;
        for &i in &address {
            children = &mut children[i].children;
        }
        address.push(children.len());
        children.push(Node {
            id: id as i64,
            name: name.into(),
            comment: comment.filter(|c| !c.is_empty()).map(String::from),
            children: vec![],
            source_path: path.into(),
            source_line: id as i64 + 1,
            kind: String::new(),
            chain_id: None,
        });
        names.entry(name.into()).or_default().push(address.clone());
        stack.push((indent, address));
    }
    (roots, names)
}
impl Index {
    fn remove(&mut self, path: &str) {
        if let Some(entry) = self.files.remove(path) {
            for name in entry.names.keys() {
                if let Some(count) = self.counts.get_mut(name) {
                    *count -= 1;
                    if *count == 0 {
                        self.counts.remove(name);
                    }
                }
            }
        }
    }
    fn update(&mut self, path: &str, overlay: Option<&String>) -> Result<(), String> {
        let metadata = std::fs::metadata(path).map_err(|e| e.to_string())?;
        let version = (metadata.modified().ok(), metadata.len());
        if self
            .files
            .get(path)
            .is_some_and(|e| e.version == version && e.overlay.as_ref() == overlay)
        {
            return Ok(());
        }
        let content = match overlay {
            Some(text) => text.clone(),
            None => std::fs::read_to_string(path).map_err(|e| e.to_string())?,
        };
        let (nodes, names) = parse(&content, path);
        self.remove(path);
        for name in names.keys() {
            *self.counts.entry(name.clone()).or_default() += 1;
        }
        self.files.insert(
            path.into(),
            Entry {
                version,
                overlay: overlay.cloned(),
                nodes,
                names,
            },
        );
        Ok(())
    }
    fn reverse(&self, name: &str) -> Node {
        let mut root = Node {
            id: -1,
            name: name.into(),
            comment: None,
            children: vec![],
            source_path: String::new(),
            source_line: 0,
            kind: "target".into(),
            chain_id: None,
        };
        let mut chain = 0;
        fn mark(node: &mut Node, chain: usize) {
            node.kind = "descendant".into();
            node.chain_id = Some(chain);
            for child in &mut node.children {
                mark(child, chain);
            }
        }
        for entry in self.files.values() {
            for address in entry.names.get(name).into_iter().flatten() {
                let mut nodes = &entry.nodes;
                let mut ancestors = Vec::new();
                for &i in address {
                    let node = &nodes[i];
                    ancestors.push(node);
                    nodes = &node.children;
                }
                let node = ancestors.pop().unwrap();
                if root.source_path.is_empty() {
                    root.source_path = node.source_path.clone();
                    root.source_line = node.source_line;
                }
                let mut parent = &mut root;
                for ancestor in ancestors.into_iter().rev() {
                    let mut child = ancestor.clone();
                    child.children.clear();
                    child.kind = "ancestor".into();
                    child.chain_id = Some(chain);
                    parent.children.push(child);
                    parent = parent.children.last_mut().unwrap();
                }
                for mut child in node.children.clone() {
                    mark(&mut child, chain);
                    root.children.push(child);
                }
                chain += 1;
            }
        }
        root
    }
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    categories: Vec<GraphCategory>,
    counts: HashMap<String, usize>,
    reverse_tree: Option<Node>,
    error: String,
}
#[tauri::command]
pub async fn query_graph_index(
    root: Option<String>,
    overlays: HashMap<String, String>,
    name: Option<String>,
    state: State<'_, AppState>,
) -> Result<Snapshot, String> {
    let categories = if root.is_some() {
        get_graph_categories(state)?
    } else {
        vec![]
    };
    tauri::async_runtime::spawn_blocking(move || refresh_index(root, overlays, name, categories))
        .await
        .map_err(|e| e.to_string())?
}

fn path_key(path: &str) -> String {
    if cfg!(windows) {
        path.replace('/', "\\").to_lowercase()
    } else {
        path.into()
    }
}

fn refresh_index(
    root: Option<String>,
    overlays: HashMap<String, String>,
    name: Option<String>,
    categories: Vec<GraphCategory>,
) -> Result<Snapshot, String> {
    let mut guard = INDEX.lock().map_err(|e| e.to_string())?;
    let index = guard.get_or_insert_with(Index::default);
    if index.root != root {
        *index = Index {
            root,
            ..Index::default()
        };
    }
    let paths: BTreeMap<String, String> = categories
        .iter()
        .flat_map(|c| {
            c.files
                .iter()
                .filter(|p| !c.missing_files.contains(p))
                .map(|p| (path_key(p), p.clone()))
        })
        .collect();
    for path in index
        .files
        .keys()
        .filter(|p| paths.get(&path_key(p)) != Some(*p))
        .cloned()
        .collect::<Vec<_>>()
    {
        index.remove(&path);
    }
    let mut errors = Vec::new();
    let overlays: HashMap<_, _> = overlays
        .into_iter()
        .map(|(p, c)| (path_key(&p), c))
        .collect();
    for (key, path) in paths {
        if let Err(e) = index.update(&path, overlays.get(&key)) {
            index.remove(&path);
            errors.push(format!("{path}: {e}"));
        }
    }
    Ok(Snapshot {
        categories,
        counts: index.counts.clone(),
        reverse_tree: name.map(|n| index.reverse(&n)),
        error: errors.join("\n"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlays_counts_reverse_and_removal() {
        let path =
            std::env::temp_dir().join(format!("nexus-graph-index-{}.tree", std::process::id()));
        std::fs::write(&path, "root\n  shared // note\n    leaf\n  shared").unwrap();
        let path = path.to_string_lossy().into_owned();
        let mut index = Index::default();
        index.update(&path, None).unwrap();
        assert_eq!(index.counts["shared"], 1);
        let reverse = index.reverse("shared");
        assert_eq!(reverse.source_line, 2);
        assert_eq!(reverse.children.len(), 3);
        assert_eq!(reverse.children[0].name, "root");
        assert_eq!(reverse.children[1].name, "leaf");
        assert_eq!(reverse.children[1].source_line, 3);
        assert_eq!(reverse.children[2].chain_id, Some(1));
        let overlay = "edited\n  shared".to_string();
        index.update(&path, Some(&overlay)).unwrap();
        assert!(!index.counts.contains_key("leaf"));
        assert_eq!(index.reverse("shared").children[0].name, "edited");
        index.update(&path, None).unwrap();
        assert_eq!(index.counts["leaf"], 1);
        index.remove(&path);
        assert!(index.counts.is_empty());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn parser_preserves_lines_tabs_bom_and_comment_indentation() {
        let (nodes, names) = parse(
            "\u{feff}root\r\n\tchild // note\r\n// comment\n  sibling\n\n",
            "test",
        );
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0].children[0].comment.as_deref(), Some("note"));
        assert_eq!(nodes[1].source_line, 4);
        assert_eq!(names["child"], vec![vec![0, 0]]);
    }
}
