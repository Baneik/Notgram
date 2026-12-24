import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type VideoHTMLAttributes } from "react";
import { useCachedEmojiSource } from "../hooks/useCachedEmojiSource";
import { useElementVisibility } from "../hooks/useElementVisibility";
import { invalidateLocalAsset } from "../media/localAssetCache";
import { forgetMediaPreview, hasMediaPreview, mediaPreviewGeneration, rememberMediaPreview } from "../media/mediaPreviewCache";
import { CachedMediaPreview } from "./CachedMediaPreview";

interface AutoplayVideoProps extends Omit<VideoHTMLAttributes<HTMLVideoElement>, "autoPlay"> {
  autoplay: boolean;
  webmSticker?: boolean;
  onReady?: () => void;
}

/** Keeps already-mounted animation media in sync when motion preferences change. */
export function AutoplayVideo({ autoplay, webmSticker = false, onReady, ...props }: AutoplayVideoProps) {
  const [readySource, setReadySource] = useState<string>();
  const previewGeneration = useMemo(() => mediaPreviewGeneration(), [props.src]);
  const videoElementRef = useRef<HTMLVideoElement | null>(null);
  const failedVideoRef = useRef<HTMLVideoElement | null>(null);
  const [visibilityRef, visible] = useElementVisibility<HTMLVideoElement>();
  // Keep previews keyed by the original source across object URL evictions.
  const playbackSource = useCachedEmojiSource(props.src, webmSticker && "webm", visible);
  const shouldPlay = autoplay && visible;
  useLayoutEffect(() => { setReadySource(undefined); }, [props.src]);
  const setVideoRef = useCallback((video: HTMLVideoElement | null) => {
    videoElementRef.current = video;
    const stopObserving = visibilityRef(video);
    return () => {
      if (webmSticker && props.src && video && !video.error && failedVideoRef.current !== video) {
        rememberMediaPreview(props.src, video, previewGeneration, { replace: true });
      }
      if (videoElementRef.current === video) videoElementRef.current = null;
      stopObserving?.();
      video?.pause();
    };
  }, [previewGeneration, props.src, webmSticker, visibilityRef]);

  useEffect(() => {
    const video = videoElementRef.current;
    if (!video || !playbackSource) return;
    if (shouldPlay) {
      void video.play().catch(() => undefined);
    } else {
      video.pause();
    }
  }, [playbackSource, shouldPlay]);

  return <>
    {webmSticker && props.src && readySource !== props.src && hasMediaPreview(props.src) &&
      <CachedMediaPreview key={`preview:${props.src}`} source={props.src} onReady={onReady} />}
    <video
      key={props.src}
      ref={setVideoRef}
      {...props}
      src={playbackSource}
      autoPlay={shouldPlay}
      data-motion-autoplay={shouldPlay ? "true" : "false"}
      onLoadedData={event => {
        failedVideoRef.current = null;
        if (webmSticker && props.src) rememberMediaPreview(props.src, event.currentTarget, previewGeneration);
        setReadySource(props.src);
        onReady?.();
        props.onLoadedData?.(event);
      }}
      onError={event => {
        failedVideoRef.current = event.currentTarget;
        if (webmSticker && props.src) {
          forgetMediaPreview(props.src);
          if (playbackSource) invalidateLocalAsset(props.src, playbackSource);
        }
        setReadySource(undefined);
        props.onError?.(event);
      }}
    />
  </>;
}
