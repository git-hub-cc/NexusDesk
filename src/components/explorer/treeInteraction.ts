import type { MouseEvent } from "react";
import type { NodeApi } from "react-arborist";

const lastToggledNode = new WeakMap<object, string>();

export function selectVisibleTreeNode<T extends object>(node: NodeApi<T>) {
  const { tree, id } = node;
  // 鼠标已点到可见行，无需让虚拟列表重新定位。
  tree.focus(node, { scroll: false });
  if (node.isSelectable) tree.setSelection({ ids: [id], anchor: id, mostRecent: id });
}

/** 仅选中节点，不触发 Arborist 默认的单击激活行为。 */
export function selectTreeNode<T extends object>(event: MouseEvent, node: NodeApi<T>) {
  event.stopPropagation();
  const { tree } = node;
  // 浏览器可能把相邻行的点击计入同一次连击。
  const alreadyToggled = event.detail > 1 && lastToggledNode.get(tree) === node.id;
  if (!alreadyToggled) lastToggledNode.delete(tree);

  if ((event.metaKey || event.ctrlKey) && !tree.props.disableMultiSelection) {
    if (node.isSelected) node.deselect();
    else node.selectMulti();
  } else if (event.shiftKey && !tree.props.disableMultiSelection) {
    node.selectContiguous();
  } else {
    selectVisibleTreeNode(node);
    if (!alreadyToggled && !node.isLeaf && !("missing" in node.data && node.data.missing)) {
      lastToggledNode.set(tree, node.id);
      node.toggle();
    }
  }
}

export function activateTreeFile<T extends object>(event: MouseEvent, node: NodeApi<T>, open = () => node.activate()) {
  event.stopPropagation();
  if (node.isLeaf && !("missing" in node.data && node.data.missing)) open();
}
