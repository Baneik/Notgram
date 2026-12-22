import { parse } from "@babel/parser";

export function parseModule(file, source) {
  return parse(source, {
    sourceFilename: file,
    sourceType: "module",
    plugins: ["typescript", ...(file.endsWith("x") ? ["jsx"] : [])],
  }).program;
}

export function childNodes(node) {
  const children = [];
  for (const [key, value] of Object.entries(node)) {
    if (["loc", "start", "end", "extra", "leadingComments", "innerComments", "trailingComments"].includes(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) if (item && typeof item.type === "string") children.push(item);
    } else if (value && typeof value.type === "string") {
      children.push(value);
    }
  }
  return children;
}
