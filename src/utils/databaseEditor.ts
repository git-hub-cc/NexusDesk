import { invoke } from "@tauri-apps/api/core";
import { chooseSaveAction } from "./dialogs";

export type EditableDatabaseCell = { type: "null" } | { type: "text" | "integer" | "real"; value: string };
export type DatabaseCell = EditableDatabaseCell | { type: "blob"; value: string } | { type: "binary"; value: number };
export interface DatabaseRow {
  key: DatabaseCell[] | null;
  cells: DatabaseCell[];
}
export interface DatabasePage {
  columns: { name: string; declaration: string; editable: boolean }[];
  rows: DatabaseRow[];
  total: number;
  page: number;
  pageSize: number;
  version: string;
}
export interface DatabaseEdit {
  key: DatabaseCell[];
  cells: { column: string; value: EditableDatabaseCell; original: EditableDatabaseCell }[];
}

export interface DatabaseInsert {
  position: number;
  cells: { column: string; value: EditableDatabaseCell }[];
}

type DatabaseOpen = { status: "locked" } | { status: "ready"; session: string; tables: string[] };

export interface DatabaseQuery {
  columns: string[];
  rows: DatabaseCell[][];
  affected: number;
  truncated: boolean;
}

export const databaseApi = {
  query: (session: string, sql: string) => invoke<DatabaseQuery>("database_query", { session, sql }),
  open: (path: string, password?: string, readOnly = false) => invoke<DatabaseOpen>("database_open", { path, password, readOnly }),
  tables: (session: string) => invoke<string[]>("database_tables", { session }),
  page: (session: string, table: string, page: number) => invoke<DatabasePage>("database_page", { session, table, page }),
  save: (session: string, table: string, version: string, rows: DatabaseEdit[],
    inserts: DatabaseInsert[], deletes: DatabaseCell[][]) =>
    invoke<void>("database_save", { session, table, version, rows, inserts, deletes: deletes.map(key => ({ key })) }),
  close: (session: string) => invoke<void>("database_close", { session }),
};

export interface DatabaseEditorActions {
  dirty: () => boolean;
  busy: () => boolean;
  save: () => Promise<boolean>;
  discard: () => void;
}

export const databaseEditors = {
  left: new Map<string, DatabaseEditorActions>(),
  right: new Map<string, DatabaseEditorActions>(),
};

export async function confirmDatabaseChanges(editor: DatabaseEditorActions, description: string) {
  if (editor.busy()) return false;
  if (!editor.dirty()) return true;
  const action = await chooseSaveAction(description);
  if (action === "save") return editor.save();
  if (action === "cancel") return false;
  editor.discard();
  return true;
}
