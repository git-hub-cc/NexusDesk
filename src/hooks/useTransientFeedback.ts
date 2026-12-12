import { useEffect, useState } from "react";

export function useTransientFeedback(scope: unknown) {
  const [feedback, setFeedback] = useState<{ scope: unknown } | null>(null);

  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(null), 2000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  return {
    visible: feedback !== null && feedback.scope === scope,
    show: () => setFeedback({ scope }),
    clear: () => setFeedback(null),
  };
}
