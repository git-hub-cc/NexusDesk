import * as Dialog from "@radix-ui/react-dialog";
import { ChevronLeft, ChevronRight, Database, LockKeyhole, Plus, RefreshCw, Save, Table2, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type FormEvent } from "react";
import { DialogShell } from "@/components/DialogShell";
import { useWorkspaceStore, type Tab } from "@/stores/workspaceStore";
import {
  confirmDatabaseChanges, databaseApi, databaseEditors, type DatabaseCell, type DatabaseEdit,
  type DatabaseEditorActions, type DatabaseInsert, type DatabasePage, type DatabaseQuery, type DatabaseRow, type EditableDatabaseCell,
} from "@/utils/databaseEditor";
import { isSnapshot } from "@/utils/snapshot";

const cellTypes = [["text", "文本"], ["integer", "整数"], ["real", "实数"], ["null", "NULL"]] as const;
const control = "rounded border border-ide-panel-border bg-ide-bg px-2 py-1 outline-none focus:border-ide-accent";
const toolbarButton = "ide-button ide-button-secondary flex shrink-0 items-center gap-1 rounded px-2 py-1 disabled:opacity-40";
const rowButton = "rounded p-1 hover:bg-white/10 disabled:opacity-40";
const rowActionsWidth = 60;
const rowNumberWidth = 60;
const defaultColumnWidth = 180;
const minColumnWidth = 120;
const maxColumnWidth = 1200;

function displayCell(cell: DatabaseCell) {
  if (cell.type === "null") return "NULL";
  if (cell.type === "binary") return `二进制 · ${cell.value} B`;
  return cell.value;
}

function ExpandedTextarea({ value, ...props }: ComponentProps<"textarea"> & { value: string }) {
  return <textarea {...props} data-allow-native-focus autoFocus value={value} rows={2}
    className={`${control} min-h-12 max-h-[40vh] w-full min-w-0 resize-y [field-sizing:content]`} />;
}

function PasswordDialog({ busy, error, onClose, onUnlock }: {
  busy: boolean; error: string; onClose: () => void; onUnlock: (password: string) => void;
}) {
  const [password, setPassword] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!password || busy) return;
    onUnlock(password);
    setPassword("");
  };
  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogShell onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onPointerDownOutside={event => event.preventDefault()}>
      <Dialog.Title className="border-b border-ide-panel-border px-4 py-3 font-medium">解锁数据库</Dialog.Title>
      <form onSubmit={submit} className="flex flex-col gap-3 p-4">
        <Dialog.Description className="text-xs text-gray-400">如果这是 SQLCipher 数据库，请输入密码。</Dialog.Description>
        <label className="flex flex-col gap-1 text-xs">
          数据库密码
          <input className={control} data-allow-native-focus type="password" autoComplete="off" value={password}
            disabled={busy} onChange={event => setPassword(event.target.value)} />
        </label>
        {error && <div role="alert" className="text-xs text-red-400">{error}</div>}
        <footer className="flex justify-end gap-2">
          <Dialog.Close className={toolbarButton} disabled={busy}>取消</Dialog.Close>
          <button type="submit" className="ide-button ide-button-primary rounded px-3 py-1 disabled:opacity-40" disabled={busy || !password}>
            {busy ? "解锁中…" : "解锁"}
          </button>
        </footer>
      </form>
    </DialogShell>
  </Dialog.Root>;
}

interface CellInput {
  row: string;
  column: number;
  value: EditableDatabaseCell;
  original?: EditableDatabaseCell;
  key?: DatabaseCell[];
}

interface InsertDraft extends DatabaseInsert {
  id: string;
  page: number;
  index: number;
}

interface Draft {
  version: string;
  rows: Map<string, DatabaseEdit>;
  inserts: InsertDraft[];
  deletes: Map<string, DatabaseCell[]>;
}

export function DatabaseEditor({ tab, pane, active }: { tab: Tab; pane: "left" | "right"; active: boolean }) {
  const [status, setStatus] = useState<"opening" | "locked" | "ready" | "error">("opening");
  const [showPassword, setShowPassword] = useState(false);
  const [tables, setTables] = useState<string[]>([]);
  const [table, setTable] = useState<string | null>(null);
  const [data, setData] = useState<DatabasePage>();
  const [sqlView, setSqlView] = useState(false);
  const [sql, setSql] = useState("");
  const [queryResult, setQueryResult] = useState<DatabaseQuery>();
  const [queryError, setQueryError] = useState("");
  const [pageInput, setPageInput] = useState("1");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft>();
  const [input, setInput] = useState<CellInput>();
  const [expandedCell, setExpandedCell] = useState<{ row: string; column: number }>();
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});
  const columnDrag = useRef<{ pointer: number; x: number; width: number } | undefined>(undefined);
  const session = useRef<string | undefined>(undefined);
  const lifetime = useRef(0);
  const pending = useRef(false);
  const deciding = useRef(false);
  const grid = useRef<HTMLDivElement>(null);
  const actions = useRef<DatabaseEditorActions | undefined>(undefined);
  const maxPage = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const stale = !!draft && !!data && draft.version !== data.version;
  const readOnly = isSnapshot || !!tab.readOnly;
  const canChangeRows = !readOnly && !!data?.columns.some(column => column.editable);
  const rowActionsDisabled = busy || stale;
  const widths = data?.columns.map(column => columnWidths[JSON.stringify([table, column.name])] ?? defaultColumnWidth) ?? [];

  function resizeColumn(column: string, width: number) {
    const key = JSON.stringify([table, column]);
    const next = Math.max(minColumnWidth, Math.min(maxColumnWidth, width));
    setColumnWidths(previous => (previous[key] ?? defaultColumnWidth) === next ? previous : { ...previous, [key]: next });
  }

  async function run(operation: () => Promise<void>) {
    if (pending.current) return false;
    const generation = lifetime.current;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await operation();
      return true;
    } catch (error) {
      if (generation === lifetime.current) setError(String(error));
      return false;
    } finally {
      if (generation === lifetime.current) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  async function load(id: string, name: string, page: number, resetScroll = true) {
    const result = await databaseApi.page(id, name, page);
    if (session.current !== id) return;
    setExpandedCell(undefined);
    setTable(name);
    setData(result);
    setPageInput(String(result.page));
    if (resetScroll) grid.current?.scrollTo(0, 0);
  }

  async function open(password?: string) {
    const generation = lifetime.current;
    const success = await run(async () => {
      const result = await databaseApi.open(tab.path, password, readOnly);
      if (generation !== lifetime.current) {
        if (result.status === "ready") await databaseApi.close(result.session);
        return;
      }
      if (result.status === "locked") {
        setStatus("locked");
        setShowPassword(true);
        return;
      }
      session.current = result.session;
      setShowPassword(false);
      setStatus("ready");
      setTables(result.tables);
      const firstTable = result.tables[0];
      if (firstTable !== undefined) {
        setTable(firstTable);
        await load(result.session, firstTable, 1);
      }
    });
    if (generation === lifetime.current && !success && password === undefined && !session.current) setStatus("error");
  }

  useEffect(() => {
    lifetime.current++;
    void open();
    return () => {
      lifetime.current++;
      pending.current = false;
      const id = session.current;
      session.current = undefined;
      if (id) void databaseApi.close(id).catch(console.error);
    };
  }, [tab.path, readOnly]);

  useLayoutEffect(() => {
    const registered: DatabaseEditorActions = {
      dirty: () => actions.current?.dirty() ?? false,
      busy: () => actions.current?.busy() ?? false,
      save: () => actions.current?.save() ?? Promise.resolve(false),
      discard: () => actions.current?.discard(),
    };
    databaseEditors[pane].set(tab.id, registered);
    return () => { databaseEditors[pane].delete(tab.id); };
  }, [pane, tab.id]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = navigator.platform.toUpperCase().includes("MAC") ? event.metaKey : event.ctrlKey;
      if (!mod || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s"
        || event.isComposing || event.keyCode === 229 || useWorkspaceStore.getState().focusedPane !== pane) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void actions.current?.save();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, pane]);

  function draftFor(version: string): Draft {
    return draft ?? { version, rows: new Map(), inserts: [], deletes: new Map() };
  }

  function hasChanges(changes: Draft) {
    return changes.rows.size > 0 || changes.inserts.length > 0 || changes.deletes.size > 0;
  }

  function makeDraft() {
    if (!input || !data || stale) return draft;
    const column = data.columns[input.column].name;
    const changes = draftFor(data.version);
    if (!input.key || !input.original) {
      return {
        ...changes,
        inserts: changes.inserts.map(row => row.id === input.row
          ? { ...row, cells: [...row.cells.filter(cell => cell.column !== column), { column, value: input.value }] }
          : row),
      };
    }
    const rows = new Map(changes.rows);
    const cells = (rows.get(input.row)?.cells ?? []).filter(cell => cell.column !== column);
    if (JSON.stringify(input.value) !== JSON.stringify(input.original)) {
      cells.push({ column, value: input.value, original: input.original });
    }
    if (cells.length) rows.set(input.row, { key: input.key, cells });
    else rows.delete(input.row);
    const next = { ...changes, rows };
    return hasChanges(next) ? next : undefined;
  }

  function insertRow(index: number, before?: string) {
    if (!data || !canChangeRows || rowActionsDisabled || pending.current) return;
    const changes = makeDraft() ?? draftFor(data.version);
    const inserts = [...changes.inserts];
    const position = before === undefined ? inserts.length : inserts.findIndex(row => row.id === before);
    inserts.splice(position, 0, {
      id: `new-${crypto.randomUUID()}`, page: data.page, index,
      position: (data.page - 1) * data.pageSize + index, cells: [],
    });
    setDraft({ ...changes, inserts });
    setInput(undefined);
    setExpandedCell(undefined);
  }

  function deleteRow(id: string, key?: DatabaseCell[]) {
    if (!data || !canChangeRows || rowActionsDisabled || pending.current) return;
    const changes = makeDraft() ?? draftFor(data.version);
    const rows = new Map(changes.rows);
    const deletes = new Map(changes.deletes);
    rows.delete(id);
    if (key) deletes.set(id, key);
    const next = { ...changes, rows, deletes, inserts: changes.inserts.filter(row => row.id !== id) };
    setDraft(hasChanges(next) ? next : undefined);
    setInput(undefined);
    setExpandedCell(undefined);
  }

  function confirmInput() {
    setDraft(makeDraft());
    setInput(undefined);
  }

  async function save(fromConfirmation = false) {
    if (pending.current || deciding.current && !fromConfirmation || !session.current || table === null || !data) return false;
    const changes = makeDraft();
    setDraft(changes);
    setInput(undefined);
    if (!changes) return true;
    const id = session.current;
    let committed = false;
    const completed = await run(async () => {
      await databaseApi.save(id, table, changes.version, [...changes.rows.values()],
        changes.inserts.map(({ position, cells }) => ({ position, cells })), [...changes.deletes.values()]);
      committed = true;
      if (session.current !== id) return;
      setDraft(undefined);
      setData(undefined);
      await load(id, table, data.page, false);
    });
    return completed || committed;
  }

  const dirty = !!draft || !!input && JSON.stringify(input.value) !== JSON.stringify(input.original);
  useLayoutEffect(() => {
    actions.current = {
      dirty: () => dirty,
      busy: () => deciding.current || pending.current && dirty,
      save,
      discard: () => { setInput(undefined); setDraft(undefined); },
    };
  });
  useLayoutEffect(() => {
    const key = pane === "left" ? "leftTabs" : "rightTabs";
    useWorkspaceStore.setState(state => {
      const tabs = state[key];
      if (!tabs.some(item => item.id === tab.id && !!item.isDirty !== dirty)) return state;
      return { [key]: tabs.map(item => item.id === tab.id ? { ...item, isDirty: dirty } : item) };
    });
  }, [dirty, pane, tab.id]);

  async function changeView(description: string, change: (id: string) => Promise<void>) {
    const id = session.current;
    const editor = actions.current;
    if (!id || !editor || pending.current || deciding.current) return;
    const confirmation = confirmDatabaseChanges({ ...editor, save: () => save(true) }, description);
    deciding.current = true;
    const confirmed = await confirmation;
    deciding.current = false;
    if (confirmed && session.current === id) {
      setInput(undefined);
      await run(() => change(id));
    }
  }

  function changeTable(name: string) {
    if (name === table && !sqlView) return;
    void changeView("切换表前，是否保存当前修改？", async id => {
      await load(id, name, 1);
      setSqlView(false);
    });
  }

  function openSql() {
    if (sqlView) return;
    void changeView("打开 SQL 会话前，是否保存当前修改？", async () => {
      setSqlView(true);
      setExpandedCell(undefined);
    });
  }

  async function executeSql() {
    const id = session.current;
    if (!id || !sql.trim() || pending.current) return;
    setQueryError("");
    await run(async () => {
      try {
        const result = await databaseApi.query(id, sql);
        if (session.current !== id) return;
        setQueryResult(result);
        setTables(await databaseApi.tables(id));
      } catch (error) {
        if (session.current === id) setQueryError(String(error));
      }
    });
  }

  function refresh() {
    if (sqlView) {
      const id = session.current;
      if (id) void run(async () => {
        const names = await databaseApi.tables(id);
        if (session.current === id) setTables(names);
      });
      return;
    }
    void changeView("刷新前，是否保存当前修改？", async id => {
      const names = await databaseApi.tables(id);
      if (session.current !== id) return;
      setTables(names);
      const next = table !== null && names.includes(table) ? table : names[0];
      if (next !== undefined) {
        setTable(next);
        setData(undefined);
        await load(id, next, next === table ? data?.page ?? 1 : 1);
      } else {
        setTable(null);
        setData(undefined);
      }
    });
  }

  function jump(page: number) {
    const id = session.current;
    if (!id || table === null || !data || pending.current || !Number.isFinite(page)) return;
    const next = Math.min(maxPage, Math.max(1, page));
    setPageInput(String(data.page));
    if (next === data.page) return;
    confirmInput();
    void run(() => load(id, table, next));
  }

  if (status !== "ready") {
    return <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-sm">
      {status === "opening" ? <span role="status">正在打开数据库…</span> : status === "locked"
        ? <><LockKeyhole size={20} /><button className={toolbarButton} onClick={() => setShowPassword(true)}>解锁数据库</button></>
        : <><div role="alert" className="text-red-400">{error}</div><button className={toolbarButton} onClick={() => {
          setStatus("opening");
          void open();
        }}>重试</button></>}
      {active && showPassword && <PasswordDialog busy={busy} error={error}
        onClose={() => { setError(""); setShowPassword(false); }} onUnlock={password => void open(password)} />}
    </div>;
  }

  const insertsByIndex = new Map<number, InsertDraft[]>();
  for (const insert of draft?.inserts ?? []) {
    if (insert.page !== data?.page) continue;
    const inserts = insertsByIndex.get(insert.index) ?? [];
    inserts.push(insert);
    insertsByIndex.set(insert.index, inserts);
  }
  const visibleRows: { id: string; index: number; row?: DatabaseRow; insert?: InsertDraft }[] = [];
  data?.rows.forEach((row, index) => {
    for (const insert of insertsByIndex.get(index) ?? []) visibleRows.push({ id: insert.id, index, insert });
    const id = row.key ? JSON.stringify(row.key) : `row-${index}`;
    if (!draft?.deletes.has(id)) visibleRows.push({ id, index, row });
  });
  for (const insert of insertsByIndex.get(data?.rows.length ?? 0) ?? []) {
    visibleRows.push({ id: insert.id, index: insert.index, insert });
  }

  return <div className="flex h-full min-h-0 text-xs">
    <aside aria-label="数据库表" className="flex w-40 max-w-[40%] shrink-0 flex-col border-r border-ide-panel-border">
      <div className="workspace-toolbar flex shrink-0 items-center gap-2 border-b border-ide-panel-border px-3 py-2">
        <Database size={14} />表
      </div>
      <div className="min-h-0 flex-1 overflow-auto py-1">
        {tables.map(name => <button key={name} type="button" title={name} aria-current={!sqlView && name === table ? "true" : undefined}
          disabled={busy} onClick={() => changeTable(name)}
          className={`flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/5 ${!sqlView && name === table ? "bg-ide-accent/15 text-ide-accent" : ""}`}>
          <Table2 size={13} className="shrink-0" /><span className="truncate">{name}</span>
        </button>)}
      </div>
    </aside>
    <section aria-label="表数据" className="flex min-w-0 flex-1 flex-col">
      <header className="workspace-toolbar flex shrink-0 items-center gap-2 border-b border-ide-panel-border px-3 py-1">
        <span title={table ?? undefined} className="min-w-0 flex-1 truncate font-medium">{sqlView ? "SQL 会话" : table}</span>
        {!sqlView && data && !data.columns.some(column => column.editable) && <span className="shrink-0 text-gray-400">只读</span>}
        <button className={toolbarButton} disabled={busy} aria-pressed={sqlView} onClick={openSql}>SQL 会话</button>
        <button className={toolbarButton} title="保存 (Ctrl+S)" disabled={busy || !dirty || stale} onClick={() => void save()}><Save size={13} />保存</button>
        <button className={toolbarButton} disabled={busy} onClick={refresh}><RefreshCw size={13} />刷新</button>
      </header>
      {sqlView && <div className="flex shrink-0 flex-col gap-2 border-b border-ide-panel-border p-3">
        <textarea data-allow-native-focus aria-label="SQL 编辑器" spellCheck={false}
          className={`${control} h-36 min-h-20 w-full resize-y font-mono select-text`}
          placeholder="输入一条 SQL 语句，Ctrl+Enter 执行" value={sql} onChange={event => setSql(event.target.value)}
          onKeyDown={event => {
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault(); void executeSql();
            }
          }} />
        <div className="flex items-center justify-between gap-2">
          <span className="text-gray-400">{readOnly ? "数据库为只读" : "执行后直接写入数据库"}</span>
          <button className={toolbarButton} disabled={busy || !sql.trim()} onClick={() => void executeSql()}>
            {busy ? "执行中…" : "执行 SQL"}
          </button>
        </div>
      </div>}
      {sqlView && queryError && <div role="alert" className="px-3 py-2 text-red-400">{queryError}</div>}
      {(error || stale) && <div role="alert" className="shrink-0 border-b border-ide-panel-border px-3 py-2 text-amber-300">
        {error || "数据库内容已发生变化。刷新前可选择是否放弃当前修改。"}
      </div>}
      <div ref={grid} aria-busy={busy} className="min-h-0 flex-1 select-text overflow-auto">
        {sqlView ? <>
          {queryResult && queryResult.columns.length > 0 && <table className="border-collapse">
            <thead className="sticky top-0 bg-ide-bg"><tr>{queryResult.columns.map((name, index) =>
              <th key={index} className="min-w-32 border border-ide-panel-border px-2 py-1 text-left">{name}</th>)}</tr></thead>
            <tbody>{queryResult.rows.map((row, index) => <tr key={index}>{row.map((cell, column) =>
              <td key={column} data-allow-text-selection className="max-w-xl whitespace-pre-wrap break-words border border-ide-panel-border px-2 py-1">{displayCell(cell)}</td>)}</tr>)}</tbody>
          </table>}
          {!queryResult && <div className="p-4 text-gray-400">执行 SQL 后在此显示结果</div>}
        </> : data ? <table className="table-fixed border-collapse" style={{ width: widths.reduce(
          (total, width) => total + width, rowNumberWidth + (canChangeRows ? rowActionsWidth : 0)) }}>
          <colgroup>
            {canChangeRows && <col style={{ width: rowActionsWidth }} />}
            <col style={{ width: rowNumberWidth }} />
            {data.columns.map((column, index) => <col key={column.name} style={{ width: widths[index] }} />)}
          </colgroup>
          <thead className="sticky top-0 z-10 bg-ide-bg">
            <tr className="h-7">
              {canChangeRows && <th scope="col" className="border border-ide-panel-border text-gray-400">操作</th>}
              <th scope="col" className="border border-ide-panel-border text-gray-400">行号</th>
              {data.columns.map((column, index) => <th key={column.name} scope="col"
                className="relative border border-ide-panel-border pl-2 pr-3 text-left font-medium">
                <div className="truncate" title={column.declaration ? `${column.name} · ${column.declaration}` : column.name}>{column.name}</div>
                <div role="separator" tabIndex={0} data-allow-keyboard-focus aria-orientation="vertical" aria-label={`调整 ${column.name} 列宽`}
                  aria-valuenow={widths[index]} aria-valuemin={minColumnWidth} aria-valuemax={maxColumnWidth}
                  className="absolute inset-y-0 right-0 z-10 w-2 translate-x-1/2 cursor-col-resize touch-none select-none"
                  onPointerDown={event => {
                    if (event.button !== 0 || columnDrag.current) return;
                    event.preventDefault();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    columnDrag.current = { pointer: event.pointerId, x: event.clientX, width: widths[index] };
                  }}
                  onPointerMove={event => {
                    const drag = columnDrag.current;
                    if (drag?.pointer === event.pointerId) {
                      resizeColumn(column.name, drag.width + event.clientX - drag.x);
                    }
                  }}
                  onLostPointerCapture={event => {
                    if (columnDrag.current?.pointer === event.pointerId) columnDrag.current = undefined;
                  }}
                  onKeyDown={event => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    event.preventDefault();
                    resizeColumn(column.name, widths[index] + (event.key === "ArrowLeft" ? -16 : 16));
                  }} />
              </th>)}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map(({ id, index, row, insert }) => {
              const changes = insert?.cells ?? draft?.rows.get(id)?.cells;
              const key = row?.key ?? undefined;
              const rowNumber = (data.page - 1) * data.pageSize + index + 1;
              return <tr key={id} className={`h-7 hover:bg-white/5 ${insert ? "bg-ide-accent/10" : ""}`}>
                {canChangeRows && <td className="border border-ide-panel-border text-center">
                  <div className="flex items-center justify-center gap-1">
                    <button type="button" className={rowButton}
                      aria-label="在此行上方新增一行" title="在此行上方新增一行" disabled={rowActionsDisabled}
                      onClick={() => insertRow(index, insert?.id)}><Plus size={14} /></button>
                    <button type="button" className={`${rowButton} hover:text-red-400`}
                      aria-label="删除此行" title="删除此行" disabled={rowActionsDisabled || (!insert && !key)}
                      onClick={() => deleteRow(id, key)}><Trash2 size={14} /></button>
                  </div>
                </td>}
                <th scope="row" className="border border-ide-panel-border text-center font-normal tabular-nums text-gray-500">
                  {insert ? "新增" : rowNumber}
                </th>
                {data.columns.map((column, index) => {
                  const original = row?.cells[index];
                  const change = changes?.find(cell => cell.column === column.name);
                  const cell = change?.value ?? original;
                  const editable = (insert || key) && column.editable && original?.type !== "binary" && original?.type !== "blob" && !stale && !busy;
                  const canOpen = editable || cell?.type === "text";
                  const expanded = expandedCell?.row === id && expandedCell.column === index;
                  const start = () => {
                    if (input || busy) return;
                    if (editable) {
                      setExpandedCell(undefined);
                      setInput({ row: id, column: index, original, value: change?.value ?? original ?? { type: "null" }, key });
                    } else if (cell?.type === "text") {
                      setExpandedCell({ row: id, column: index });
                    }
                  };
                  return <td key={column.name} className={`border border-ide-panel-border px-2 ${change ? "bg-ide-accent/15" : ""}`}>
                    {input?.row === id && input.column === index ? <div className="flex flex-col gap-1 py-1" onKeyDown={event => {
                      if (event.nativeEvent.isComposing) return;
                      if (event.key === "Escape") { event.stopPropagation(); setInput(undefined); }
                      if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); confirmInput(); }
                    }}>
                      <select data-allow-native-focus aria-label="值类型" className={control} value={input.value.type} onChange={event => {
                        const type = event.target.value as EditableDatabaseCell["type"];
                        setInput({ ...input, value: type === "null" ? { type } : { type, value: input.value.type === "null" ? "" : input.value.value } });
                      }}>
                        {cellTypes.map(([type, label]) => <option key={type} value={type}>{label}</option>)}
                      </select>
                      {input.value.type !== "null" && <ExpandedTextarea aria-label={column.name}
                        value={input.value.value} onChange={event => {
                          if (input.value.type !== "null") setInput({ ...input, value: { ...input.value, value: event.target.value } });
                        }} />}
                      <div className="flex justify-end gap-2">
                        <button type="button" onClick={() => setInput(undefined)}>取消</button>
                        <button type="button" className="text-ide-accent" onClick={confirmInput}>确定</button>
                      </div>
                    </div> : expanded && cell ? <div className="flex flex-col gap-1 py-1" onKeyDown={event => {
                      if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                        event.stopPropagation();
                        setExpandedCell(undefined);
                      }
                    }}>
                      <ExpandedTextarea aria-label={column.name} value={displayCell(cell)} readOnly />
                      <button type="button" className="self-end text-ide-accent" onClick={() => setExpandedCell(undefined)}>收起</button>
                    </div> : <div title={cell && displayCell(cell)} data-allow-text-selection tabIndex={canOpen ? -1 : undefined}
                      onDoubleClick={start} onKeyDown={event => {
                        if (canOpen && (event.key === "Enter" || event.key === "F2")) { event.preventDefault(); start(); }
                      }}
                      className={`min-h-6 truncate whitespace-pre leading-6 ${cell?.type === "null" || cell?.type === "binary" ? "text-gray-500" : ""}`}>
                      {cell && displayCell(cell)}
                    </div>}
                  </td>;
                })}
              </tr>;
            })}
          </tbody>
          {canChangeRows && data.page === maxPage && <tfoot>
            <tr className="h-7">
              <td className="border border-ide-panel-border text-center">
                <button type="button" className={rowButton} aria-label="在表格末尾新增一行" title="在表格末尾新增一行"
                  disabled={rowActionsDisabled} onClick={() => insertRow(data.rows.length)}><Plus size={14} /></button>
              </td>
              <td colSpan={data.columns.length + 1} className="border border-ide-panel-border" />
            </tr>
          </tfoot>}
        </table> : null}
        {!sqlView && !visibleRows.length && !error && <div className="p-4 text-gray-400" role={busy ? "status" : undefined}>
          {busy ? "正在读取…" : table === null ? "数据库中没有表" : "表中没有记录"}
        </div>}
      </div>
      {sqlView && queryResult && <footer role="status" className="border-t border-ide-panel-border px-3 py-2 text-gray-400">
        {queryResult.columns.length ? `返回 ${queryResult.rows.length} 条${queryResult.truncated ? "（仅显示前 1000 条）" : ""}` : `执行成功，影响 ${queryResult.affected} 条记录`}
      </footer>}
      {!sqlView && data && <footer className="workspace-toolbar flex shrink-0 flex-wrap items-center gap-2 border-t border-ide-panel-border px-3 py-1.5 tabular-nums">
        <span className="mr-auto text-gray-400">共 {data.total.toLocaleString()} 条</span>
        <button className={toolbarButton} aria-label="上一页" disabled={busy || data.page <= 1} onClick={() => jump(data.page - 1)}><ChevronLeft size={14} /></button>
        <form className="flex items-center gap-1.5" onSubmit={event => { event.preventDefault(); jump(Number(pageInput)); }}>
          <input data-allow-native-focus aria-label="跳转页码" inputMode="numeric" className={`${control} w-16 text-center`}
            disabled={busy} value={pageInput} onChange={event => setPageInput(event.target.value.replace(/\D/g, ""))}
            onBlur={() => setPageInput(String(data.page))} />
          <span>/ {maxPage.toLocaleString()}</span>
        </form>
        <button className={toolbarButton} aria-label="下一页" disabled={busy || data.page >= maxPage} onClick={() => jump(data.page + 1)}><ChevronRight size={14} /></button>
        <span className="text-gray-400">每页 {data.pageSize} 条</span>
      </footer>}
    </section>
  </div>;
}
