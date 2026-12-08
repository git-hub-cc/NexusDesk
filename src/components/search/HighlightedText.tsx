import { useMemo } from "react";
import type { SearchOptions } from "@/utils/api";

export function HighlightedText({ text, query, options, matchRange }: {
    text: string;
    query: string;
    options?: SearchOptions;
    matchRange?: [number, number] | null;
}) {
    const matches = useMemo(() => {
        if (matchRange) return matchRange[0] < matchRange[1] ? [matchRange] : [];
        if (!query.trim()) return [];
        try {
            let source = options?.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            if (options?.wholeWord) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
            const pattern = new RegExp(source, options?.caseSensitive ? "gu" : "giu");
            return [...text.matchAll(pattern)]
                .filter(match => match[0].length > 0)
                .map(match => [match.index, match.index + match[0].length]);
        } catch { return []; }
    }, [text, query, options, matchRange]);
    const parts = [];
    let offset = 0;
    for (const [start, end] of matches) {
        parts.push(text.slice(offset, start));
        parts.push(<mark key={start} className="font-semibold">{text.slice(start, end)}</mark>);
        offset = end;
    }
    parts.push(text.slice(offset));
    return <>{parts}</>;
}
