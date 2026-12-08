import type { ViewerMessage } from "../utils/mediaViewerModel";
import { localMediaSource } from "./localMediaSource";
import { mediaPlaybackCoordinator, readRememberedVideoVolume, rememberVideoVolume } from "./mediaPlayback";
import { readMediaStreamStatus, updateMediaStreamPlayback } from "./mediaStream";
import { isRetryableSyncError } from "../telegram/syncRetryQueue";
import { logPerformance } from "../utils/performanceMonitor";

export type VideoPhase = "preparing" | "playing" | "paused" | "buffering" | "seeking" | "recovering" | "waitingForNetwork" | "ended" | "failed";
export type VideoFailure = "source" | "network" | "decode" | "unsupported" | "play";

export const videoFailureStage = { acquisition: 1, buffer: 2, media: 3, seek: 4 } as const;
type VideoProblem = { reason: VideoFailure; stage: typeof videoFailureStage[keyof typeof videoFailureStage]; mediaErrorCode?: number };
const RETRY_DELAYS = [1_000, 2_000, 4_000];
const recoveryState = { problem: 1, scheduled: 2, offline: 3, recovered: 4, stopped: 5 } as const;

export interface VideoState {
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  rate: number;
  phase: VideoPhase;
  paused: boolean;
  problem?: VideoProblem;
}

export interface VideoSource extends VideoState {
  openedAt: number;
  key: string;
  revision: number;
  source?: string;
  streaming: boolean;
  autoplay: boolean;
  failure?: VideoFailure;
}

export type VideoCommand = "play" | "pause" | "toggle" | "seek";
export type VideoAction = "play" | "pause" | "retry" | "seek";
export interface VideoServices {
  getSource?: () => string | undefined;
  stream?: (fileId: number, size: number, mimeType?: string) => Promise<string | undefined>;
  suspend?: (fileId: number, source?: string) => Promise<void>;
  recover?: (fileId: number, priority?: number) => Promise<boolean>;
}

type VideoSession = {
  fileId?: number;
  key: string;
  revision: number;
  active: boolean;
  loading: boolean;
  timer?: ReturnType<typeof globalThis.setTimeout>;
  retryTimer?: ReturnType<typeof globalThis.setTimeout>;
  retries: number;
  failurePending: boolean;
  recoveryId: number;
  resumeFrom: number;
  localRecovery?: "needed" | "completed";
  leased: boolean;
  leasedSource?: string;
  desiredPlay: boolean;
  seekSequence: number;
  pendingSeek?: number;
  message: () => ViewerMessage;
  services: VideoServices;
  snapshot: VideoSource;
  publish: (source: VideoSource) => void;
  command: (command: VideoCommand, revision: number, value?: number) => void;
  remote: { pause: () => void };
  toggle: () => void;
};

/** The application owns acquisition and release; only the viewer owns a media element. */
export class VideoPlaybackController {
  private current?: VideoSession;
  private revision = 0;
  private networkAvailable = true;
  private readonly operations = new Map<number, Promise<void>>();

  private enqueue(fileId: number | undefined, operation: () => Promise<void>) {
    if (fileId === undefined) return operation();
    const result = (this.operations.get(fileId) ?? Promise.resolve()).then(operation);
    const pending = result.catch(() => undefined);
    this.operations.set(fileId, pending);
    void pending.then(() => {
      if (this.operations.get(fileId) === pending) this.operations.delete(fileId);
    });
    return result;
  }

  private async release(session: VideoSession) {
    const fileId = session.fileId;
    if (!session.leased || fileId === undefined) return;
    session.leased = false;
    await session.services.suspend?.(fileId, session.leasedSource);
    session.leasedSource = undefined;
  }

  close() {
    const session = this.current;
    if (!session) return;
    this.current = undefined;
    session.active = false;
    globalThis.clearTimeout(session.timer);
    globalThis.clearTimeout(session.retryTimer);
    session.command("pause", session.revision);
    mediaPlaybackCoordinator.release(session.remote);
    mediaPlaybackCoordinator.releaseKeyboardTarget(session.key, session.toggle);
    // Acquisition may still be pending. Its late result must be released before
    // another session of this file can acquire, including after a local upgrade.
    void this.enqueue(session.fileId, () => this.release(session)).catch(() => undefined);
  }

  open(message: () => ViewerMessage, services: VideoServices, publish: VideoSession["publish"], command: VideoSession["command"], openedAt = Date.now()) {
    this.close();
    const value = message();
    const key = `${value.chatId}:${value.id}`;
    const duration = value.content.duration ?? 0;
    const resumeFrom = mediaPlaybackCoordinator.resumePosition(key, duration);
    const session: VideoSession = {
      key, fileId: value.content.fileId, revision: ++this.revision, active: true, loading: false, leased: false, desiredPlay: true, seekSequence: 0,
      retries: 0, failurePending: false, recoveryId: this.revision, resumeFrom,
      message, services, publish, command,
      snapshot: {
        key, openedAt, revision: this.revision, duration, currentTime: resumeFrom,
        volume: readRememberedVideoVolume(), muted: false, rate: 1, phase: "preparing", paused: true,
        streaming: false, autoplay: true,
      },
      remote: { pause: () => this.pause(session) },
      toggle: () => command("toggle", session.revision),
    };
    this.current = session;
    // Claim during preparation too: later audio activation cancels pending autoplay.
    mediaPlaybackCoordinator.activate(key, session.remote);
    mediaPlaybackCoordinator.claimKeyboardTarget(key, session.toggle);
    this.load(session);
  }

  requestPlay(key: string, revision: number) {
    const session = this.current;
    if (!session || session.key !== key || session.revision !== revision) return;
    session.desiredPlay = true;
    session.snapshot = { ...session.snapshot, autoplay: true };
    mediaPlaybackCoordinator.activate(session.key, session.remote);
    mediaPlaybackCoordinator.claimKeyboardTarget(session.key, session.toggle);
    if (!session.failurePending && session.snapshot.source) session.command("play", revision);
    if (session.failurePending || (session.loading && session.retries)) session.publish(session.snapshot);
  }

  requestPause(key: string, revision: number) {
    const session = this.current;
    if (session?.key !== key || session.revision !== revision) return;
    this.pause(session);
    mediaPlaybackCoordinator.release(session.remote);
  }

  private pause(session: VideoSession) {
    session.desiredPlay = false;
    session.snapshot = { ...session.snapshot, autoplay: false };
    if (session.failurePending || (session.loading && session.retries)) session.publish(session.snapshot);
    session.command("pause", session.revision);
  }

  setNetworkAvailable(available: boolean) {
    if (available === this.networkAvailable) return;
    this.networkAvailable = available;
    const session = this.current;
    if (!session?.failurePending || (session.snapshot.phase !== "recovering" && session.snapshot.phase !== "waitingForNetwork")) return;
    globalThis.clearTimeout(session.retryTimer);
    session.retryTimer = undefined;
    this.scheduleRetry(session);
  }

  state(key: string, revision: number, state: VideoState) {
    const session = this.current;
    if (!session || session.key !== key || session.revision !== revision || session.failurePending) return;
    const { problem, ...observed } = state;
    session.snapshot = { ...session.snapshot, ...observed };
    mediaPlaybackCoordinator.remember(key, state.currentTime, state.duration);
    rememberVideoVolume(state.volume);
    if (session.pendingSeek !== undefined && Math.abs(state.currentTime - session.pendingSeek) < 0.5) session.pendingSeek = undefined;
    if (problem) {
      void this.handleProblem(session, problem);
      return;
    }
    if (state.phase === "ended" || (state.phase === "paused" && !session.desiredPlay)) mediaPlaybackCoordinator.release(session.remote);
    if (session.retries && state.phase === "playing" && state.currentTime >= session.resumeFrom + 1) {
      this.logRecovery(session, recoveryState.recovered);
      session.retries = 0;
    }
    if (session.leased && session.pendingSeek === undefined) {
      void updateMediaStreamPlayback(session.fileId, state.currentTime, state.duration, state.paused, session.leasedSource).catch(() => undefined);
    }
  }

  async seek(key: string, revision: number, value: number) {
    const session = this.current;
    if (!session || session.key !== key || session.revision !== revision || !Number.isFinite(value)) return;
    const position = Math.max(0, Math.min(session.snapshot.duration || value, value));
    const sequence = ++session.seekSequence;
    session.pendingSeek = position;
    session.resumeFrom = position;
    if (session.failurePending) return;
    try {
      // Validate ownership, but keep this source's byte requests valid across
      // timeline changes. Only the demuxer knows which ranges it still needs.
      if (session.leased) await updateMediaStreamPlayback(session.fileId, position, session.snapshot.duration, session.snapshot.paused, session.leasedSource);
      if (session.active && !session.failurePending && session.revision === revision && session.seekSequence === sequence) session.command("seek", revision, position);
    } catch {
      if (session.active && session.revision === revision && session.seekSequence === sequence) {
        session.command("pause", revision);
        void this.handleProblem(session, { reason: "network", stage: videoFailureStage.seek });
      }
    }
  }

  retry(key: string, revision: number) {
    const session = this.current;
    if (session?.key !== key || session.revision !== revision || session.loading) return;
    globalThis.clearTimeout(session.retryTimer);
    session.retryTimer = undefined;
    session.retries = 0;
    if (session.snapshot.failure === "play" && session.snapshot.source) {
      session.failurePending = false;
      session.snapshot = { ...session.snapshot, phase: "preparing", failure: undefined };
      session.publish(session.snapshot);
      this.requestPlay(key, revision);
      return;
    }
    this.load(session, true);
  }

  private logRecovery(session: VideoSession, state: number, problem?: VideoProblem, rangeStatus?: number) {
    logPerformance("media_playback_recovery", {
      mediaKind: 1, mediaRecoveryId: session.recoveryId, mediaAttempt: session.retries,
      mediaRecoveryState: state, mediaFailureStage: problem?.stage, mediaRangeStatus: rangeStatus, mediaErrorCode: problem?.mediaErrorCode,
    });
  }

  private async handleProblem(session: VideoSession, problem: VideoProblem) {
    if (!session.active || session.failurePending) return;
    session.failurePending = true;
    const revision = session.revision;
    let rangeStatus: number | undefined;
    if (session.snapshot.streaming && problem.reason !== "play") {
      rangeStatus = (await readMediaStreamStatus(session.fileId, session.leasedSource).catch(() => undefined))?.rangeHttpStatus;
    }
    if (!session.active || session.revision !== revision) return;
    const transientRange = rangeStatus === 503 || rangeStatus === 504;
    const terminalRange = rangeStatus === 403 || rangeStatus === 404 || rangeStatus === 416;
    const retryable = !terminalRange && (transientRange || problem.reason === "network");
    this.logRecovery(session, recoveryState.problem, problem, rangeStatus);
    if (retryable && session.retries < RETRY_DELAYS.length) {
      this.scheduleRetry(session);
      return;
    }
    const reason = terminalRange ? "source" : transientRange ? "network" : problem.reason;
    session.snapshot = { ...session.snapshot, paused: true, phase: "failed", failure: reason };
    this.logRecovery(session, recoveryState.stopped, problem, rangeStatus);
    mediaPlaybackCoordinator.release(session.remote);
    session.publish(session.snapshot);
  }

  private scheduleRetry(session: VideoSession) {
    session.snapshot = { ...session.snapshot, paused: true,
      phase: this.networkAvailable ? "recovering" : "waitingForNetwork", failure: undefined };
    session.publish(session.snapshot);
    this.logRecovery(session, this.networkAvailable ? recoveryState.scheduled : recoveryState.offline);
    if (!this.networkAvailable) return;
    session.retryTimer = globalThis.setTimeout(() => {
      session.retryTimer = undefined;
      session.retries++;
      this.load(session, true);
    }, RETRY_DELAYS[session.retries]);
  }

  private load(session: VideoSession, retry = false) {
    const fileId = session.fileId;
    const { recover } = session.services;
    if (retry && recover && fileId !== undefined && session.snapshot.source && !session.snapshot.streaming) {
      session.localRecovery = "needed";
    }
    session.loading = true;
    session.failurePending = false;
    session.revision = ++this.revision;
    session.resumeFrom = session.pendingSeek ?? session.snapshot.currentTime;
    session.snapshot = { ...session.snapshot, openedAt: retry ? Date.now() : session.snapshot.openedAt,
      revision: session.revision, currentTime: session.resumeFrom, autoplay: session.desiredPlay,
      source: undefined, streaming: false, phase: session.retries ? "recovering" : "preparing", failure: undefined };
    session.publish(session.snapshot);
    let valid = true;
    const timer = globalThis.setTimeout(() => {
      valid = false;
      if (session.active && session.loading) {
        session.loading = false;
        void this.handleProblem(session, { reason: "network", stage: videoFailureStage.acquisition });
      }
    }, 15_000);
    session.timer = timer;
    void this.enqueue(fileId, async () => {
      let problem: VideoProblem | undefined;
      try {
        await this.release(session);
        if (!session.active || !valid) return;
        if (session.localRecovery === "needed" && fileId !== undefined && recover) {
          if (!await recover(fileId, 32)) {
            problem = { reason: "source", stage: videoFailureStage.acquisition };
            return;
          }
          session.localRecovery = "completed";
        }
        if (!session.active || !valid) return;
        const content = session.message().content;
        // Store/window synchronization can lag recovery. Do not reopen the stale
        // local path that just failed; the fresh lease can read recovered bytes.
        let source = session.localRecovery ? undefined : session.services.getSource?.() ?? localMediaSource(content.localPath);
        const streaming = !source;
        if (fileId !== undefined && content.size && session.services.stream) {
          // A downloaded file needs the same cache lease as a streamed file.
          // Keep the local URL for playback; registration only protects its lifetime.
          session.leasedSource = await session.services.stream(fileId, content.size, content.mimeType);
          session.leased = Boolean(session.leasedSource);
          source ??= session.leasedSource;
        }
        if (!session.active || !valid) { await this.release(session); return; }
        session.snapshot = { ...session.snapshot, source, streaming: streaming && session.leased, autoplay: session.desiredPlay,
          currentTime: session.pendingSeek ?? session.snapshot.currentTime, phase: "preparing" };
        if (!source) problem = { reason: "source", stage: videoFailureStage.acquisition };
      } catch (error) {
        const retryable = Boolean(fileId && session.services.stream) && isRetryableSyncError(error) &&
          !(error instanceof Error && error.message === "TDLib session superseded");
        problem = { reason: retryable ? "network" : "source", stage: videoFailureStage.acquisition };
      } finally {
        globalThis.clearTimeout(timer);
        if (session.timer === timer) session.timer = undefined;
        if (valid) {
          session.loading = false;
          if (!session.active) return;
          if (problem) void this.handleProblem(session, problem);
          else session.publish(session.snapshot);
        }
      }
    }).catch(() => undefined);
  }
}

export const videoPlaybackController = new VideoPlaybackController();
