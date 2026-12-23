import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const sequence = [...Array(10).fill("switch"), "minimized", "restored", "offline", "online",
  "playing", "released", "settingsOpened", "settingsClosed"];
const count = n => Number.isSafeInteger(n) && n >= 0;
const range = values => ({
  start: values.at(0), peak: values.length ? Math.max(...values) : null, end: values.at(-1),
});
const percentile = (sorted, p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;

function switchTimes(events) {
  const values = events.map(e => e.value).sort((a, b) => a - b);
  return { switches: values.length, p50Ms: percentile(values, 0.5), p95Ms: percentile(values, 0.95) };
}

function summarize(rows, round, hz, runtime) {
  const issues = new Set();
  const check = (ok, reason) => { if (!ok) issues.add(reason); };
  const samples = rows.filter(row => row.event === "sample");
  const events = rows.filter(row => row.event !== "sample");
  const start = samples[0]?.elapsedMs;
  const end = samples.at(-1)?.elapsedMs;
  const cycles = round === 0 ? 1 : 6;
  const requests = {};
  for (const { timestampMs, event, details } of runtime) {
    if (!rows.length || event !== "tdlib_request_failed" || timestampMs < rows[0].timestampMs ||
        timestampMs > rows.at(-1).timestampMs) continue;
    const name = typeof details.requestType === "string" && /^[a-zA-Z]{1,64}$/.test(details.requestType)
      ? details.requestType : "unknown";
    const key = name + "/" + (Number.isInteger(details.code) ? details.code : "unknown");
    requests[key] = (requests[key] ?? 0) + 1;
  }
  check(samples.length === (round === 0 ? 1 : 121) && rows[0] === samples[0], "sample count");
  check(events.length === cycles * sequence.length, "scenario count");
  if (round) {
    check(end - start >= 3600000 && rows.at(-1) === samples.at(-1), "incomplete hour");
    check(samples.at(-1)?.leases === 0, "unreleased lease at end");
  }
  samples.forEach((sample, index) => {
    check(sample.cycle === index && Math.abs(sample.elapsedMs - start - index * 30000) <= 5000,
      "sample timing");
  });
  rows.forEach((r, index) => {
    check(r.display?.native === true && r.display.refreshRateHz === hz && hz >= 24 && hz <= 1000, "display");
    check([r.elapsedMs, r.timestampMs, r.workingSetBytes, r.privateBytes, r.pending, r.inFlight,
      r.peak, r.leases].every(count) && r.workingSetBytes > 0 && r.privateBytes > 0, "missing counters");
    check(r.peak >= r.pending + r.inFlight && r.peak >= (rows[index - 1]?.peak ?? 0), "backlog peak");
    check(Number.isFinite(r.value) && r.value >= 0, "invalid value");
    check(typeof r.minimized === "boolean", "missing window state");
    check(index === 0 || r.elapsedMs >= rows[index - 1].elapsedMs, "event order");
    check(Math.abs((r.timestampMs - rows[0].timestampMs) - (r.elapsedMs - start)) <= 5000, "clock drift");
  });
  events.forEach((e, i) => {
    const slot = Math.floor(i / sequence.length);
    const offset = e.elapsedMs - start - slot * 600000;
    check(e.event === sequence[i % sequence.length] && e.cycle === slot + 1, "scenario order");
    check(offset >= 0 && offset < 600000, "scenario outside slot");
    if (i % sequence.length === 0) check(offset < 30000, "late scenario");
    if (e.event === "minimized") check(e.minimized === true, "minimize");
    if (e.event === "restored") check(e.minimized === false && e.elapsedMs - events[i - 1]?.elapsedMs >= 2000, "wake");
    if (e.event === "online") {
      const states = runtime.filter(r => r.event === "proxy_connection_state" &&
        r.timestampMs >= events[i - 2]?.timestampMs && r.timestampMs <= e.timestampMs + 500);
      const waiting = states.findIndex(r => r.details.state === "connectionStateWaitingForNetwork");
      check(waiting >= 0 && states.slice(waiting + 1).some(r =>
        r.details.state === "connectionStateReady" && r.details.phase === "idle"), "network transition");
    }
    if (e.event === "playing") check(e.viewer === true && e.leases === 1 && e.value >= 2000, "playback");
    if (e.event === "released") check(e.viewer === false && e.leases === 0, "release");
    if (e.event === "settingsOpened") check(e.settingsVisible === true, "open");
    if (e.event === "settingsClosed") check(e.settings === false, "close");
    if (e.event === "failed") issues.add("failed stage " + e.value);
  });
  // WebView2 can report a visible document even while the native HWND is minimized.
  const switches = events.filter(e => e.event === "switch");
  const jsHeap = samples.map(r => r.value);
  return {
    round, issues: [...issues], samples: samples.length, durationMs: end - start,
    groups: events.filter(e => e.event === "settingsClosed").length,
    ...switchTimes(switches),
    minimized: switchTimes(switches.filter(e => e.minimized)),
    notMinimized: switchTimes(switches.filter(e => !e.minimized)),
    backlogPeak: rows.at(-1)?.peak, backlogEnd: samples.at(-1)?.pending + samples.at(-1)?.inFlight,
    workingSetBytes: range(samples.map(r => r.workingSetBytes)),
    privateBytes: range(samples.map(r => r.privateBytes)),
    estimatedJsHeapBytes: jsHeap.length && jsHeap.every(n => n > 0) ? range(jsHeap) : null,
    leases: range(rows.map(r => r.leases)), requests,
  };
}

export function analyze(rows, runtime) {
  const hz = rows[0]?.display?.refreshRateHz;
  const rounds = [0, 1, 2].map(round => summarize(rows.filter(r => r.round === round), round, hz, runtime));
  const ordered = rows.every((row, i) => [0, 1, 2].includes(row.round) && (!i ||
    (row.round >= rows[i - 1].round && row.elapsedMs >= rows[i - 1].elapsedMs)));
  const started = runtime.filter(r => r.event === "runtime_started");
  const ready = runtime.some(r => r.event === "authorization_state" &&
    r.details.state === "authorizationStateReady" && r.timestampMs <= rows[0]?.timestampMs);
  const complete = ordered && ready && started.length === 1 && started[0].timestampMs <= rows[0]?.timestampMs &&
    rounds.every(r => !r.issues.length);
  return { complete, hz, rounds };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  const read = file => readFileSync(join(dir, file));
  const run = JSON.parse(read("run.json").toString().replace(/^\uFEFF/, ""));
  const records = file => read(file).toString().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const rows = records("logs/e2.jsonl");
  const runtime = ["logs/notgram.log.1", "logs/notgram.log"].filter(file => existsSync(join(dir, file))).flatMap(records);
  const report = analyze(rows, runtime);
  const hash = file => createHash("sha256").update(read(file)).digest("hex");
  const manifest = JSON.parse(readFileSync(new URL("./tdlib/version.json", import.meta.url), "utf8"));
  if (run.scenario !== "E2" || run.identifier !== "dev.notgram.desktop.smoke" || run.profile !== "Clean" ||
      run.dataset !== "test-pair-video-v1" || !run.system?.cpu || !run.system?.windows ||
      !/^[a-f0-9]{40}$/.test(run.commit) || run.dirty !== false || run.processExitCode !== 0 ||
      !(Date.parse(run.startedAtUtc) <= rows[0]?.timestampMs && Date.parse(run.endedAtUtc) >= rows.at(-1)?.timestampMs) ||
      hash("NotgramSmoke.exe") !== run.exeSha256 || manifest.commit !== run.tdlib ||
      manifest.runtime.some(dll => hash(join("tdlib", dll.file)) !== dll.sha256)) report.complete = false;
  console.log(JSON.stringify(report, null, 2));
  writeFileSync(join(dir, "summary.json"), JSON.stringify(report, null, 2));
  if (!report.complete) process.exitCode = 1;
}
