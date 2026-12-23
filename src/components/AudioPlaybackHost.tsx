import { translate } from "../i18n";
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Download,
  LoaderCircle,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  audioPlaybackController,
  type AudioPlaybackHostControls,
  type AudioTrackDescriptor,
  useAudioPlayback,
} from "../media/audioPlayback";
import {
  clampAudioFloatingPosition,
  defaultAudioFloatingPosition,
  type FloatingBounds,
  type FloatingPosition,
} from "../media/audioFloatingPosition";
import {
  formatPlaybackTime,
  mediaPlaybackCoordinator,
} from "../media/mediaPlayback";
import { updateMediaStreamPlayback } from "../media/mediaStream";
import { logPerformance } from "../utils/performanceMonitor";
import { AudioTrackInfo } from "./AudioTrackInfo";
import { MediaProgressRing } from "./MediaProgressRing";

function PersistentAudioEngine() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const trackRef = useRef<AudioTrackDescriptor | undefined>(undefined);
  const requestGenerationRef = useRef(0);
  const lastRememberedSecondRef = useRef(0);
  const lastStreamSyncAtRef = useRef(0);
  const playbackRateRef = useRef(1);
  const volumeRef = useRef(audioPlaybackController.getSnapshot().volume);
  const mutedRef = useRef(audioPlaybackController.getSnapshot().muted);
  const streamRef = useRef<{ track: AudioTrackDescriptor; fileId: number; source: string } | undefined>(undefined);
  const recoveryAttemptsRef = useRef(new Set<string>());
  const audioContextRef = useRef<AudioContext | undefined>(undefined);
  const mediaSourceRef = useRef<MediaElementAudioSourceNode | undefined>(undefined);
  const analyserRef = useRef<AnalyserNode | undefined>(undefined);
  const toggleRef = useRef<() => void>(() => undefined);
  const mediaLoadStartedAtRef = useRef(performance.now());
  const playbackStartedRef = useRef(false);
  const bufferingStartedAtRef = useRef<number | undefined>(undefined);

  const mediaTelemetryDetails = (audio: HTMLAudioElement) => ({
    mediaKind: 2,
    streaming: Boolean(streamRef.current),
    bufferedAheadMs: audio.buffered.length > 0
      ? Math.max(0, (audio.buffered.end(audio.buffered.length - 1) - audio.currentTime) * 1_000)
      : 0,
  });

  const suspendTrackStream = () => {
    const stream = streamRef.current;
    if (!stream) return;
    streamRef.current = undefined;
    lastStreamSyncAtRef.current = 0;
    stream.track.onSuspendStream?.(stream.fileId, stream.source);
  };

  const syncTrackStream = (
    track: AudioTrackDescriptor | undefined,
    audio: HTMLAudioElement,
    force = false,
  ) => {
    const stream = streamRef.current;
    if (!stream || stream.track.id !== track?.id) return;
    const now = performance.now();
    if (!force && now - lastStreamSyncAtRef.current < 500) return;
    lastStreamSyncAtRef.current = now;
    void updateMediaStreamPlayback(
      stream.fileId,
      Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
      Number.isFinite(audio.duration) ? audio.duration : track.durationHint ?? 0,
      audio.paused,
      stream.source,
    ).catch(() => undefined);
  };

  const ensureAudioGraph = async (audio: HTMLAudioElement) => {
    try {
      if (!audioContextRef.current) {
        const AudioContextClass = window.AudioContext ||
          (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioContextClass) return;
        const context = new AudioContextClass();
        const analyser = context.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.82;
        const source = context.createMediaElementSource(audio);
        source.connect(analyser);
        analyser.connect(context.destination);
        audioContextRef.current = context;
        mediaSourceRef.current = source;
        analyserRef.current = analyser;
        audioPlaybackController.setAnalyser(analyser);
      }
      if (
        audioContextRef.current.state !== "running" &&
        audioContextRef.current.state !== "closed"
      ) {
        await audioContextRef.current.resume();
      }
    } catch {
      audioPlaybackController.setAnalyser(undefined);
    }
  };

  const ensureAudioOutput = (audio: HTMLAudioElement) => {
    audio.defaultMuted = mutedRef.current;
    audio.muted = mutedRef.current;
    audio.volume = volumeRef.current;
    return ensureAudioGraph(audio);
  };

  const setSourceAndPlay = async (
    track: AudioTrackDescriptor,
    source: string,
    generation: number,
  ) => {
    const audio = audioRef.current;
    if (!audio || requestGenerationRef.current !== generation || trackRef.current?.id !== track.id) return;
    audio.crossOrigin = "anonymous";
    audio.dataset.playbackId = track.id;
    audio.src = source;
    mediaLoadStartedAtRef.current = performance.now();
    playbackStartedRef.current = false;
    bufferingStartedAtRef.current = undefined;
    audio.playbackRate = playbackRateRef.current;
    audio.load();
    await ensureAudioOutput(audio);
    if (requestGenerationRef.current !== generation || trackRef.current?.id !== track.id) return;
    await audio.play().catch(() => {
      if (generation === requestGenerationRef.current) {
        audioPlaybackController.update(track.id, { failed: true, loading: false, playing: false });
      }
    });
  };

  const play = async (track: AudioTrackDescriptor) => {
    const audio = audioRef.current;
    if (!audio) return;
    // Start Web Audio recovery inside the click call stack, before a remote
    // stream request can consume the browser's transient user activation.
    const audioOutputReady = ensureAudioOutput(audio);
    const current = trackRef.current;
    if (current?.id === track.id && audio.getAttribute("src")) {
      const generation = requestGenerationRef.current;
      trackRef.current = track;
      audioPlaybackController.registerTrack(track);
      await audioOutputReady;
      if (generation !== requestGenerationRef.current) return;
      await audio.play().catch(() => {
        if (generation === requestGenerationRef.current) audioPlaybackController.update(track.id, { failed: true });
      });
      return;
    }

    requestGenerationRef.current += 1;
    const generation = requestGenerationRef.current;
    if (current) {
      mediaPlaybackCoordinator.remember(current.id, audio.currentTime, audio.duration);
      audio.pause();
      mediaPlaybackCoordinator.release(audio);
      suspendTrackStream();
    }
    trackRef.current = track;
    lastRememberedSecondRef.current = 0;
    lastStreamSyncAtRef.current = 0;
    audio.removeAttribute("src");
    audio.load();
    audioPlaybackController.activate(track);

    let source = track.source;
    if (!source && track.fileId !== undefined && track.size && track.size > 0) {
      audioPlaybackController.update(track.id, { loading: true });
      try {
        source = await track.onRequestStream(track.fileId, track.size, track.mimeType);
      } catch {
        source = undefined;
      }
      if (requestGenerationRef.current !== generation || trackRef.current?.id !== track.id) {
        if (source) track.onSuspendStream?.(track.fileId, source);
        return;
      }
      // The descriptor can be refreshed while playing. Only the original
      // registration can identify this attempt's native stream.
      if (source) streamRef.current = { track, fileId: track.fileId, source };
    }
    audioPlaybackController.update(track.id, { loading: false });
    if (!source) {
      audioPlaybackController.update(track.id, { failed: true });
      return;
    }
    await audioOutputReady;
    await setSourceAndPlay(track, source, generation);
  };

  const toggle = () => {
    const audio = audioRef.current;
    const track = trackRef.current;
    if (!audio || !track) return;
    if (audio.paused) void play(track);
    else audio.pause();
  };
  toggleRef.current = toggle;

  const seek = (time: number) => {
    const audio = audioRef.current;
    const track = trackRef.current;
    if (!audio || !track || !Number.isFinite(time)) return;
    audio.currentTime = Math.max(0, Math.min(audio.duration || time, time));
    audioPlaybackController.update(track.id, { currentTime: audio.currentTime });
    syncTrackStream(track, audio, true);
  };

  const setPlaybackRate = (rate: number) => {
    playbackRateRef.current = rate;
    if (audioRef.current) audioRef.current.playbackRate = rate;
    const track = trackRef.current;
    if (track) audioPlaybackController.update(track.id, { playbackRate: rate });
  };

  const setAudioOutput = (volume: number, muted: boolean) => {
    volumeRef.current = volume;
    mutedRef.current = muted;
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = volume;
    audio.defaultMuted = muted;
    audio.muted = muted;
  };

  const previous = () => {
    const audio = audioRef.current;
    const current = trackRef.current;
    const track = audioPlaybackController.track(current?.id) ?? current;
    if (!audio || !track) return;
    if (audio.currentTime > 3 || !track.previousId) {
      seek(0);
      return;
    }
    const previousTrack = audioPlaybackController.track(track.previousId);
    if (previousTrack) void play(previousTrack);
  };

  const next = () => {
    const current = trackRef.current;
    const track = audioPlaybackController.track(current?.id) ?? current;
    const nextTrack = audioPlaybackController.track(track?.nextId);
    if (nextTrack) void play(nextTrack);
  };

  const close = () => {
    const audio = audioRef.current;
    const track = trackRef.current;
    requestGenerationRef.current += 1;
    if (audio && track) {
      mediaPlaybackCoordinator.remember(track.id, audio.currentTime, audio.duration);
      audio.pause();
      mediaPlaybackCoordinator.release(audio);
      mediaPlaybackCoordinator.releaseKeyboardTarget(track.id, toggleRef.current);
      audio.removeAttribute("src");
      audio.load();
    }
    suspendTrackStream();
    recoveryAttemptsRef.current.clear();
    trackRef.current = undefined;
    audioPlaybackController.clear(track?.id);
  };

  useEffect(() => {
    const controls: AudioPlaybackHostControls = {
      play: (track) => { void play(track); },
      toggle,
      seek,
      setPlaybackRate,
      setAudioOutput,
      previous,
      next,
      close,
    };
    return audioPlaybackController.attachHost(controls);
  });

  useEffect(() => () => {
    close();
    audioPlaybackController.setAnalyser(undefined);
    void audioContextRef.current?.close().catch(() => undefined);
  }, []);

  useEffect(() => {
    const resumeActiveOutput = () => {
      const audio = audioRef.current;
      if (audio && !audio.paused && !audio.ended) void ensureAudioOutput(audio);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") resumeActiveOutput();
    };
    window.addEventListener("focus", resumeActiveOutput);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", resumeActiveOutput);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  return (
    <audio
      ref={audioRef}
      className="persistent-audio-engine"
      crossOrigin="anonymous"
      preload="metadata"
      onLoadedMetadata={(event) => {
        const audio = event.currentTarget;
        const id = audio.dataset.playbackId;
        if (!id) return;
        const duration = Number.isFinite(audio.duration) ? audio.duration : trackRef.current?.durationHint ?? 0;
        const resume = mediaPlaybackCoordinator.resumePosition(id, duration);
        if (resume > 0) audio.currentTime = resume;
        audioPlaybackController.update(id, { duration, currentTime: resume });
        syncTrackStream(trackRef.current, audio, true);
      }}
      onPlay={(event) => {
        void ensureAudioOutput(event.currentTarget);
        const id = event.currentTarget.dataset.playbackId;
        if (!id) return;
        mediaPlaybackCoordinator.activate(id, event.currentTarget);
        mediaPlaybackCoordinator.claimKeyboardTarget(id, toggleRef.current);
        audioPlaybackController.update(id, { playing: true, loading: false, failed: false });
        syncTrackStream(trackRef.current, event.currentTarget, true);
      }}
      onPlaying={(event) => {
        void ensureAudioOutput(event.currentTarget);
        const now = performance.now();
        const bufferingStartedAt = bufferingStartedAtRef.current;
        if (!playbackStartedRef.current) {
          playbackStartedRef.current = true;
          logPerformance("media_playback_started", {
            startTimeMs: mediaLoadStartedAtRef.current,
            durationMs: Math.max(0, now - mediaLoadStartedAtRef.current),
            ...mediaTelemetryDetails(event.currentTarget),
          });
        }
        if (bufferingStartedAt !== undefined) {
          bufferingStartedAtRef.current = undefined;
          logPerformance("media_buffering_recovered", {
            startTimeMs: bufferingStartedAt,
            durationMs: Math.max(0, now - bufferingStartedAt),
            ...mediaTelemetryDetails(event.currentTarget),
          });
        }
        const id = event.currentTarget.dataset.playbackId;
        if (id) audioPlaybackController.update(id, {
          playing: true,
          loading: false,
          failed: false,
        });
        syncTrackStream(trackRef.current, event.currentTarget);
      }}
      onWaiting={(event) => {
        if (bufferingStartedAtRef.current === undefined) {
          const startedAt = performance.now();
          bufferingStartedAtRef.current = startedAt;
          logPerformance("media_buffering_started", {
            startTimeMs: startedAt,
            durationMs: 0,
            ...mediaTelemetryDetails(event.currentTarget),
          });
        }
        const id = event.currentTarget.dataset.playbackId;
        if (id) audioPlaybackController.update(id, { loading: true });
        syncTrackStream(trackRef.current, event.currentTarget, true);
      }}
      onPause={(event) => {
        const audio = event.currentTarget;
        const id = audio.dataset.playbackId;
        if (!id) return;
        mediaPlaybackCoordinator.remember(id, audio.currentTime, audio.duration);
        mediaPlaybackCoordinator.release(audio);
        audioPlaybackController.update(id, { playing: false, loading: false });
        syncTrackStream(trackRef.current, audio, true);
      }}
      onTimeUpdate={(event) => {
        const audio = event.currentTarget;
        const id = audio.dataset.playbackId;
        if (!id) return;
        audioPlaybackController.update(id, { currentTime: audio.currentTime });
        syncTrackStream(trackRef.current, audio);
        const wholeSecond = Math.floor(audio.currentTime);
        if (wholeSecond - lastRememberedSecondRef.current >= 5) {
          lastRememberedSecondRef.current = wholeSecond;
          mediaPlaybackCoordinator.remember(id, audio.currentTime, audio.duration);
        }
      }}
      onDurationChange={(event) => {
        const audio = event.currentTarget;
        const id = audio.dataset.playbackId;
        if (id && Number.isFinite(audio.duration)) {
          audioPlaybackController.update(id, { duration: audio.duration });
          syncTrackStream(trackRef.current, audio, true);
        }
      }}
      onEnded={(event) => {
        const id = event.currentTarget.dataset.playbackId;
        if (!id) return;
        syncTrackStream(trackRef.current, event.currentTarget, true);
        if (streamRef.current) {
          suspendTrackStream();
          event.currentTarget.removeAttribute("src");
        }
        mediaPlaybackCoordinator.clear(id);
        mediaPlaybackCoordinator.release(event.currentTarget);
        audioPlaybackController.update(id, { playing: false, currentTime: 0 });
        next();
      }}
      onError={(event) => {
        const audio = event.currentTarget;
        if (!audio.getAttribute("src")) return;
        logPerformance("media_playback_error", {
          durationMs: 0,
          ...mediaTelemetryDetails(audio),
        });
        const id = audio.dataset.playbackId;
        if (!id) return;
        const track = trackRef.current;
        const generation = requestGenerationRef.current;
        const recoveryKey = `${id}:${audio.currentSrc}`;
        if (streamRef.current) {
          suspendTrackStream();
          audio.removeAttribute("src");
        }
        if (
          track?.id === id && track.fileId !== undefined && track.onRecoverFile &&
          !recoveryAttemptsRef.current.has(recoveryKey)
        ) {
          recoveryAttemptsRef.current.add(recoveryKey);
          void track.onRecoverFile(track.fileId).then((recovered) => {
            if (!recovered || generation !== requestGenerationRef.current || trackRef.current?.id !== id) return;
            const refreshed = audioPlaybackController.track(id);
            if (refreshed) trackRef.current = refreshed;
            audio.removeAttribute("src");
            audio.load();
            audioPlaybackController.update(id, { failed: false, loading: false, playing: false });
          });
        }
        audioPlaybackController.update(id, {
          failed: true,
          loading: false,
          playing: false,
        });
      }}
    />
  );
}

function AudioFloatingController() {
  const playback = useAudioPlayback();
  const track = playback.track;
  const controllerRef = useRef<HTMLElement>(null);
  const boundaryRef = useRef<HTMLElement | undefined>(undefined);
  const dragRef = useRef<{
    pointerId: number;
    offsetX: number;
    offsetY: number;
    startX: number;
    startY: number;
    dragging: boolean;
  } | undefined>(undefined);
  const suppressClickRef = useRef(false);
  const [position, setPosition] = useState<FloatingPosition>();
  const [compact, setCompact] = useState(false);
  const [dragging, setDragging] = useState(false);

  const readBounds = useCallback((): FloatingBounds | undefined => {
    const controller = controllerRef.current;
    if (!controller) return undefined;
    const app = document.querySelector<HTMLElement>(".app-shell");
    const conversation = app?.querySelector<HTMLElement>(
      ".conversation, .forum-topics-view",
    );
    const conversationBounds = conversation?.getBoundingClientRect();
    const boundary = conversationBounds?.width && conversationBounds.height ? conversation : app;
    if (!boundary) return undefined;
    boundaryRef.current = boundary;
    const bounds = boundary.getBoundingClientRect();
    // Pointer/DOM bounds are screen pixels; fixed positioning uses pre-zoom CSS pixels.
    const scale = Number(getComputedStyle(document.documentElement).zoom) || 1;
    controller.style.setProperty("--audio-floating-available-width", `${Math.max(0, bounds.width / scale - 24)}px`);
    return {
      left: bounds.left / scale,
      top: bounds.top / scale,
      right: bounds.right / scale,
      bottom: bounds.bottom / scale,
    };
  }, []);

  const moveInsideConversation = useCallback((requested?: FloatingPosition) => {
    const controller = controllerRef.current;
    const bounds = readBounds();
    if (!controller || !bounds) return;
    const rect = controller.getBoundingClientRect();
    const scale = Number(getComputedStyle(document.documentElement).zoom) || 1;
    const size = { width: rect.width / scale, height: rect.height / scale };
    setPosition((current) => {
      const next = requested
        ? clampAudioFloatingPosition(requested, bounds, size)
        : current
          ? clampAudioFloatingPosition(current, bounds, size)
          : defaultAudioFloatingPosition(bounds, size);
      return current && current.x === next.x && current.y === next.y ? current : next;
    });
  }, [readBounds]);

  useLayoutEffect(() => {
    if (!track) return;
    moveInsideConversation();
  }, [compact, moveInsideConversation, track?.id]);

  useEffect(() => {
    const controller = controllerRef.current;
    readBounds();
    const boundary = boundaryRef.current;
    if (!controller || !boundary) return;
    const onResize = () => moveInsideConversation();
    const observer = new ResizeObserver(onResize);
    observer.observe(boundary);
    observer.observe(controller);
    globalThis.addEventListener("resize", onResize);
    return () => {
      observer.disconnect();
      globalThis.removeEventListener("resize", onResize);
    };
  }, [compact, moveInsideConversation, readBounds, track?.id]);

  if (!track) return null;
  const hasPrevious = audioPlaybackController.hasTrack(track.previousId);
  const hasNext = audioPlaybackController.hasTrack(track.nextId);
  const muted = playback.muted || playback.volume <= 0;
  const volume = muted ? 0 : playback.volume;
  const progress = playback.duration > 0
    ? Math.min(100, Math.max(0, playback.currentTime / playback.duration * 100)) : 0;
  const trackInfo = <AudioTrackInfo label={track.label} title={track.title} subtitle={track.subtitle} mediaType={track.mediaType}
    size={track.size} duration={playback.duration} durationHint={track.durationHint} playing={playback.playing} />;

  const beginDrag = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !position) return;
    const target = event.target;
    if (target instanceof Element && target.closest("input")) return;
    const scale = Number(getComputedStyle(document.documentElement).zoom) || 1;
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX / scale - position.x,
      offsetY: event.clientY / scale - position.y,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
    };
  };

  const drag = (event: ReactPointerEvent<HTMLElement>) => {
    const gesture = dragRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (!gesture.dragging) {
      if (Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < 4) return;
      gesture.dragging = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }
    const scale = Number(getComputedStyle(document.documentElement).zoom) || 1;
    moveInsideConversation({
      x: event.clientX / scale - gesture.offsetX,
      y: event.clientY / scale - gesture.offsetY,
    });
  };

  const finishDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const gesture = dragRef.current;
    if (gesture?.pointerId !== event.pointerId) return;
    dragRef.current = undefined;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (gesture.dragging) {
      suppressClickRef.current = true;
      globalThis.setTimeout(() => { suppressClickRef.current = false; }, 0);
    }
    setDragging(false);
  };

  const playButton = (
    <button
      className="audio-floating-play"
      type="button"
      aria-label={playback.playing ? translate("暂停") : translate("播放")}
      title={playback.playing ? translate("暂停") : translate("播放")}
      onClick={() => audioPlaybackController.toggle()}
    >
      {playback.loading
        ? <LoaderCircle className="spin" size={20} />
        : playback.failed ? <AlertCircle size={20} />
          : playback.playing ? <Pause size={20} fill="currentColor" /> : <Play size={20} fill="currentColor" />}
    </button>
  );

  const previousButton = (
    <button type="button" disabled={!hasPrevious && playback.currentTime <= 0} aria-label={translate("上一条音频")} title={translate("上一条音频")} onClick={() => audioPlaybackController.previous()}>
      <SkipBack size={17} fill="currentColor" />
    </button>
  );

  const nextButton = (
    <button type="button" disabled={!hasNext} aria-label={translate("下一条音频")} title={translate("下一条音频")} onClick={() => audioPlaybackController.next()}>
      <SkipForward size={17} fill="currentColor" />
    </button>
  );

  const volumeButton = (
    <button type="button" aria-label={muted ? translate("取消静音") : translate("静音")} title={muted ? translate("取消静音") : translate("静音")} onClick={() => audioPlaybackController.toggleMuted()}>
      {muted ? <VolumeX size={17} /> : <Volume2 size={17} />}
    </button>
  );

  return (
    <aside
      ref={controllerRef}
      className={`audio-floating-controller ${compact ? "is-compact" : ""} ${dragging ? "is-dragging" : ""}`}
      style={position ? { left: position.x, top: position.y } as CSSProperties : undefined}
      aria-label={translate("正在播放 {{value0}}", { value0: track.label })}
      onPointerDown={beginDrag}
      onPointerMove={drag}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onClickCapture={(event) => {
        if (!suppressClickRef.current) return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {compact ? (
        <div className="audio-floating-compact-controls">
          {trackInfo}
          {previousButton}
          {playButton}
          {nextButton}
          {volumeButton}
          <button type="button" aria-label={translate("展开播放器")} title={translate("展开播放器")} onClick={() => setCompact(false)}>
            <ChevronUp size={17} />
          </button>
          <button type="button" aria-label={translate("关闭播放")} title={translate("关闭播放")} onClick={() => audioPlaybackController.close()}>
            <X size={16} />
          </button>
        </div>
      ) : (
        <>
          <header>
            {trackInfo}
            {playButton}
            <div className="audio-floating-window-actions">
              <button type="button" aria-label={translate("缩小播放器")} title={translate("缩小播放器")} onClick={() => setCompact(true)}>
                <ChevronDown size={15} />
              </button>
              <button type="button" aria-label={translate("关闭播放")} title={translate("关闭播放")} onClick={() => audioPlaybackController.close()}>
                <X size={15} />
              </button>
            </div>
          </header>
          <div className="audio-floating-progress">
            <input
              className="audio-seek"
              type="range"
              min={0}
              max={playback.duration || 0}
              step={0.1}
              value={Math.min(playback.currentTime, playback.duration || 0)}
              style={{ "--audio-progress": `${progress}%` } as CSSProperties}
              aria-label={translate("播放进度")}
              disabled={playback.duration <= 0}
              onChange={(event) => audioPlaybackController.seek(Number(event.currentTarget.value))}
            />
          </div>
          <footer>
            <span className="audio-time"><span>{formatPlaybackTime(playback.currentTime)}</span> / {formatPlaybackTime(playback.duration)}</span>
            <div className="audio-floating-transport">
              {previousButton}
              {nextButton}
            </div>
            <div className="audio-floating-utilities">
              <button className="playback-rate" type="button" aria-label={translate("播放速度 {{value0}} 倍", { value0: playback.playbackRate })} title={translate("切换播放速度")} onClick={() => audioPlaybackController.cyclePlaybackRate()}>
                {playback.playbackRate}x
              </button>
              <div className="audio-inline-volume audio-volume-control">
                {volumeButton}
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={volume}
                  style={{ "--audio-progress": `${volume * 100}%` } as CSSProperties}
                  aria-label={translate("音量")}
                  onChange={(event) => audioPlaybackController.setVolume(Number(event.currentTarget.value))}
                />
                <span className="audio-volume-value" aria-hidden="true">{Math.round(volume * 100)}%</span>
              </div>
              {track.onCancelDownload ? (
                <button type="button" aria-label={translate("取消下载 {{value0}}", { value0: track.label })} title={translate("取消下载")} onClick={track.onCancelDownload}>
                  <span className="audio-floating-transfer">
                    <MediaProgressRing progress={track.downloadProgress} size={22} />
                    <X size={11} />
                  </span>
                </button>
              ) : (
                <button type="button" disabled={!track.onDownload} aria-label={translate("下载 {{value0}}", { value0: track.label })} title={translate("下载音频")} onClick={track.onDownload}>
                  <Download size={16} />
                </button>
              )}
            </div>
          </footer>
        </>
      )}
    </aside>
  );
}

export function AudioPlaybackHost() {
  return (
    <>
      <PersistentAudioEngine />
      <AudioFloatingController />
    </>
  );
}
