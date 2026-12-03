import { TdRequestError } from "./sendErrors";
import { asTdObject, tdFileIsDownloading, type TdObject } from "./tdlibMapper";

type QueuedDownload = {
  fileId: number;
  priority: number;
  resolve: () => void;
  reject: (reason: Error) => void;
  stallTimer?: ReturnType<typeof globalThis.setTimeout>;
  lastDownloadedSize: number;
  requestVersion: number;
  awaitingStart: boolean;
  recoveredWithoutProgress: boolean;
};

type RequestFile = (request: TdObject) => Promise<TdObject>;

// Keep enough slots for a fast conversation switch while retaining a small
// reservation for low-priority prefetch work.
const MAX_ACTIVE_DOWNLOADS = 12;
const MAX_BACKGROUND_DOWNLOADS = 3;
// Small display assets bypass full-file prefetch slots but remain reclaimable.
export const FILE_PREVIEW_PRIORITY = 19;
const INTERACTIVE_PRIORITY = 20;
const DOWNLOAD_STALL_MS = 45_000;
const MIN_RECOVERY_PRIORITY = 18;
const RECOVERY_COOLDOWN_MS = 60_000;

const clampPriority = (priority: number) => Math.max(1, Math.min(priority, 32));

export class FileDownloadQueue {
  private queue: QueuedDownload[] = [];
  private active = new Map<number, QueuedDownload>();
  private promises = new Map<number, Promise<void>>();
  private suppressed = new Set<number>();
  private paused = false;
  private nextRecoveryAt = 0;

  constructor(
    private readonly request: RequestFile,
    private readonly onFile: (file: TdObject) => void,
    private readonly onFailure?: (fileId: number) => void,
    private readonly onConnectionStall?: () => void,
  ) {}

  cache(fileId: number, priority = 16) {
    if (this.suppressed.has(fileId)) return Promise.resolve();
    const existing = this.promises.get(fileId);
    if (existing) {
      this.promote(fileId, priority);
      return existing;
    }

    let resolveDownload!: () => void;
    let rejectDownload!: (reason: Error) => void;
    const result = new Promise<void>((resolve, reject) => {
      resolveDownload = resolve;
      rejectDownload = reject;
    });
    this.promises.set(fileId, result);
    this.queue.push({
      fileId,
      priority: clampPriority(priority),
      resolve: resolveDownload,
      reject: rejectDownload,
      lastDownloadedSize: 0,
      requestVersion: 0,
      awaitingStart: false,
      recoveredWithoutProgress: false,
    });
    this.sortQueue();
    this.pump();
    return result;
  }

  setPaused(paused: boolean) {
    if (this.paused === paused) return;
    this.paused = paused;
    for (const download of this.active.values()) {
      if (paused) {
        this.clearStallTimer(download);
        // A response from the old route may arrive after the same file resumes.
        download.requestVersion += 1;
      } else {
        this.armStallTimer(download);
        void this.requestFile(download);
      }
    }
    this.pump();
  }

  get(fileId: number) {
    return this.promises.get(fileId);
  }

  promote(fileId: number, priority = 24) {
    const nextPriority = clampPriority(priority);
    const active = this.active.get(fileId);
    if (active) {
      if (nextPriority <= active.priority) return;
      active.priority = nextPriority;
      if (!this.paused) void this.requestFile(active);
      this.pump();
      return;
    }

    const queuedIndex = this.queue.findIndex((download) => download.fileId === fileId);
    if (queuedIndex < 0) return;
    const download = this.queue[queuedIndex];
    if (nextPriority <= download.priority) return;
    download.priority = nextPriority;
    this.sortQueue();
    this.pump();
  }

  cancel(fileId: number) {
    const queuedIndex = this.queue.findIndex((download) => download.fileId === fileId);
    if (queuedIndex >= 0) {
      const [download] = this.queue.splice(queuedIndex, 1);
      this.promises.delete(fileId);
      download.reject(new Error("TDLib download cancelled"));
      return true;
    }

    const download = this.active.get(fileId);
    if (!download) return false;
    this.clearStallTimer(download);
    this.active.delete(fileId);
    this.promises.delete(fileId);
    download.reject(new Error("TDLib download cancelled"));
    this.pump();
    return true;
  }

  handleFile(fileId: number, completed: boolean, active: boolean, downloadedSize?: number) {
    if (completed) {
      // TDLib may report completion before the queued request reaches the
      // native bridge. Settle both active and waiting entries so callers do
      // not wait for a slot that is no longer needed.
      if (!this.finish(fileId)) {
        const queuedIndex = this.queue.findIndex((download) => download.fileId === fileId);
        if (queuedIndex >= 0) {
          const [download] = this.queue.splice(queuedIndex, 1);
          this.promises.delete(fileId);
          download.resolve();
        }
      }
      this.pump();
      return;
    }
    const download = this.active.get(fileId);
    if (!download) return;
    if (active && downloadedSize !== undefined && downloadedSize > download.lastDownloadedSize) {
      download.lastDownloadedSize = downloadedSize;
      download.recoveredWithoutProgress = false;
      if (!this.paused) this.armStallTimer(download);
    }
    if (!active && !this.paused && !download.awaitingStart) {
      this.finish(fileId, new Error("TDLib preview download stopped"));
    }
  }

  reset(error = new Error("TDLib session was reset")) {
    for (const download of this.queue) download.reject(error);
    for (const download of this.active.values()) {
      this.clearStallTimer(download);
      download.reject(error);
    }
    this.queue = [];
    this.active.clear();
    this.promises.clear();
    this.suppressed.clear();
    this.paused = false;
    this.nextRecoveryAt = 0;
  }

  private pump() {
    if (this.paused) return;
    let backgroundActive = [...this.active.values()].filter(
      (download) => download.priority < FILE_PREVIEW_PRIORITY,
    ).length;
    while (this.active.size < MAX_ACTIVE_DOWNLOADS && this.queue.length > 0) {
      const nextIndex = this.queue.findIndex((download) =>
        download.priority >= FILE_PREVIEW_PRIORITY ||
        backgroundActive < MAX_BACKGROUND_DOWNLOADS
      );
      if (nextIndex < 0) return;
      const [download] = this.queue.splice(nextIndex, 1);
      this.active.set(download.fileId, download);
      if (download.priority < FILE_PREVIEW_PRIORITY) backgroundActive += 1;
      this.armStallTimer(download);
      void this.requestFile(download);
    }
  }

  private sortQueue() {
    this.queue.sort((left, right) => right.priority - left.priority);
  }

  private async requestFile(download: QueuedDownload) {
    const version = ++download.requestVersion;
    download.awaitingStart = true;
    const isCurrent = () => this.active.get(download.fileId) === download && download.requestVersion === version;
    try {
      const file = await this.request({
        "@type": "downloadFile",
        file_id: download.fileId,
        priority: download.priority,
        offset: 0,
        limit: 0,
        synchronous: false,
      });
      // A completion update or cancellation may have retired this request while
      // TDLib was processing it. Do not let its late response resurrect stale
      // media state or affect a newer retry for the same file.
      if (!isCurrent()) return;
      this.onFile(file);
      if (!isCurrent()) return;
      download.awaitingStart = false;
      const local = asTdObject(file.local);
      if (local?.is_downloading_completed === true) {
        this.finish(download.fileId);
      } else if (!tdFileIsDownloading(file)) {
        this.finish(
          download.fileId,
          new Error("TDLib did not start the preview download"),
        );
      }
    } catch (error) {
      if (!isCurrent()) return;
      download.awaitingStart = false;
      if (error instanceof TdRequestError &&
          (error.outcome === "unknown" || (error.code ?? 0) >= 500 && (error.code ?? 0) < 600) &&
          this.recoverStalled(download)) return;
      // A later playback range must not restore a full download whose native
      // request failed. Explicit cancellation clears the saved native intent.
      this.onFailure?.(download.fileId);
      this.finish(
        download.fileId,
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  private finish(fileId: number, error?: Error) {
    const download = this.active.get(fileId);
    if (!download) return false;
    this.clearStallTimer(download);
    this.active.delete(fileId);
    this.promises.delete(fileId);
    if (error) download.reject(error);
    else download.resolve();
    this.pump();
    return true;
  }

  suppress(fileId: number) {
    this.suppressed.add(fileId);
    this.cancel(fileId);
  }

  allow(fileId: number) {
    this.suppressed.delete(fileId);
  }

  /** Release an automatic prefetch when its view is no longer mounted. */
  release(fileId: number) {
    const queued = this.queue.find((download) => download.fileId === fileId);
    if (queued && queued.priority < INTERACTIVE_PRIORITY) return this.cancel(fileId);
    const active = this.active.get(fileId);
    if (active && active.priority < INTERACTIVE_PRIORITY) return this.cancel(fileId);
    return false;
  }

  private clearStallTimer(download: QueuedDownload) {
    if (download.stallTimer !== undefined) globalThis.clearTimeout(download.stallTimer);
    download.stallTimer = undefined;
  }

  private recoverStalled(download: QueuedDownload) {
    if (!this.onConnectionStall || download.priority < MIN_RECOVERY_PRIORITY || download.recoveredWithoutProgress) return false;
    download.recoveredWithoutProgress = true;
    this.armStallTimer(download);
    // Many files can stall on the same route. Let one signal reach the native
    // coordinator, which reopens TDLib and wakes the whole queue when ready.
    const now = Date.now();
    if (now >= this.nextRecoveryAt) {
      this.nextRecoveryAt = now + RECOVERY_COOLDOWN_MS;
      this.onConnectionStall();
    }
    return true;
  }

  private armStallTimer(download: QueuedDownload) {
    this.clearStallTimer(download);
    download.stallTimer = globalThis.setTimeout(() => {
      if (this.active.get(download.fileId) !== download || this.recoverStalled(download)) return;
      this.onFailure?.(download.fileId);
      this.finish(download.fileId, new Error("TDLib preview download stalled without progress"));
    }, DOWNLOAD_STALL_MS);
  }
}
