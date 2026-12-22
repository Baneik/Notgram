import path from "node:path";
import { scanImports } from "./source-imports.mjs";

// Each exception covers one static declaration. Remove it with the corresponding B3 migration.
const exceptions = new Map([
  ["store/telegramStore.ts -> ../components/conversationMessages",
    "B3: share sender name resolution for forwarded retained messages with the conversation UI."],
  ["telegram/localReadState.ts -> ../store/accountMetadata",
    "B3: inject account metadata reads and writes for local read cursors."],
  ["telegram/localReadTransport.ts -> ../store/accountMetadata",
    "B3: inject metadata flushing for local read persistence and account changes."],
  ["telegram/localReadTransport.ts -> ../store/preferencesStore",
    "B3: inject the read receipt preference and its change subscription."],
  ["telegram/readReceiptPolicy.ts -> ../store/preferencesStore",
    "B3: inject a live preference check immediately before sending a read receipt."],
  ["telegram/tauriMessageMediaService.ts -> ../store/nativeBlobs",
    "B3: move account-scoped upload staging and size limits to attachment infrastructure."],
  ["telegram/tdRequestBroker.ts -> ../store/nativeBlobs",
    "B3: share the native attachment availability and active account lookup outside the store."],
]);

function targetPath(file, specifier) {
  const target = specifier.replaceAll("\\", "/").split(/[?#]/, 1)[0];
  const resolved = target.startsWith(".")
    ? path.posix.join("src", path.posix.dirname(file), target)
    : path.posix.normalize(target);
  return resolved.replace(/^\//, "");
}

export function boundaryProblems(files, allowed = exceptions) {
  const unused = new Map(allowed);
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
      const key = `${file} -> ${specifier}`;
      if (kind === "runtime" && unused.delete(key)) continue;
      problems.push(`${location} forbidden ${kind} dependency on ${target} (${specifier})`);
    }
  }
  for (const [key, reason] of unused) problems.push(`Remove obsolete exception: ${key} (${reason})`);
  return problems;
}

if (import.meta.main) {
  const problems = boundaryProblems(scanImports());
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else {
    console.log(`Import boundaries passed (${exceptions.size} tracked exceptions).`);
  }
}
