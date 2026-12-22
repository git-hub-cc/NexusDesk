import fs from "node:fs";

const css = fs.readFileSync("src/base.css", "utf8");
const themes = [...css.matchAll(/:root(?:\[data-theme="([^"]+)"\])?\s*\{([\s\S]*?)\}/g)];
const hex = value => { const match = value.match(/#([\da-f]{6})/i); return match ? match[1] : null; };
const luminance = color => { const rgb = [0, 2, 4].map(i => parseInt(color.slice(i, i + 2), 16) / 255).map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2]; };
for (const [, name = "dark", body] of themes) {
  const values = Object.fromEntries([...body.matchAll(/--ide-(bg|text-primary):\s*(#[\da-f]{6})/gi)].map(([, key, value]) => [key, hex(value)]));
  if (!values.bg || !values["text-primary"]) throw new Error(`${name}: 缺少背景或正文颜色`);
  const a = luminance(values.bg), b = luminance(values["text-primary"]);
  const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  console.log(`${name}: ${ratio.toFixed(2)}:1`);
  if (ratio < 4.5) throw new Error(`${name}: 正文与背景对比度低于 4.5:1`);
}
console.log("主题配色检查通过");
