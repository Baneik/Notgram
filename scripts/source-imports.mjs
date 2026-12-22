import fs from "node:fs";
import path from "node:path";
import { childNodes, parseModule } from "./source-ast.mjs";

function isTypeOnly(node) {
  return node.importKind === "type" || node.exportKind === "type";
}

export function importsIn(file, source) {
  const imports = [];
  function record(node, kind, target) {
    const specifier = target.type === "StringLiteral" ? target.value
      : target.type === "TemplateLiteral" && !target.expressions.length ? target.quasis[0].value.cooked
      : null;
    imports.push({ line: node.loc.start.line, kind, specifier });
  }

  function visit(node) {
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportNamedDeclaration":
      case "ExportAllDeclaration":
        if (node.source) {
          // Side effects and mixed declarations each contribute one runtime dependency.
          const types = isTypeOnly(node) || (node.specifiers?.length && node.specifiers.every(isTypeOnly));
          record(node, types ? "type" : "runtime", node.source);
        }
        break;
      case "TSImportEqualsDeclaration":
        if (node.moduleReference.type === "TSExternalModuleReference") {
          record(node, isTypeOnly(node) ? "type" : "runtime", node.moduleReference.expression);
        }
        break;
      case "TSImportType":
        record(node, "type", node.source);
        break;
      case "ImportExpression":
        record(node, "dynamic", node.source);
        break;
      case "CallExpression":
        if (node.callee.type === "Identifier" && node.callee.name === "require" && node.arguments.length) {
          record(node, "dynamic", node.arguments[0]);
        }
        break;
    }
    for (const child of childNodes(node)) visit(child);
  }

  visit(parseModule(file, source));
  return imports;
}

export function scanImports(root = "src") {
  const files = fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name) && !/\.(test|spec|d)\.[cm]?[jt]sx?$/.test(entry.name))
    .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
  return files.map(file => ({
    file,
    imports: importsIn(file, fs.readFileSync(path.join(root, file), "utf8")),
  }));
}

export function summarize(files) {
  const modules = new Map();
  const total = { files: files.length, runtime: 0, type: 0, dynamic: 0 };
  for (const { file, imports } of files) {
    const name = file.includes("/") ? file.split("/")[0] : "(root)";
    if (!modules.has(name)) modules.set(name, { files: 0, runtime: 0, type: 0, dynamic: 0 });
    const counts = modules.get(name);
    counts.files++;
    for (const { kind } of imports) {
      counts[kind]++;
      total[kind]++;
    }
  }
  return { modules: Object.fromEntries(modules), total };
}

if (import.meta.main) {
  const files = scanImports();
  console.log(JSON.stringify(process.argv.includes("--details") ? files : summarize(files), null, 2));
}
