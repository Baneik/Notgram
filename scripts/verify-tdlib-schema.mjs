import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { childNodes, parseModule } from "./source-ast.mjs";

const read = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const digest = (text) => createHash("sha256").update(text).digest("hex");
const snapshotPath = "scripts/tdlib/schema.txt";
const versionPath = "scripts/tdlib/version.json";
const header = (pin) => "// TDLib " + pin.version + " " + pin.commit + " td_api.tl SHA256 " + pin.schemaSha256;

// Only retain the declarations used by Notgram, plus the whole MessageContent union.
export function snapshotFor(source, pin, used) {
  const text = source.replaceAll("\r\n", "\n");
  if (digest(text) !== pin.schemaSha256) throw new Error("TDLib td_api.tl hash mismatch");
  const sections = text.split("---functions---");
  if (sections.length !== 2) throw new Error("Missing TDLib function boundary");
  const lines = [header(pin)];
  for (const [index, section] of sections.entries()) {
    if (index) lines.push("---functions---");
    for (const line of section.split("\n")) {
      if (!/^[a-z]\w*(?: .*)? = \w+;$/.test(line)) continue;
      if (used.has(line.split(" ")[0]) || line.endsWith(" = MessageContent;")) lines.push(line);
    }
  }
  return lines.join("\n") + "\n";
}

function visit(node, collect) {
  collect(node);
  for (const child of childNodes(node)) visit(child, collect);
}

function cases(program, name) {
  const values = new Set();
  visit(program, (node) => {
    if (node.type !== "VariableDeclarator" || node.id.name !== name) return;
    visit(node.init, (child) => {
      if (child.type === "SwitchCase" && child.test?.type === "StringLiteral") values.add(child.test.value);
    });
  });
  return values;
}

export function objectsIn(file, program) {
  const objects = [];
  visit(program, (node) => {
    if (node.type !== "ObjectExpression") return;
    const props = node.properties.filter((p) => p.type === "ObjectProperty" && !p.computed);
    const key = (p) => p.key.name ?? p.key.value;
    const type = props.find((p) => key(p) === "@type")?.value;
    if (!type) return;
    for (const branch of type.type === "ConditionalExpression" ? [type.consequent, type.alternate] : [type]) {
      if (branch.type !== "StringLiteral" || branch.value === "canTransferOwnershipResultUnknown") continue;
      objects.push({
        name: branch.value,
        at: file + ":" + node.loc.start.line,
        fields: props.map(key).filter((k) => k !== "@type" && k !== "@extra"),
        // Reaction requests add fields after selecting the method. History requests spread their cursor.
        partial: type.type === "ConditionalExpression" || node.properties.some((p) => p.type === "SpreadElement"),
      });
    }
  });
  return objects;
}

function projectUsage() {
  const objects = [];
  const programs = new Map();
  for (const file of readdirSync("src/telegram", { recursive: true })) {
    if (!file.endsWith(".ts") || file.includes(".test.") || file.startsWith("mock")) continue;
    const path = "src/telegram/" + file;
    const program = parseModule(path, read(path));
    programs.set(file, program);
    objects.push(...objectsIn(path, program));
  }
  const rights = new Set();
  visit(programs.get("chatManagement.ts"), (node) => {
    if (node.type !== "VariableDeclarator" || node.id.name !== "CHAT_ADMIN_FIELDS") return;
    visit(node.init, (item) => {
      if (item.type === "ArrayExpression" && item.elements[1]?.type === "StringLiteral") {
        rights.add(item.elements[1].value);
      }
    });
  });
  const security = read("src-tauri/src/telegram/security.rs");
  const list = security.match(/const WEBVIEW_TDLIB_REQUESTS:[^=]+=\s*&\[([^\]]+)\];/)?.[1];
  if (!list) throw new Error("Cannot read Rust TDLib allowlist");
  const allowed = new Set([...list.matchAll(/"(\w+)"/g)].map((m) => m[1]));
  const native = new Set();
  for (const file of readdirSync("src-tauri/src", { recursive: true })) {
    if (!file.endsWith(".rs") || file.endsWith("tests.rs")) continue;
    const source = read("src-tauri/src/" + file).split(/#\[cfg\(test\)\]\nmod tests/)[0];
    for (const match of source.matchAll(/"@type"\s*:\s*"(\w+)"/g)) native.add(match[1]);
  }
  return {
    objects, rights, allowed, native,
    direct: cases(programs.get("tdlibMapper.ts"), "mapTdMessageContent"),
    services: cases(programs.get("tdlibServiceMessages.ts"), "mapTdServiceEvent"),
    rendered: cases(programs.get("serviceMessages.ts"), "presentServiceEvent"),
    updates: cases(programs.get("tdUpdateRouter.ts"), "routeTdUpdate"),
  };
}

export function schemaProblems(snapshot, pin, usage) {
  const problems = [];
  if (!snapshot.startsWith(header(pin) + "\n") || digest(snapshot) !== pin.schemaContractSha256) {
    problems.push("Snapshot does not match the pinned TDLib version or checksum");
  }
  const types = new Map();
  const methods = new Set();
  let functions = false;
  for (const line of snapshot.split("\n")) {
    if (line === "---functions---") functions = true;
    if (!line.endsWith(";")) continue;
    const [signature, result] = line.slice(0, -1).split(" = ");
    const [name, ...params] = signature.split(" ");
    types.set(name, params.map((p) => p.split(":")[0]));
    if (functions) methods.add(name);
    if (result !== "MessageContent") continue;
    if (!usage.direct.has(name) && !usage.services.has(name)) problems.push("Unmapped MessageContent " + name);
    if (usage.services.has(name) && !usage.rendered.has(name) && name !== "messageUnsupported") {
      problems.push("Missing service presentation " + name);
    }
  }
  for (const name of usage.allowed) if (!methods.has(name)) problems.push("Unknown Rust request " + name);
  for (const name of usage.native) if (!types.has(name)) problems.push("Unknown native @type " + name);
  for (const { name, fields, partial, at } of usage.objects) {
    const expected = types.get(name);
    if (!expected) {
      problems.push(at + " unknown TDLib @type " + name);
      continue;
    }
    for (const key of fields) {
      if (name === "message" && key === "is_pending") continue; // Local pending update.
      if (!expected.includes(key)) problems.push(at + " unexpected " + name + "." + key);
    }
    if ((methods.has(name) && !partial) || name === "inputTextQuote") {
      for (const key of expected) if (!fields.includes(key)) problems.push(at + " missing " + name + "." + key);
    }
  }
  const rights = types.get("chatAdministratorRights") ?? [];
  for (const key of new Set([...rights, ...usage.rights])) {
    if (usage.rights.has(key) !== rights.includes(key)) problems.push("Administrator rights mismatch " + key);
  }
  if (!usage.updates.has("updateMessageEphemeralContent") ||
      !types.get("updateMessageEphemeralContent")?.includes("ephemeral_content")) {
    problems.push("Missing ephemeral content update");
  }
  return problems;
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pin = JSON.parse(read(versionPath));
  const usage = projectUsage();
  const source = "vendor/tdlib-build/" + pin.commit.slice(0, 8) + "/src/td/generate/scheme/td_api.tl";
  const write = process.argv.includes("--write");
  if (write || existsSync(source)) {
    const used = new Set([...usage.allowed, ...usage.native, ...usage.objects.map((obj) => obj.name),
      "chatAdministratorRights", "updateMessageEphemeralContent"]);
    const generated = snapshotFor(read(source), pin, used);
    if (write) {
      writeFileSync(snapshotPath, generated);
      pin.schemaContractSha256 = digest(generated);
      writeFileSync(versionPath, JSON.stringify(pin, null, 2) + "\n");
    } else if (generated !== read(snapshotPath)) {
      throw new Error("Stale TDLib snapshot. Review changes and run node scripts/verify-tdlib-schema.mjs --write");
    }
  }
  const snapshot = read(snapshotPath);
  const problems = schemaProblems(snapshot, pin, usage);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else {
    const count = snapshot.match(/ = MessageContent;$/gm).length;
    console.log("TDLib", pin.version, "-", usage.allowed.size, "Rust requests,", usage.objects.length,
      "TypeScript objects,", count, "message types verified");
  }
}
