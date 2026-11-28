// 等待 React 已提交的布局稳定后，再显示原生窗口。
export function scheduleWindowReveal(reveal: () => void): () => void {
  let finished = false;
  let frame = 0;
  const finish = () => {
    if (finished) return;
    finished = true;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    reveal();
  };
  // 隐藏的 WebView 可能限制或完全暂停 requestAnimationFrame。
  const timer = setTimeout(finish, 200);
  frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(finish);
  });
  return () => {
    finished = true;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
  };
}
