import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export function useChatAutoScroll(containerRef: RefObject<HTMLDivElement | null>, messages: unknown, busy: boolean) {
  const conversationScroll = useRef({ top: 0, atBottom: true });
  const [following, setFollowing] = useState(true);
  const update = useCallback((atBottom: boolean) => {
    conversationScroll.current.atBottom = atBottom;
    setFollowing(atBottom);
  }, []);
  const jumpToBottom = useCallback(() => {
    update(true);
    const container = containerRef.current;
    if (container) container.scrollTop = container.scrollHeight;
  }, [containerRef, update]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container && conversationScroll.current.atBottom) container.scrollTop = container.scrollHeight;
  }, [containerRef, messages, busy]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let previousTop = container.scrollTop;
    let frame = 0;
    const onScroll = (event: Event) => {
      // 只根据对话容器实际发生的滚动更新状态，代码块内部滚动不影响跟随。
      if (event.target !== container) return;
      const top = container.scrollTop;
      if (top < previousTop) update(false);
      else if (container.scrollHeight - container.clientHeight - top <= 32) update(true);
      previousTop = top;
      conversationScroll.current.top = top;
    };
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (conversationScroll.current.atBottom) container.scrollTop = container.scrollHeight;
      });
    });
    observer.observe(container);
    // 消息高度也会因图片和 Markdown 排版变化。
    const observeContent = () => {
      observer.disconnect();
      observer.observe(container);
      for (const child of container.children) observer.observe(child);
    };
    const mutations = new MutationObserver(observeContent);
    mutations.observe(container, { childList: true });
    observeContent();
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect(); mutations.disconnect();
      container.removeEventListener("scroll", onScroll);
    };
  }, [containerRef, update]);
  return { conversationScroll, following, jumpToBottom };
}
