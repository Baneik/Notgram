import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { telegramStore } from "../../../src/store/telegramStore";
import { mountWindow } from "../../../src/windows/mountWindow";
import type { DesktopNotificationRoute } from "../../../src/notifications/desktopNotifications";

const listeners = new Map<number, (event: { payload: DesktopNotificationRoute }) => void>();
const callbacks = new Map<number, (event: { payload: DesktopNotificationRoute }) => void>();
let nextId = 0;
let subscriptions = 0;
let registrations = 0;
const selections: string[] = [];
const downloads: number[] = [];
const { selectChat, subscribeMessageChanges } = telegramStore.getState();
telegramStore.setState({
  subscribeMessageChanges(listener) {
    const stop = subscribeMessageChanges(listener);
    subscriptions++;
    return () => { subscriptions--; stop(); };
  },
  selectChat(chatId, options) {
    selections.push(chatId);
    selectChat(chatId, options);
  },
  async downloadFile(fileId) {
    downloads.push(fileId);
    return "local.zip";
  },
});

// Keep the Mock transport and exercise the actual Tauri event adapter.
Object.assign(window, {
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => undefined },
  __TAURI_INTERNALS__: {
    transformCallback(callback: (event: { payload: DesktopNotificationRoute }) => void) {
      callbacks.set(++nextId, callback);
      return nextId;
    },
    async invoke(command: string, args: { event?: string; handler: number; eventId: number }) {
      if (args?.event !== "notgram://notification-open") return;
      if (command === "plugin:event|listen") {
        registrations++;
        listeners.set(args.handler, callbacks.get(args.handler)!);
        return args.handler;
      }
      if (command === "plugin:event|unlisten") listeners.delete(args.eventId);
    },
  },
});

let setMounted: (mounted: boolean) => void;
const controls = {
  mounted: (value: boolean) => flushSync(() => setMounted(value)),
  notify: (payload: DesktopNotificationRoute) => {
    for (const callback of [...listeners.values()]) callback({ payload });
  },
  stats: () => ({ subscriptions, registrations, listeners: listeners.size, selections, downloads }),
};

declare global {
  interface Window { mainWindowTest: typeof controls }
}
window.mainWindowTest = controls;

if (location.pathname === "/") {
  const { App } = await import("../../../src/app/App");
  function Host() {
    const [mounted, update] = useState(true);
    setMounted = update;
    return mounted ? createElement(App) : null;
  }
  mountWindow(() => createElement(Host));
}
