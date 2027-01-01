import { isValidElement, memo, useEffect, useId, useRef, useState, type ComponentProps, type MouseEvent } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { showError } from "@/utils/dialogs";

function CodeBlock({ children, className }: ComponentProps<"code">) {
  const [expanded, setExpanded] = useState(false);
  const codeId = useId();
  const [feedback, setFeedback] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  const code = String(children ?? "");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      if (!mounted.current) return;
      if (timer.current) clearTimeout(timer.current);
      setFeedback("已复制");
      timer.current = setTimeout(() => { setFeedback(""); timer.current = null; }, 3000);
    } catch {
      if (!mounted.current) return;
      if (timer.current) clearTimeout(timer.current);
      setFeedback("复制失败，请重试");
      timer.current = setTimeout(() => { setFeedback(""); timer.current = null; }, 3000);
    }
  };
  return <div className={`chat-code-block ${expanded ? "is-expanded" : ""}`}><div className="chat-code-header"><span>{className?.replace("language-", "") || "代码"}</span><button type="button" className="chat-code-toggle" aria-expanded={expanded} aria-controls={codeId} onClick={() => setExpanded(value => !value)}>{expanded ? "折叠" : "展开"}</button><button type="button" onClick={() => void copy()}>复制代码</button><span className="chat-code-copy-feedback" role="status">{feedback}</span></div><pre id={codeId} tabIndex={0} data-allow-text-selection><code className={className}>{code}</code></pre></div>;
}

const components: Components = {
  pre: ({ children }) => isValidElement<ComponentProps<"code">>(children)
    ? <CodeBlock className={children.props.className}>{children.props.children}</CodeBlock>
    : <pre>{children}</pre>,
  a: ({ children, href }) => <a href={href} target="_blank" rel="noopener noreferrer" data-allow-text-selection>{children}</a>,
  table: ({ children }) => <div className="chat-table-scroll"><table>{children}</table></div>,
};

export const ChatMarkdown = memo(function ChatMarkdown({ content, pane }: { content: string; pane: "left" | "right" }) {
  const openLink = (event: MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || (event.button !== 0 && event.button !== 1) || !(event.target instanceof Element)) return;
    const href = event.target.closest("a")?.getAttribute("href");
    if (!href || !/^https?:\/\//i.test(href)) return;

    event.preventDefault();
    try {
      const url = new URL(href);
      const state = useWorkspaceStore.getState();
      const id = `browser:${crypto.randomUUID()}`;
      state.openTab({ id, path: id, title: url.hostname, browser: { root: state.rootPath ?? "", url: url.href } }, { pane });
    } catch (error) {
      void showError(`打开链接失败：${String(error)}`);
    }
  };

  return <div className="chat-markdown" onClick={openLink} onAuxClick={openLink}><Markdown remarkPlugins={[remarkGfm]} components={components} skipHtml>{content}</Markdown></div>;
});
