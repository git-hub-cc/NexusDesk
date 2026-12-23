import fs from "node:fs";

const css = fs.readFileSync("src/base.css", "utf8");
const themes = [...css.matchAll(/:root(?:\[data-theme="([^"]+)"\])?\s*\{([\s\S]*?)\}/g)];
const parseVariables = body => Object.fromEntries(
  [...body.matchAll(/--ide-([\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key, value.trim()]),
);
const base = parseVariables(themes.find(([, name]) => !name)[2]);
const ansiColors = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"]
  .flatMap(name => [`terminal-${name}`, `terminal-bright-${name}`]);

function luminance(hex) {
  const rgb = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

for (const [, name = "dark", body] of themes) {
  const values = { ...base, ...parseVariables(body) };
  const color = (key, seen = new Set()) => {
    if (seen.has(key)) throw new Error(`${name}: --ide-${key} 存在循环引用`);
    const value = values[key] ?? "";
    const reference = value.match(/^var\(--ide-([\w-]+)\)$/);
    if (reference) {
      seen.add(key);
      return color(reference[1], seen);
    }
    if (!/^#[\da-f]{6}$/i.test(value)) throw new Error(`${name}: --ide-${key} 缺少六位十六进制颜色`);
    return value;
  };
  const pairs = [
    ["text-primary", "bg"],
    ["text-on-accent", "tab-active-bg"],
    ...ansiColors.map(key => [key, "bg"]),
  ];
  let minimum = Infinity;
  for (const [foreground, background] of pairs) {
    const a = luminance(color(foreground));
    const b = luminance(color(background));
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 4.5) {
      throw new Error(`${name}: --ide-${foreground} 与 --ide-${background} 的对比度为 ${ratio.toFixed(2)}:1，低于 4.5:1`);
    }
    minimum = Math.min(minimum, ratio);
  }
  console.log(`${name}: ${pairs.length} 组配色，最低对比度 ${minimum.toFixed(2)}:1`);
}
console.log("主题配色检查通过");
