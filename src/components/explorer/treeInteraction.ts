import type { MouseEvent } from "react";
import type { NodeApi } from "react-arborist";

/** 仅选中节点，不触发 Arborist 默认的单击激活行为。 */
export function selectTreeNode<T extends object>(event: MouseEvent, node: NodeApi<T>) {
  event.stopPropagation();
  if ((event.metaKey || event.ctrlKey) && !node.tree.props.disableMultiSelection) {
    if (node.isSelected) node.deselect();
    else node.selectMulti();
  } else if (event.shiftKey && !node.tree.props.disableMultiSelection) {
    node.selectContiguous();
  } else {
    node.select();
    if (!node.isLeaf && !("missing" in node.data && node.data.missing)) node.toggle();
  }
}

export function activateTreeFile<T extends object>(event: MouseEvent, node: NodeApi<T>, open = () => node.activate()) {
  event.stopPropagation();
  if (node.isLeaf && !("missing" in node.data && node.data.missing)) open();
}
