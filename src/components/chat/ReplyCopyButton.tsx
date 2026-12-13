import { useEffect, useRef, useState } from "react";
import { Copy } from "lucide-react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { chatApi, type ChatImage } from "@/utils/api";

export function ReplyCopyButton({ content, images = [] }: { content: string; images?: ChatImage[] }) {
  const [open, setOpen] = useState(false);
  const [copying, setCopying] = useState(false);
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
  const copy = async (index = 0) => {
    if (copying) return;
    setCopying(true);
    setFeedback("");
    const image = images[index];
    let message: string;
    try {
      if (image) await chatApi.copyImage(image);
      else await navigator.clipboard.writeText(content);
      message = images.length > 1 ? `图片 ${index + 1} 已复制` : image ? "图片已复制" : "回复已复制";
      setOpen(false);
    } catch { message = "复制失败，请重试"; }
    if (!mounted.current) return;
    setCopying(false);
    if (timer.current) clearTimeout(timer.current);
    setFeedback(message);
    timer.current = setTimeout(() => { setFeedback(""); timer.current = null; }, 3000);
  };
  return <>
    {images.length > 1 ? (
      <DropdownMenu.Root open={open} onOpenChange={next => {
        if (next) setFeedback("");
        setOpen(next);
      }}>
        <DropdownMenu.Trigger className="chat-icon-button" title="选择要复制的图片" aria-label="选择要复制的图片" disabled={copying}>
          <Copy size={14} />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className="ide-menu chat-copy-menu" side="top" align="end" sideOffset={4} collisionPadding={8}>
            <DropdownMenu.Label>选择要复制的图片</DropdownMenu.Label>
            <div className="chat-copy-grid">
              {images.map((image, index) => (
                <DropdownMenu.Item key={index} className="ide-menu-item" disabled={copying} onSelect={event => {
                  event.preventDefault();
                  void copy(index);
                }}>
                  <img src={image.url} alt="" />
                  图片 {index + 1}
                </DropdownMenu.Item>
              ))}
            </div>
            {(copying || feedback) && <div role="status">{copying ? "正在复制…" : feedback}</div>}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    ) : (
      <button type="button" className="chat-icon-button" title="复制回复" aria-label="复制回复" disabled={copying} onClick={() => void copy()}>
        <Copy size={14} />
      </button>
    )}
    {!open && feedback && <span className="chat-reply-copy-feedback" role="status">{feedback}</span>}
  </>;
}
