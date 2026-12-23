import assert from "node:assert/strict";
import test from "node:test";
import { analyze } from "./verify-native-soak.mjs";

function evidence() {
  const rows = [];
  for (const round of [0, 1, 2]) {
    const start = round * 3700000;
    const append = (event, cycle, offset, value = 0) => rows.push({
      round, cycle, elapsedMs: start + offset, timestampMs: 1800000000000 + start + offset,
      display: { native: true, refreshRateHz: 120 }, workingSetBytes: 50000000, privateBytes: 40000000,
      pending: 1, inFlight: 2, peak: 7, value, event, minimized: event === "minimized",
      viewer: event === "playing", leases: Number(event === "playing"),
      settings: event === "settingsOpened", settingsVisible: event === "settingsOpened",
    });
    for (let index = 0; index <= (round ? 120 : 0); index++) append("sample", index, index * 30000);
    for (let cycle = 1; cycle <= (round ? 6 : 1); cycle++) {
      let time = (cycle - 1) * 600000 + 1000;
      for (let i = 1; i <= 10; i++) append("switch", cycle, time += 100, i);
      for (const event of ["minimized", "restored", "offline", "online", "playing", "released",
        "settingsOpened", "settingsClosed"]) {
        append(event, cycle, time += 3000, event === "playing" ? 2200 : 0);
      }
    }
  }
  return rows.sort((a, b) => a.elapsedMs - b.elapsedMs);
}

function runtime(rows) {
  return [
    { event: "runtime_started", timestampMs: rows[0].timestampMs - 2000 },
    { event: "authorization_state", timestampMs: rows[0].timestampMs - 1000, details: { state: "authorizationStateReady" } },
    ...rows.filter(r => ["offline", "online"].includes(r.event)).map(r => ({
      event: "proxy_connection_state", timestampMs: r.timestampMs,
      details: { state: r.event === "offline" ? "connectionStateWaitingForNetwork" : "connectionStateReady", phase: "idle" },
    })),
  ];
}

test("excludes preflight and reports nearest-rank timings, high water and final backlog", () => {
  const rows = evidence();
  const result = analyze(rows, runtime(rows));
  assert.equal(result.complete, true);
  for (const r of result.rounds.slice(1)) {
    assert.deepEqual([r.samples, r.groups, r.switches, r.p50Ms, r.p95Ms, r.backlogPeak, r.backlogEnd],
      [121, 6, 60, 5, 10, 7, 3]);
  }
});

test("incomplete hours, stale display, missing or out-of-order observations cannot pass", () => {
  for (const mutate of [
    rows => rows.pop(),
    rows => rows.splice(34, 1),
    rows => { rows[31].display.native = false; },
    rows => { rows[40].display.refreshRateHz = 60; },
    rows => { rows.at(-1).elapsedMs--; },
    rows => { rows[100].privateBytes = undefined; },
    rows => { rows[36].event = "online"; },
    rows => { rows.find(r => r.event === "playing").leases = 0; },
    rows => { rows.find(r => r.event === "released").viewer = true; },
    rows => { rows.find(r => r.event === "restored").minimized = true; },
    rows => { rows.at(-1).peak = 2; },
  ]) {
    const rows = evidence();
    mutate(rows);
    assert.equal(analyze(rows, runtime(rows)).complete, false);
  }
});

test("requires an actual new ready state and reports unrelated request errors separately", () => {
  const rows = evidence();
  const log = runtime(rows);
  log.push({ event: "tdlib_request_failed", timestampMs: rows.at(-2).timestampMs,
    details: { requestType: "getChatAdministrators", code: 400 } });
  const report = analyze(rows, log);
  assert.equal(report.complete, true);
  assert.deepEqual(report.rounds[2].requests, { "getChatAdministrators/400": 1 });
  log.splice(-2, 1);
  assert.equal(analyze(rows, log).complete, false);
});

test("keeps minimized switches in the total and reports each native state separately", () => {
  const rows = evidence();
  for (const r of rows) {
    if (r.event === "switch" && r.cycle % 2 === 0) {
      r.minimized = true;
      r.value += 20;
    }
  }
  const result = analyze(rows, runtime(rows));
  assert.equal(result.complete, true);
  const round = result.rounds[1];
  assert.equal(round.switches, 60);
  assert.deepEqual(round.minimized, { switches: 30, p50Ms: 25, p95Ms: 30 });
  assert.deepEqual(round.notMinimized, { switches: 30, p50Ms: 5, p95Ms: 10 });
});
