import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import postcss from "postcss";

export function readStyles(src = resolve(import.meta.dirname, "../src")) {
  return readdirSync(src, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.css$/i.test(entry.name))
    .map(entry => relative(src, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort()
    .map(file => {
      const from = join(src, file);
      return { path: `src/${file}`, root: postcss.parse(readFileSync(from, "utf8"), { from }) };
    });
}
