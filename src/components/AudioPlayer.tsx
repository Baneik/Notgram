import { translate } from "../i18n";
import {
  AlertCircle,
  Download,
  LoaderCircle,
  Pause,
  Play,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useMemo } from "react";
import {
  audioPlaybackController,
  type AudioTrackDescriptor,
  useAudioPlayback,
} from "../media/audioPlayback";
import { formatPlaybackTime } from "../media/mediaPlayback";
import { MediaProgressRing } from "./MediaProgressRing";
import { AudioTrackInfo } from "./AudioTrackInfo";
import { VoiceWaveform } from "./VoiceWaveform";
import { useStableVisibility } from "../hooks/useStableVisibility";

interface AudioPlayerProps {
  source?: string;
  playbackId: string;
  label: string;
  title?: string;
  displayLabel?: ReactNode;
  subtitle?: string;
  mediaType?: "audio" | "voice";
  waveform?: string;
  voiceMessageMeta?: ReactNode;
  fileId?: number;
  size?: number;
  mimeType?: string;
  durationHint?: number;
  previousPlaybackId?: string;
  nextPlaybackId?: string;
  downloadProgress?: number;
  onRequestStream: (fileId: number, size: number, mimeType?: string) => Promise<string | undefined>;
  onRecoverFile?: (fileId: number) => Promise<boolean>;
  onSuspendStream?: AudioTrackDescriptor["onSuspendStream"];
  onDownload?: () => void;
  onCancelDownload?: () => void;
}

export function AudioPlayer({
  source,
  playbackId,
  label,
  title,
  displayLabel,
  subtitle,
  mediaType = "audio",
  waveform,
  voiceMessageMeta,
  fileId,
  size,
  mimeType,
  durationHint,
  previousPlaybackId,
  nextPlaybackId,
  downloadProgress,
  onRequestStream,
  onRecoverFile,
  onSuspendStream,
  onDownload,
  onCancelDownload,
}: AudioPlayerProps) {
  const playback = useAudioPlayback();
  const track = useMemo<AudioTrackDescriptor>(() => ({
    id: playbackId,
    label,
    title,
    subtitle,
    mediaType,
    source,
    fileId,
    size,
    mimeType,
    durationHint,
    previousId: previousPlaybackId,
    nextId: nextPlaybackId,
    downloadProgress,
    onRequestStream,
    onRecoverFile,
    onSuspendStream,
    onDownload,
    onCancelDownload,
  }), [
    downloadProgress,
    durationHint,
    fileId,
    label,
    title,
    subtitle,
    mediaType,
    mimeType,
    nextPlaybackId,
    onCancelDownload,
    onDownload,
    onRecoverFile,
    onRequestStream,
    onSuspendStream,
    playbackId,
    previousPlaybackId,
    size,
    source,
  ]);

  useEffect(() => audioPlaybackController.registerTrack(track), [track]);

  const active = playback.track?.id === playbackId;
  const playing = active && playback.playing;
  const loading = active && playback.loading;
  const showLoading = useStableVisibility(loading, { minimumVisible: 220 });
  const failed = active && playback.failed;
  const currentTime = active ? playback.currentTime : 0;
  const duration = active ? playback.duration : durationHint ?? 0;
  const playbackRate = active ? playback.playbackRate : 1;
  const muted = playback.muted || playback.volume <= 0;
  const canPlay = Boolean(source || (fileId !== undefined && size && size > 0));
  const playbackLabel = canPlay
    ? playing ? translate("暂停 {{value0}}", { value0: label }) : translate("播放 {{value0}}", { value0: label })
    : translate("{{value0}} 暂不可播放", { value0: label });
  const progress = duration > 0 ? Math.min(100, Math.max(0, currentTime / duration * 100)) : 0;
  const volume = muted ? 0 : playback.volume;

  const playButton = (
    <button className="audio-play" type="button" aria-label={playbackLabel}
      title={canPlay ? playing ? translate("暂停") : translate("播放") : translate("音频文件暂不可用")}
      disabled={!canPlay} onClick={() => audioPlaybackController.toggle(track)}>
      {showLoading
        ? <LoaderCircle className="spin" size={18} />
        : failed || !canPlay ? <AlertCircle size={18} />
          : playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
    </button>
  );
  const rateButton = (
    <button className="playback-rate" type="button"
      aria-label={translate("播放速度 {{value0}} 倍", { value0: playbackRate })}
      title={translate("切换播放速度")} disabled={!active}
      onClick={() => audioPlaybackController.cyclePlaybackRate()}>
      {playbackRate}x
    </button>
  );
  const downloadButton = onCancelDownload ? (
    <button className="audio-download" type="button" aria-label={translate("取消下载 {{value0}}", { value0: label })} title={translate("取消下载")} onClick={onCancelDownload}>
      <span className="audio-transfer-indicator" role="progressbar" aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={Math.round((downloadProgress ?? 0) * 100)}>
        <MediaProgressRing progress={downloadProgress} size={22} />
        <X className="audio-transfer-cancel" size={12} />
      </span>
    </button>
  ) : onDownload ? (
    <button className="audio-download" type="button" aria-label={translate("下载 {{value0}}", { value0: label })} title={translate("下载音频")} onClick={onDownload}>
      <Download size={15} />
    </button>
  ) : null;

  if (mediaType === "voice") {
    return (
      <div className={`audio-player voice-player ${active ? "is-active" : ""} ${playing ? "is-playing" : ""}`} role="group" aria-label={label}>
        {playButton}
        <VoiceWaveform waveform={waveform} currentTime={currentTime} duration={duration}
          disabled={!active || duration <= 0} onSeek={time => audioPlaybackController.seek(time)} />
        {downloadButton}
        <div className="voice-player-meta">
          <span className="voice-time">{formatPlaybackTime(active ? Math.max(0, duration - currentTime) : duration)}</span>
          {active && rateButton}
          {voiceMessageMeta}
        </div>
      </div>
    );
  }

  return (
    <div className={`audio-player ${active ? "is-active" : ""} ${playing ? "is-playing" : ""}`} role="group" aria-label={label}>
      <AudioTrackInfo label={label} title={title} subtitle={subtitle} displayTitle={displayLabel}
        size={size} duration={duration} durationHint={durationHint} playing={playing} />
      {playButton}
      <div className="audio-player-controls">
        <input
          className="audio-seek"
          type="range"
          min={0}
          max={duration || 0}
          step={0.1}
          value={Math.min(currentTime, duration || 0)}
          style={{ "--audio-progress": `${progress}%` } as CSSProperties}
          aria-label={translate("播放进度")}
          disabled={!active || duration <= 0}
          onChange={(event) => audioPlaybackController.seek(Number(event.currentTarget.value))}
        />
        <div className="audio-player-details">
          <span className="audio-time"><span>{formatPlaybackTime(currentTime)}</span> / {formatPlaybackTime(duration)}</span>
          <div className="audio-player-actions">
            {rateButton}
            <div className="audio-inline-volume">
              <button
                type="button"
                aria-label={muted ? translate("取消静音") : translate("静音")}
                title={muted ? translate("取消静音") : translate("静音")}
                disabled={!active}
                onClick={() => audioPlaybackController.toggleMuted()}
              >
                {muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={volume}
                style={{ "--audio-progress": `${volume * 100}%` } as CSSProperties}
                aria-label={translate("音量")}
                disabled={!active}
                onChange={(event) => audioPlaybackController.setVolume(Number(event.currentTarget.value))}
              />
              <span className="audio-volume-value" aria-hidden="true">{Math.round(volume * 100)}%</span>
            </div>
            {downloadButton}
          </div>
        </div>
      </div>
    </div>
  );
}
