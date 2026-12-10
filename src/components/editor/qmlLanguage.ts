import { LanguageSupport, StreamLanguage, StringStream } from "@codemirror/language";
import { javascript } from "@codemirror/legacy-modes/mode/javascript";

const keywords = new Set([
  "as", "component", "default", "enum", "id", "import", "on", "pragma",
  "property", "readonly", "required", "signal",
]);
const types = new Set([
  "alias", "bool", "color", "date", "double", "font", "int", "list", "matrix4x4",
  "point", "quaternion", "real", "rect", "size", "string", "url", "var",
  "variant", "vector2d", "vector3d", "vector4d", "void",
]);

interface QmlState {
  javascriptState: unknown;
  quote: string | null;
}

function copyJavascriptState(state: unknown): unknown {
  if (javascript.copyState) return javascript.copyState(state);
  if (state === null || typeof state !== "object") return state;
  return Object.fromEntries(Object.entries(state).map(([key, value]) =>
    [key, Array.isArray(value) ? value.slice() : value]));
}

function readString(stream: StringStream, quote: string): boolean {
  let escaped = false;
  let character;
  while ((character = stream.next()) !== undefined) {
    if (!escaped && character === quote) return true;
    escaped = !escaped && character === "\\";
  }
  return false;
}

const qmlLanguage = StreamLanguage.define<QmlState>({
  ...javascript,
  name: "qml",
  startState(indentUnit): QmlState {
    return { javascriptState: javascript.startState!(indentUnit), quote: null };
  },
  copyState(state: QmlState): QmlState {
    return { javascriptState: copyJavascriptState(state.javascriptState), quote: state.quote };
  },
  // QML 声明不符合 JavaScript 语法，仅复用分词和词法状态。
  indent: undefined,
  token(stream, state) {
    if (state.quote) {
      if (readString(stream, state.quote)) state.quote = null;
      return "string";
    }

    const quote = stream.peek();
    const beforeString = quote === '"' || quote === "'"
      ? copyJavascriptState(state.javascriptState) : null;
    const style = javascript.token(stream, state.javascriptState);
    const word = stream.current();
    if (style === "string" && (quote === '"' || quote === "'")) {
      const literal = new StringStream(word, 1, stream.indentUnit);
      literal.next();
      if (!readString(literal, quote)) {
        state.quote = quote;
        // 让 JavaScript 状态只推进一次完整字符串，跨行内容由 QML 读取。
        state.javascriptState = beforeString;
        const closed = new StringStream(
          stream.string.slice(0, stream.start) + quote + quote, 1, stream.indentUnit, stream.indentation(),
        );
        closed.start = closed.pos = stream.start;
        closed.column = () => stream.column();
        javascript.token(closed, state.javascriptState);
      }
    }
    if (style?.includes("comment") || style?.includes("string") ||
        !/^[A-Za-z_$][\w$]*$/.test(word)) return style;

    if (/\.\s*$/.test(stream.string.slice(0, stream.start))) return "propertyName";
    if (keywords.has(word)) return "keyword";
    if (stream.match(/^\s*:/, false)) return "propertyName";
    if (/^[A-Z]/.test(word) || types.has(word) &&
        (word !== "var" || /\bproperty\s+$/.test(stream.string.slice(0, stream.start)))) return "typeName";
    if (style !== "keyword" && stream.match(/^\s*\(/, false)) return "variableName.function";
    return style;
  },
});

export function qml(): LanguageSupport {
  return new LanguageSupport(qmlLanguage);
}
