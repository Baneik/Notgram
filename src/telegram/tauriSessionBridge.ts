import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { translate } from "../i18n";
import { installConnectionRecoveryMonitor } from "./connectionRecoveryMonitor";
import type { TdObject } from "./tdlibMapper";
import { TdSessionSupersededError } from "./tdSession";
import type { TdUpdateStream } from "./tdUpdateStream";

interface RuntimeStatus {
  linked: boolean;
  credentialsConfigured: boolean;
  searchedPaths: string[];
  error?: string;
}

/** One WebView connection owns these subscriptions across network recoveries. */
export class TauriSessionBridge {
  private disposed = false;
  private releases: UnlistenFn[] = [];

  constructor(private readonly updates: TdUpdateStream) {}

  async start(handlers: {
    bridgeError: (error: Error) => void;
    proxySettingsChanged: () => void;
    recover?: (force: boolean) => void;
  }) {
    const status = await invoke<RuntimeStatus>("telegram_runtime_status");
    this.assertActive();
    if (!status.linked) {
      throw new Error(status.error ??
        translate("未找到 tdjson 动态库。搜索路径：{{value0}}", { value0: status.searchedPaths.join("、") }));
    }
    if (!status.credentialsConfigured) {
      throw new Error(translate("TDLib 已加载，但缺少 NOTGRAM_API_ID / NOTGRAM_API_HASH。"));
    }

    await this.updates.start();
    this.assertActive();
    this.track(await listen<{ message: string }>("telegram://bridge-error", event => {
      if (!this.disposed) handlers.bridgeError(new Error(event.payload.message));
    }));
    this.track(await listen("telegram://proxy-settings-changed", () => {
      if (!this.disposed) handlers.proxySettingsChanged();
    }));
    await invoke("telegram_start");
    this.assertActive();
    const state = await invoke<TdObject>("telegram_connection_state");
    this.assertActive();
    if (handlers.recover) this.track(installConnectionRecoveryMonitor(handlers.recover));
    return state;
  }

  assertActive() {
    if (this.disposed) throw new TdSessionSupersededError();
  }

  private track(release: UnlistenFn) {
    // A listener registration can finish after the original session was closed.
    if (this.disposed) {
      release();
      throw new TdSessionSupersededError();
    }
    this.releases.push(release);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.updates.dispose();
    for (const release of this.releases) release();
    this.releases = [];
  }
}
