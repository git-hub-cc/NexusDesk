import { HighlightStyle, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { markdown } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { tags } from "@lezer/highlight";
import type { Extension } from "@codemirror/state";
import { autocompletion, type CompletionContext } from "@codemirror/autocomplete";
import { MatchDecorator, Decoration, ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";

const editorLanguages = [
  LanguageDescription.of({
    name: "Astro",
    extensions: ["astro"],
    filename: /\.astro$/i,
    load: () => import("@fazelstudio/codemirror-lang-astro").then(module => module.astro()),
  }),
  LanguageDescription.of({
    name: "QML",
    extensions: ["qml"],
    filename: /\.qml$/i,
    load: () => import("./qmlLanguage").then(module => module.qml()),
  }),
  ...languages,
];

export const editorHighlighting = syntaxHighlighting(HighlightStyle.define([
  { tag: tags.keyword, color: "var(--ide-syntax-keyword)" },
  { tag: [tags.string, tags.regexp], color: "var(--ide-syntax-string)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--ide-link)" },
  { tag: tags.comment, color: "var(--ide-text-secondary)", fontStyle: "italic" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--ide-warning)" },
  { tag: [tags.typeName, tags.className], color: "var(--ide-syntax-type)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--ide-syntax-property)" },
  { tag: tags.tagName, color: "var(--ide-warning)" },
  { tag: tags.heading, color: "var(--ide-link)", fontWeight: "bold" },
  { tag: tags.strong, fontWeight: "bold", color: "var(--ide-text-primary)" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: [tags.link, tags.url], color: "var(--ide-link)" },
  { tag: tags.monospace, color: "var(--ide-syntax-string)" },
  { tag: tags.meta, color: "var(--ide-syntax-meta)" },
]));

const httpMethodDeco = Decoration.mark({ class: "cm-http-method", attributes: { style: "color: var(--ide-link); font-weight: bold;" } });
const httpUrlDeco = Decoration.mark({ class: "cm-http-url", attributes: { style: "color: var(--ide-success); text-decoration: underline;" } });
const httpDescriptionDeco = Decoration.mark({ class: "cm-http-description", attributes: { style: "color: var(--ide-warning); font-weight: bold;" } });
const httpHeaderNameDeco = Decoration.mark({ class: "cm-http-header-name", attributes: { style: "color: var(--ide-syntax-property);" } });

const httpDecorator = new MatchDecorator({
  regexp: /^(?:(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|TRACE)\s+(\S+)|(###.*)|([\w-]+)(?=:))/gim,
  decorate: (add, from, _to, match, _view) => {
    if (match[1]) {
      const methodStart = from + match.index;
      const urlStart = match[0].indexOf(match[2], match[1].length);
      add(methodStart, methodStart + match[1].length, httpMethodDeco);
      add(methodStart + urlStart, methodStart + urlStart + match[2].length, httpUrlDeco);
      return;
    }
    if (match[3]) add(from + match.index, from + match.index + match[3].length, httpDescriptionDeco);
    else if (match[4]) add(from + match.index, from + match.index + match[4].length, httpHeaderNameDeco);
  }
});

export const httpHighlightPlugin = ViewPlugin.fromClass(class {
  decorations;
  constructor(view: EditorView) { this.decorations = httpDecorator.createDeco(view); }
  update(update: ViewUpdate) { this.decorations = httpDecorator.updateDeco(update, this.decorations); }
}, { decorations: v => v.decorations });

const httpHeaders = ["Accept", "Authorization", "Cache-Control", "Content-Type", "Cookie", "Host", "Origin", "Referer", "User-Agent"].map(h => ({ label: h, type: "property" }));
const httpMimes = ["application/json", "application/xml", "application/x-www-form-urlencoded", "text/plain", "text/html"].map(m => ({ label: m, type: "keyword" }));

function httpCompletion(context: CompletionContext) {
  const word = context.matchBefore(/[\w-]+/);
  if (!word) return null;
  if (word.from === 0 || context.state.sliceDoc(word.from - 1, word.from) === "\n") {
    const methods = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"].map(m => ({ label: m, type: "keyword" }));
    return { from: word.from, options: [...methods, ...httpHeaders] };
  }
  const line = context.state.doc.lineAt(context.pos).text;
  if (line.toLowerCase().startsWith("content-type:") || line.toLowerCase().startsWith("accept:")) {
    return { from: word.from, options: httpMimes };
  }
  return null;
}

// 按需加载解析器，包括 Markdown 中的围栏代码块。
export async function languageForPath(path: string): Promise<Extension> {
  if (/\.(md|markdown|mdown|mkd)$/i.test(path)) {
    return markdown({ codeLanguages: editorLanguages });
  }
  if (/\.(http|rest)$/i.test(path)) {
    return autocompletion({ override: [httpCompletion] });
  }
  const language = LanguageDescription.matchFilename(editorLanguages, path);
  return language ? language.load() : [];
}
