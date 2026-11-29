import { useEffect, useRef, useState } from "react";
import { Copy } from "lucide-react";
import { chatApi, type ChatImage } from "@/utils/api";

export function ReplyCopyButton({ content, image }: { content: string; image?: ChatImage }) {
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
  const copy = async () => {
    let message: string;
    try {
      if (image) await chatApi.copyImage(image);
      else await navigator.clipboard.writeText(content);
      message = image ? "图片已复制" : "回复已复制";
    } catch { message = "复制失败，请重试"; }
    if (!mounted.current) return;
    if (timer.current) clearTimeout(timer.current);
    setFeedback(message);
    timer.current = setTimeout(() => { setFeedback(""); timer.current = null; }, 3000);
  };
  return <><button type="button" className="chat-icon-button" title="复制回复" aria-label="复制回复" onClick={() => void copy()}><Copy size={14} /></button>{feedback && <span className="chat-reply-copy-feedback" role="status">{feedback}</span>}</>;
}
