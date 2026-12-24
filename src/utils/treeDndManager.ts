import { createDragDropManager } from "dnd-core";
import { HTML5Backend } from "react-dnd-html5-backend";

// 各棵树随面板挂载和卸载，同一 WebView 始终复用这个拖放管理器。
export const treeDndManager = createDragDropManager(HTML5Backend, window);
