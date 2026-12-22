import path from "node:path";
import { scanImports } from "./source-imports.mjs";

function targetPath(file, specifier) {
  const target = specifier.replaceAll("\\", "/").split(/[?#]/, 1)[0];
  const resolved = target.startsWith(".")
    ? path.posix.join("src", path.posix.dirname(file), target)
    : path.posix.normalize(target);
  return resolved.replace(/^\//, "");
}

export function boundaryProblems(files) {
  const problems = [];
  for (const { file, imports } of files) {
    const layer = file.split("/")[0].toLowerCase();
    if (layer !== "store" && layer !== "telegram") continue;
    for (const { line, kind, specifier } of imports) {
      if (kind === "type") continue;
      const location = `src/${file}:${line}`;
      if (specifier === null) {
        problems.push(`${location} cannot check a computed module path in ${layer}`);
        continue;
      }
      const target = targetPath(file, specifier);
      const forbidden = layer === "store"
        ? /^src\/(?:(?:app|components|contextMenu|hooks|styles|windows)(?:\/|$)|main(?:\.|$))/i.test(target)
        : /^src\/store(?:\/|$)/i.test(target);
      if (!forbidden) continue;
      problems.push(`${location} forbidden ${kind} dependency on ${target} (${specifier})`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const problems = boundaryProblems(scanImports());
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("Import boundaries passed without exceptions.");
  }
}
