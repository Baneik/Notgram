import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { parseModule } from "./source-ast.mjs";
import { objectsIn, schemaProblems, snapshotFor } from "./verify-tdlib-schema.mjs";

const source = [
  "messageWidget caption:formattedText = MessageContent;",
  "messageBotInvite bot_user_id:int53 = MessageContent;",
  "chatAdministratorRights can_send_welcome_messages:Bool = ChatAdministratorRights;",
  "updateMessageEphemeralContent ephemeral_content:ephemeralMessageContent = Update;",
  "unused = Unused;",
  "---functions---",
  "getForumTopics chat_id:int53 exclude_open:Bool = ForumTopics;",
].join("\n");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const pin = { version: "test", commit: "test", schemaSha256: sha(source) };
const allowed = new Set(["getForumTopics"]);
const updates = new Set(["updateMessageEphemeralContent"]);
const snapshot = snapshotFor(source, pin, new Set([...allowed, ...updates, "chatAdministratorRights"]));
pin.schemaContractSha256 = sha(snapshot);
const parse = (value) => objectsIn("test.ts", parseModule("test.ts", value));
const usage = {
  allowed, updates, native: new Set(), rights: new Set(["can_send_welcome_messages"]),
  direct: new Set(["messageWidget"]), services: new Set(["messageBotInvite", "messageGiftedTon"]),
  rendered: new Set(["messageBotInvite"]),
  objects: parse('send({ "@type": "getForumTopics", chat_id: id, exclude_open: false })'),
};

test("offline snapshot preserves all message variants and allows legacy mappings", () => {
  assert.doesNotMatch(snapshot, /unused/);
  assert.deepEqual(schemaProblems(snapshot, pin, usage), []);
  assert.throws(() => snapshotFor(source + " ", pin, allowed), /hash/);
  assert.match(schemaProblems(snapshot + "\n", pin, usage)[0], /checksum/);
});

test("unknown requests, misspelled arguments and missing fields are diagnosed", () => {
  const problems = schemaProblems(snapshot, pin, {
    ...usage, allowed: new Set(["unknownMethod"]),
    objects: parse('send({ "@type": "getForumTopics", chat_id: id, exclude_opne: false })'),
  }).join("\n");
  assert.match(problems, /unknownMethod/);
  assert.match(problems, /unexpected getForumTopics.exclude_opne/);
  assert.match(problems, /missing getForumTopics.exclude_open/);
});

test("missing message handlers, service rendering, rights and updates fail separately", () => {
  const problems = schemaProblems(snapshot, pin, {
    ...usage, direct: new Set(), rendered: new Set(), rights: new Set(), updates: new Set(),
  }).join("\n");
  for (const expected of ["messageWidget", "messageBotInvite", "can_send_welcome_messages", "ephemeral"]) {
    assert.ok(problems.includes(expected));
  }
});
