// Bundled only by the Windows smoke runner. Session and media IDs stay in this WebView.
import { invoke } from "@tauri-apps/api/core";
import { telegramStore } from "../src/store/telegramStore";
import { filterAndSortChats } from "../src/store/telegramStore.selectors";
import { matchesFileIdentity } from "../src/telegram/messageFileState";
import { mediaPlaybackCoordinator } from "../src/media/mediaPlayback";
import { getPerformanceRecords, isPerformanceMonitoringEnabled } from "../src/utils/performanceMonitor";
import { openSettingsWindow } from "../src/windows/settingsWindow";
import {
  closeActiveMediaViewerWindow, MEDIA_VIEWER_WINDOW_CHANNEL, openMediaViewerWindow,
} from "../src/media/mediaViewerWindowBridge";

const state = telegramStore.getState;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const native = (kind, fields) => invoke("native_soak", { action: { kind, ...fields } });
const inspect = () => native("inspect");
const row = id => [...document.querySelectorAll('.chat-list[data-active="true"] .chat-row')]
  .find(item => item.dataset.chatId === id);
const messages = id => state().messages.get(id) ?? [];
const video = id => messages(id).findLast(({ content }) =>
  content.kind === "media" && content.mediaType === "video" && content.duration >= 10 &&
  content.fileId && content.size);
const panel = document.createElement("div");
panel.style.cssText = "position:fixed;right:12px;bottom:64px;z-index:2147483647;background:#18304b;color:white;padding:12px;border-radius:10px;font:14px/1.6 system-ui";
const status = document.createElement("div");
panel.append(status);
document.body.append(panel);
const show = text => { status.textContent = "E2 · " + text; };

let account, folder, first, second, clip, hz, round = 0, cycle = 0, stage = 0;
const check = condition => { if (!condition) throw new Error("Invalid observation"); };
const bound = () => state().authorization.kind === "ready" && account === state().activeAccountId;
const folders = () => state().folders.filter(f => f.title.trim().toLowerCase() === "test");
const members = () => filterAndSortChats(state().chats.values(), folder, "");
const samePair = () => bound() && folders().length === 1 && folders()[0].id === folder &&
  state().chatFilter === folder && members().length === 2 &&
  members().every(chat => chat.id === first || chat.id === second) && row(first) && row(second);
function selectedVideo() {
  // A newly received video must not replace the one chosen during preflight.
  const current = messages(second).find(item => item.id === clip.id);
  const content = current?.content;
  if (content?.kind !== "media" || content.mediaType !== "video" || !content.fileId ||
      content.size !== clip.content.size || content.duration !== clip.content.duration) return;
  const original = clip.content;
  const same = original.remoteUniqueId || original.remoteId
    ? matchesFileIdentity(original.remoteId, original.remoteUniqueId, content)
    : original.fileId === content.fileId;
  if (same) return current;
}

function dataset() {
  const fail = code => { stage = code; throw new Error("Dataset changed"); };
  if (!bound()) fail(21);
  if (folders().length !== 1 || folders()[0].id !== folder || state().chatFilter !== folder) fail(22);
  if (!samePair()) fail(23);
  return selectedVideo() ?? fail(24);
}
const until = async (condition, timeout = 15000) => {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline && (account === undefined || bound())) {
    const result = await condition();
    if (result) return result;
    await sleep(125);
  }
  throw new Error("Missing observation");
};

async function record(event, value = 0, index = cycle) {
  const result = await native("record", { event, round, cycle: index, value });
  hz ??= result.display.refreshRateHz;
  check(result.display.native && hz === result.display.refreshRateHz && bound());
  return result;
}

async function switchTo(id) {
  dataset();
  check(state().activeChatId !== id);
  const start = performance.now();
  row(id).click();
  const trace = await until(() => getPerformanceRecords().find(item =>
    item.event === "ui_conversation_switch" && item.startTimeMs >= start - 1 &&
    item.details.navigationKind === 1));
  const d = trace.details;
  check(state().activeChatId === id && row(id)?.classList.contains("is-active") &&
    !d.timedOut && !d.cancelled && d.missingStageMask === 0 && Number.isFinite(d.messagesVisibleDurationMs));
  await record("switch", d.messagesVisibleDurationMs);
}

async function network() {
  const connection = () => invoke("telegram_connection_state");
  check((await connection()).state === "connectionStateReady");
  try {
    await native("pauseNetwork");
    await until(async () => (await connection()).state === "connectionStateWaitingForNetwork", 10000);
    check(messages(second).length > 0 && state().activeChatId === second);
    await record("offline");
  } finally {
    await native("resumeNetwork");
  }
  await until(async () => {
    const current = await connection();
    return current.state === "connectionStateReady" && current.phase === "idle" &&
      state().connectionStatus === "online";
  }, 90000);
  dataset();
  await record("online");
}

async function playback() {
  const item = dataset();
  check((await inspect()).leases === 0);
  const channel = new BroadcastChannel(MEDIA_VIEWER_WINDOW_CHANNEL);
  let viewerId, start, progress = 0;
  mediaPlaybackCoordinator.clear(second + ":" + item.id);
  channel.onmessage = ({ data }) => {
    if (data.type !== "video-state" || data.id !== viewerId || data.state.phase !== "playing" ||
        data.state.paused || data.key !== second + ":" + item.id) return;
    start ??= data.state.currentTime;
    progress = data.state.currentTime - start;
  };
  try {
    const { streamFile, suspendFileStream } = state();
    viewerId = await openMediaViewerWindow({
      messages: [item], activeMessageId: item.id, colorTheme: "light", allowSave: false, mode: "window",
    }, async () => {}, async () => {}, undefined, undefined, { stream: streamFile, suspend: suspendFileStream });
    check(viewerId);
    await until(() => progress >= 2, 60000);
    const active = await record("playing", Math.round(progress * 1000));
    check(active.viewer && active.leases === 1);
  } finally {
    channel.close();
    closeActiveMediaViewerWindow();
  }
  await until(async () => {
    const current = await inspect();
    return current.leases === 0 && !current.viewer;
  });
  await record("released");
}

async function exercise() {
  show((round ? "第 " + round + " 轮，第 " + cycle + " 组" : "预检") + "，请勿操作测试窗口");
  stage = 1;
  for (let i = 0; i < 5; i++) {
    await switchTo(first);
    await switchTo(second);
  }
  stage = 2;
  check((await record("minimized")).minimized);
  await until(async () => !(await inspect()).minimized && !document.hidden && state().activeChatId === second);
  await record("restored");
  stage = 3;
  await network();
  stage = 4;
  await playback();
  stage = 5;
  check(!(await inspect()).settings && await openSettingsWindow());
  await until(async () => (await inspect()).settingsVisible);
  await record("settingsOpened");
  await native("closeSettings");
  await until(async () => !(await inspect()).settings && state().connectionStatus === "online");
  dataset();
  check(state().activeChatId === second);
  await record("settingsClosed");
  stage = 6;
}

async function run() {
  show("等待登录并核对 test 分组");
  await until(() => state().authorization.kind === "ready" && state().connectionStatus === "online" &&
    state().chatListReady && folders().length, 90000);
  account = state().activeAccountId;
  stage = 11;
  check(folders().length === 1 && isPerformanceMonitoringEnabled());
  folder = folders()[0].id;
  state().setChatFilter(folder);
  await until(async () => {
    const page = state().chatLists.get(folder);
    if (!page?.loading && page?.hasMore !== false) await state().loadMoreChats(folder);
    return state().chatLists.get(folder)?.hasMore === false;
  }, 30000);
  const chats = members();
  stage = 12;
  check(chats.length === 2 && chats.every(chat => !chat.isForum));
  [first, second] = chats.map(chat => chat.id);
  await until(samePair);
  stage = 13;
  for (const id of [first, second]) {
    check(samePair());
    row(id).click();
    await until(() => state().activeChatId === id && messages(id).length && !state().histories.get(id)?.loading);
    await sleep(1500);
  }
  stage = 14;
  await until(() => video(first) || video(second));
  if (!video(second)) {
    [first, second] = [second, first];
    check(samePair());
    row(second).click();
    await until(() => state().activeChatId === second);
  }
  clip = video(second);
  await sleep(2000);
  check(isPerformanceMonitoringEnabled());
  dataset();
  stage = 15;
  await record("sample", 0, 0);
  cycle = 1;
  await exercise();
  for (round = 1; round <= 2; round++) {
    const start = performance.now();
    const tasks = async () => {
      for (cycle = 1; cycle <= 6; cycle++) {
        await waitUntil(start + (cycle - 1) * 600000 + 1000);
        if (stopped) return;
        await exercise();
      }
    };
    const samples = async () => {
      for (let index = 0; index <= 120; index++) {
        await waitUntil(start + index * 30000 + (index === 120 ? 1000 : 0));
        if (stopped) return;
        dataset();
        await record("sample", performance.memory?.usedJSHeapSize ?? 0, index);
        show("第 " + round + " 轮 · " + index / 2 + " / 60 分钟，请勿操作测试窗口");
      }
    };
    await Promise.all([samples(), tasks()]);
  }
  show("采集结束，正在退出");
  await native("finish");
}

let stopped = false;
async function waitUntil(deadline) {
  // Always target the original monotonic deadline, including after a slow scenario.
  while (performance.now() < deadline && !stopped) await sleep(Math.max(1, deadline - performance.now()));
}

void run().catch(async () => {
  stopped = true;
  show("采集未完成 · 轮次 " + round + "，组 " + cycle + "，步骤 " + stage);
  await native("record", { round, cycle, event: "failed", value: stage }).catch(() => {});
  await native("finish");
});
