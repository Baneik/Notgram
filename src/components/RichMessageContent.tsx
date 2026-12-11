import { translate } from "../i18n";
import { Download, Image as ImageIcon, LoaderCircle, MapPin, X } from "lucide-react";
import {
  createElement,
  Fragment,
  lazy,
  Suspense,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import type {
  MessageRichBlock,
  MessageRichCaption,
  MessageRichMedia,
  MessageRichTableCell,
  MessageRichTextRun,
} from "../telegram/types";
import { AudioPlayer } from "./AudioPlayer";
import { localMediaSource } from "../media/localMediaSource";
import { VideoPreview } from "./VideoPreview";
import { handleExternalLinkClick, safeExternalHref as safeHref } from "../utils/externalLinks";
import { MediaProgressRing } from "./MediaProgressRing";
import { highlightedText } from "../utils/textHighlight";
import { autoplayAllowed } from "../utils/motionPreference";
import { usePreferencesStore } from "../store/preferencesStore";
import { AutoplayVideo } from "./AutoplayVideo";
import { StableImage } from "./StableImage";
import { MediaSpoiler, TextSpoiler, TextSpoilerGroup } from "./Spoiler";
import { CollapsibleBlockQuote, type CollapseQuoteHandler, type ExpandQuoteHandler } from "./CollapsibleBlockQuote";
import { MessagePreformatted } from "./MessagePreformatted";
import { fitMediaLayout } from "../utils/mediaLayout";
import { shouldAutoDownload, type AutoDownloadPolicy } from "../media/autoDownload";
import { useVisibleFile } from "../hooks/useVisibleFile";
import { FILE_PREVIEW_PRIORITY } from "../telegram/fileDownloadQueue";
import { MEDIA_PREFETCH_ROOT_MARGIN, MESSAGE_SCROLL_ROOT_SELECTOR } from "../utils/mediaPrefetch";

interface RichMessageContentProps {
  blocks: MessageRichBlock[];
  isRtl: boolean;
  isFull: boolean;
  messageId: string;
  highlightQuery?: string;
  autoDownloadPolicy: AutoDownloadPolicy;
  canSavePhoto: boolean;
  onDownload: (fileId: number, fileName: string) => Promise<void>;
  onCancelDownload: (fileId: number) => Promise<void>;
  onRecoverFile: (fileId: number, priority?: number) => Promise<boolean>;
  onStream: (fileId: number, size: number, mimeType?: string) => Promise<string | undefined>;
  onSuspendStream: (fileId: number) => Promise<void>;
  onSearchHashtag?: (hashtag: string) => void;
  onCollapseQuote?: CollapseQuoteHandler;
  onExpandQuote?: ExpandQuoteHandler;
}

interface RenderContext extends Omit<RichMessageContentProps, "blocks" | "isRtl" | "isFull"> {
  scope: string;
}

const scopedAnchor = (context: RenderContext, kind: "anchor" | "reference", name: string) =>
  `${context.scope}-${kind}-${encodeURIComponent(name || "top")}`;

const relativeDateTime = (unixTime: number) => {
  const seconds = unixTime - Date.now() / 1_000;
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
    ["second", 1],
  ];
  const [unit, size] = units.find(([, unitSize]) => Math.abs(seconds) >= unitSize) ?? units.at(-1)!;
  return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(
    Math.round(seconds / size),
    unit,
  );
};

const absoluteDateTime = (run: MessageRichTextRun) => {
  const details = run.dateTime;
  if (!details) return run.text;
  const options: Intl.DateTimeFormatOptions = {};
  if (details.datePrecision === "short") {
    Object.assign(options, { year: "numeric", month: "2-digit", day: "2-digit" });
  } else if (details.datePrecision === "long") {
    Object.assign(options, { year: "numeric", month: "long", day: "numeric" });
  }
  if (details.timePrecision === "short") {
    Object.assign(options, { hour: "2-digit", minute: "2-digit" });
  } else if (details.timePrecision === "long") {
    Object.assign(options, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
  if (details.showDayOfWeek) options.weekday = "short";
  return Object.keys(options).length > 0
    ? new Intl.DateTimeFormat(undefined, options).format(new Date(details.unixTime * 1_000))
    : run.text;
};

const richDateTimeText = (run: MessageRichTextRun) => {
  if (!run.dateTime || run.dateTime.mode === "original") return run.text;
  if (run.dateTime.mode === "relative") return relativeDateTime(run.dateTime.unixTime);
  return absoluteDateTime(run);
};

const RichMathExpression = lazy(() => import("./RichMathExpression"));

const MathExpression = ({ expression, displayMode }: { expression: string; displayMode: boolean }) => {
  const className = displayMode ? "rich-math-block" : "rich-math-inline";
  return (
    <Suspense fallback={<span className={className} data-expression={expression} data-message-layout-pending>{expression}</span>}>
      <RichMathExpression expression={expression} displayMode={displayMode} />
    </Suspense>
  );
};

const renderRun = (run: MessageRichTextRun, key: string, context: RenderContext) => {
  let node: ReactNode = run.mathematicalExpression
    ? <MathExpression expression={run.mathematicalExpression} displayMode={false} />
    : highlightedText(richDateTimeText(run), context.highlightQuery);
  if (run.code) node = <code>{node}</code>;
  if (run.bold) node = <strong>{node}</strong>;
  if (run.italic) node = <em>{node}</em>;
  if (run.underline) node = <u>{node}</u>;
  if (run.strikethrough) node = <del>{node}</del>;
  if (run.spoiler) node = <TextSpoiler spoilerId={key}>{node}</TextSpoiler>;
  if (run.subscript) node = <sub>{node}</sub>;
  if (run.superscript) node = <sup>{node}</sup>;
  if (run.marked) node = <mark>{node}</mark>;
  if (run.dateTime) {
    node = <time dateTime={new Date(run.dateTime.unixTime * 1_000).toISOString()}>{node}</time>;
  }
  if (run.customEmojiId) {
    node = (
      <span className="rich-custom-emoji" data-custom-emoji-id={run.customEmojiId} title={run.text}>
        {node}
      </span>
    );
  }
  if (run.semantic === "hashtag") {
    const hashtag = run.text.startsWith("#") ? run.text : `#${run.text}`;
    node = (
      <a
        className="message-hashtag"
        data-rich-semantic="hashtag"
        href={`#search-${encodeURIComponent(hashtag.slice(1))}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          context.onSearchHashtag?.(hashtag);
        }}
      >
        {node}
      </a>
    );
  } else if (run.semantic) {
    node = <span data-rich-semantic={run.semantic}>{node}</span>;
  }

  const href = run.semantic === "hashtag" ? undefined : safeHref(run.href);
  if (href) {
    node = (
      <a href={href} target="_blank" rel="noreferrer" onClick={handleExternalLinkClick}>
        {node}
      </a>
    );
  } else if (run.linkTarget) {
    node = (
      <a href={`#${scopedAnchor(context, run.linkTarget.kind, run.linkTarget.name)}`}>
        {node}
      </a>
    );
  }
  if (run.anchor) {
    node = <span id={scopedAnchor(context, run.anchor.kind, run.anchor.name)}>{node}</span>;
  }
  return <Fragment key={key}>{node}</Fragment>;
};

const renderRuns = (runs: MessageRichTextRun[], key: string, context: RenderContext) =>
  runs.map((run, index) => renderRun(run, `${key}:run:${index}`, context));

const Caption = ({ caption, context, captionKey }: {
  caption?: MessageRichCaption;
  context: RenderContext;
  captionKey: string;
}) => caption ? (
  <figcaption>
    {renderRuns(caption.text, `${captionKey}:text`, context)}
    {caption.credit && caption.credit.length > 0 && (
      <cite>{renderRuns(caption.credit, `${captionKey}:credit`, context)}</cite>
    )}
  </figcaption>
) : null;

function RichMediaBlock({ media, context, blockKey }: {
  media: MessageRichMedia;
  context: RenderContext;
  blockKey: string;
}) {
  const [failedSource, setFailedSource] = useState<string>();
  const attemptedRecoveryRef = useRef(new Set<string>());
  const isPhoto = media.mediaType === "photo";
  const automaticPhotoId = isPhoto && shouldAutoDownload({ ...media, kind: "media", caption: undefined }, context.autoDownloadPolicy, true)
    ? media.fileId
    : undefined;
  const photoThumbnailId = isPhoto && !media.localPath && !media.thumbnailPath && media.thumbnailCanDownload === true
    ? media.thumbnailFileId
    : undefined;
  const visiblePhotoId = automaticPhotoId ?? photoThumbnailId;
  const visualRef = useVisibleFile<HTMLDivElement>(
    visiblePhotoId,
    visiblePhotoId !== undefined,
    automaticPhotoId === undefined ? FILE_PREVIEW_PRIORITY : 18,
    MEDIA_PREFETCH_ROOT_MARGIN,
    false,
    MESSAGE_SCROLL_ROOT_SELECTOR,
  );
  const autoplay = usePreferencesStore((state) => autoplayAllowed(
    media.autoplay,
    state,
  ));
  const source = localMediaSource(media.localPath);
  const localPoster = localMediaSource(media.thumbnailPath);
  const poster = localPoster ?? media.previewDataUrl;
  const fileIdForSource = (candidate: string | undefined) => candidate === poster
    ? media.thumbnailFileId ?? media.fileId
    : media.fileId;
  const usableSource = source && failedSource !== source ? source : undefined;
  const usablePoster = poster && failedSource !== poster ? poster : undefined;
  const markSourceFailed = (failed: string | undefined, fileId?: number) => {
    if (!failed) return;
    setFailedSource(failed);
    if (fileId === undefined || attemptedRecoveryRef.current.has(failed)) return;
    attemptedRecoveryRef.current.add(failed);
    void context.onRecoverFile(fileId, 32).then((recovered) => {
      if (recovered) setFailedSource(undefined);
    });
  };
  const canDownload = media.fileId !== undefined && media.canDownload !== false && !media.isDownloaded;
  const hasDeclaredSize = Number.isFinite(media.width) && Number.isFinite(media.height) &&
    (media.width ?? 0) > 0 && (media.height ?? 0) > 0;
  const visualLayout = media.mediaType === "photo" || media.mediaType === "video" || media.mediaType === "animation"
    ? fitMediaLayout(media.mediaType,
        hasDeclaredSize ? media.width : media.mediaType === "video" ? 16 : 4,
        hasDeclaredSize ? media.height : media.mediaType === "video" ? 9 : 3,
        { hasReadableText: true })
    : undefined;
  const style = visualLayout
    ? { "--rich-media-ratio": visualLayout.aspectRatio, "--rich-media-width": `${visualLayout.width}px` } as CSSProperties
    : undefined;
  const requestDownload = canDownload && (!isPhoto || context.canSavePhoto)
    ? () => void context.onDownload(media.fileId!, media.fileName)
    : undefined;
  const downloadLabel = translate("下载 {{value0}}", { value0: media.fileName });
  const transferProgress = media.isDownloading ? (
    <span
      className="media-progress"
      role="progressbar"
      aria-label={downloadLabel}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round((media.progress ?? 0) * 100)}
    >
      {media.fileId !== undefined ? (
        <button
          type="button"
          aria-label={translate("取消下载 {{value0}}", { value0: media.fileName })}
          title={translate("取消下载")}
          onClick={() => void context.onCancelDownload(media.fileId!)}
        >
          <MediaProgressRing progress={media.progress} size={30} />
          <X className="media-progress-cancel" size={14} strokeWidth={2.2} />
        </button>
      ) : (
        <span><MediaProgressRing progress={media.progress} /></span>
      )}
    </span>
  ) : undefined;

  let content: ReactNode;
  if (media.mediaType === "audio" || media.mediaType === "voice") {
    content = (
      <AudioPlayer
        source={usableSource}
        playbackId={`${context.messageId}:${blockKey}`}
        label={media.fileName}
        title={media.title}
        displayLabel={media.title}
        subtitle={media.performer || (media.mediaType === "voice" ? media.sizeLabel : undefined)}
        mediaType={media.mediaType}
        waveform={media.waveform}
        fileId={media.fileId}
        size={media.size}
        mimeType={media.mimeType}
        durationHint={media.duration}
        downloadProgress={media.progress}
        onRequestStream={context.onStream}
        onRecoverFile={media.fileId !== undefined
          ? () => context.onRecoverFile(media.fileId!, 32)
          : undefined}
        onSuspendStream={media.fileId !== undefined
          ? () => { void context.onSuspendStream(media.fileId!); }
          : undefined}
        onDownload={requestDownload}
        onCancelDownload={media.isDownloading && media.fileId !== undefined
          ? () => void context.onCancelDownload(media.fileId!)
          : undefined}
      />
    );
  } else if (media.mediaType === "video") {
    content = (
      <VideoPreview
        source={usableSource}
        poster={usablePoster ?? media.previewDataUrl}
        onPosterError={localPoster && usablePoster === localPoster
          ? () => markSourceFailed(localPoster, media.thumbnailFileId) : undefined}
        playbackId={`${context.messageId}:${blockKey}`}
        label={media.fileName}
        fileId={media.fileId}
        size={media.size}
        mimeType={media.mimeType}
        duration={media.duration}
        onRecoverFile={context.onRecoverFile}
        mediaWidth={media.width}
        mediaHeight={media.height}
        canDownload={canDownload}
        onDownload={requestDownload}
        onRequestStream={context.onStream}
        onSuspendStream={context.onSuspendStream}
      />
    );
  } else if (usableSource || usablePoster) {
    const mediaSource = usableSource ?? usablePoster;
    content = media.mediaType === "animation" && /^video\//i.test(media.mimeType ?? "")
      ? <AutoplayVideo
        src={mediaSource}
        poster={usablePoster}
        autoplay={autoplay}
        loop={media.loop}
        muted
        playsInline
        onError={() => markSourceFailed(mediaSource, fileIdForSource(mediaSource))}
      />
      : <StableImage
        retainWhileLoading
        src={mediaSource}
        alt={media.fileName}
        loading="lazy"
        onError={() => markSourceFailed(mediaSource, fileIdForSource(mediaSource))}
      />;
  } else {
    content = (
      <button
        className="rich-media-placeholder"
        type="button"
        onClick={requestDownload}
        disabled={!requestDownload || media.isDownloading}
        aria-label={requestDownload ? downloadLabel : media.fileName}
      >
        {media.isDownloading
          ? <MediaProgressRing progress={media.progress} size={28} />
          : requestDownload ? <Download size={24} /> : <ImageIcon size={24} />}
        <span>{media.fileName}</span>
        {media.sizeLabel && <small>{media.sizeLabel}</small>}
      </button>
    );
  }

  const mediaHref = safeHref(media.url);
  const hasPhotoPreview = isPhoto && !usableSource && Boolean(usablePoster);
  const mediaNode = mediaHref && (!isPhoto || usableSource || usablePoster)
    ? <a className="rich-media-link" href={mediaHref} target="_blank" rel="noreferrer" onClick={handleExternalLinkClick}>{content}</a>
    : content;
  return (
    <figure className={`rich-media-block rich-media-${media.mediaType} ${visualLayout ? "has-media-frame" : ""}`} style={style}>
      <div className="rich-media-visual" ref={visualRef}>
        <MediaSpoiler
          active={media.hasSpoiler}
          resetKey={`${context.messageId}:${blockKey}`}
          concealedOverlay={transferProgress}
        >
          {visualLayout ? (
            <div className="rich-media-content">
              {mediaNode}
              {hasPhotoPreview && (transferProgress ?? (requestDownload && (
                <button className="media-download" type="button" aria-label={downloadLabel} title={downloadLabel} onClick={requestDownload}>
                  <Download size={24} />
                </button>
              )))}
            </div>
          ) : mediaNode}
        </MediaSpoiler>
      </div>
      <Caption caption={media.caption} context={context} captionKey={`${blockKey}:caption`} />
    </figure>
  );
}

const renderCell = (cell: MessageRichTableCell, key: string, context: RenderContext) => {
  const props = {
    colSpan: cell.colspan,
    rowSpan: cell.rowspan,
    className: cell.visible ? undefined : "rich-table-cell-hidden",
    style: { textAlign: cell.align, verticalAlign: cell.valign } as CSSProperties,
  };
  return cell.header
    ? <th key={key} {...props}>{renderRuns(cell.text, key, context)}</th>
    : <td key={key} {...props}>{renderRuns(cell.text, key, context)}</td>;
};

const renderBlocks = (blocks: MessageRichBlock[], parentKey: string, context: RenderContext): ReactNode =>
  blocks.map((block, index) => {
    const key = `${parentKey}:block:${index}`;
    switch (block.kind) {
      case "heading":
        return createElement(`h${block.level}`, { key }, renderRuns(block.text, key, context));
      case "paragraph":
        return <p key={key}>{renderRuns(block.text, key, context)}</p>;
      case "preformatted":
        return <MessagePreformatted key={key} text={block.text.map((run) => run.text).join("")} language={block.language}>
          {renderRuns(block.text, key, context)}
        </MessagePreformatted>;
      case "footer":
        return <footer key={key}>{renderRuns(block.text, key, context)}</footer>;
      case "thinking":
        return (
          <p key={key} className="rich-thinking">
            <LoaderCircle className="spin" size={15} />
            {renderRuns(block.text, key, context)}
          </p>
        );
      case "mathematicalExpression":
        return <MathExpression key={key} expression={block.expression} displayMode />;
      case "anchor":
        return <span key={key} id={scopedAnchor(context, "anchor", block.name)} />;
      case "list": {
        const List = block.ordered ? "ol" : "ul";
        const listType = block.ordered ? block.items.find((item) => item.type)?.type : undefined;
        const checklist = block.items.some(({ hasCheckbox }) => hasCheckbox);
        return (
          <List key={key} type={listType} className={checklist ? "rich-checklist" : undefined}>
            {block.items.map((item, itemIndex) => (
              <li
                key={`${key}:item:${itemIndex}`}
                value={block.ordered ? item.value : undefined}
                className={item.label ? "has-rich-list-label" : undefined}
              >
                {item.label && <span className="rich-list-label">{item.label}</span>}
                {item.hasCheckbox && <input type="checkbox" checked={item.checked} readOnly tabIndex={-1} />}
                <div className="rich-list-item-content">
                  {renderBlocks(item.blocks, `${key}:item:${itemIndex}`, context)}
                </div>
              </li>
            ))}
          </List>
        );
      }
      case "quote":
        return (
          <CollapsibleBlockQuote
            key={key}
            as="blockquote"
            resetKey={`${context.messageId}:${key}`}
            className={block.pull ? "rich-pull-quote" : undefined}
            onCollapse={context.onCollapseQuote}
            onExpand={context.onExpandQuote}
          >
            {renderBlocks(block.blocks, key, context)}
            {block.credit && block.credit.length > 0 && (
              <cite>{renderRuns(block.credit, `${key}:credit`, context)}</cite>
            )}
          </CollapsibleBlockQuote>
        );
      case "details":
        return (
          <details key={key} open={block.open}>
            <summary>{renderRuns(block.summary, `${key}:summary`, context)}</summary>
            {renderBlocks(block.blocks, key, context)}
          </details>
        );
      case "table":
        return (
          <table
            key={key}
            className={`${block.bordered ? "is-bordered" : ""} ${block.striped ? "is-striped" : ""}`.trim()}
          >
            {block.caption && block.caption.length > 0 && (
              <caption>{renderRuns(block.caption, `${key}:caption`, context)}</caption>
            )}
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={`${key}:row:${rowIndex}`}>
                  {row.map((cell, cellIndex) => renderCell(cell, `${key}:row:${rowIndex}:cell:${cellIndex}`, context))}
                </tr>
              ))}
            </tbody>
          </table>
        );
      case "media":
        return <RichMediaBlock key={key} media={block.media} context={context} blockKey={key} />;
      case "collection":
        return (
          <figure key={key} className={`rich-collection rich-${block.layout}`}>
            <div className="rich-collection-items">{renderBlocks(block.blocks, key, context)}</div>
            <Caption caption={block.caption} context={context} captionKey={`${key}:caption`} />
          </figure>
        );
      case "map": {
        const href = `https://www.openstreetmap.org/?mlat=${block.latitude}&mlon=${block.longitude}#map=${block.zoom}/${block.latitude}/${block.longitude}`;
        return (
          <figure key={key} className="rich-map-block">
            <a href={href} target="_blank" rel="noreferrer" onClick={handleExternalLinkClick}>
              <MapPin size={24} />
              <span>{block.latitude.toFixed(5)}, {block.longitude.toFixed(5)}</span>
            </a>
            <Caption caption={block.caption} context={context} captionKey={`${key}:caption`} />
          </figure>
        );
      }
      case "divider":
        return <hr key={key} />;
    }
  });

export function RichMessageContent({
  blocks,
  isRtl,
  isFull,
  messageId,
  highlightQuery,
  autoDownloadPolicy,
  canSavePhoto,
  onDownload,
  onCancelDownload,
  onRecoverFile,
  onStream,
  onSuspendStream,
  onSearchHashtag,
  onCollapseQuote,
  onExpandQuote,
}: RichMessageContentProps) {
  const leadingBlock = blocks[0];
  const hasPhotoCaption = blocks.length > 1 && leadingBlock?.kind === "media" && leadingBlock.media.mediaType === "photo" &&
    blocks.slice(1).every(block => block.kind === "paragraph" || block.kind === "table" ||
      block.kind === "footer" || (block.kind === "quote" && block.blocks.every(child => child.kind === "paragraph")));
  const context: RenderContext = {
    messageId,
    highlightQuery,
    autoDownloadPolicy,
    canSavePhoto,
    scope: `rich-message-${encodeURIComponent(messageId)}`,
    onDownload,
    onCancelDownload,
    onRecoverFile,
    onStream,
    onSuspendStream,
    onSearchHashtag,
    onCollapseQuote,
    onExpandQuote,
  };
  return (
    <TextSpoilerGroup
      id={scopedAnchor(context, "anchor", "")}
      className={`message-rich-text rich-message-content${hasPhotoCaption ? " has-photo-caption" : ""}`}
      data-rich-text="rich-message"
      data-rich-message-full={isFull ? "true" : "false"}
      dir={isRtl ? "rtl" : "auto"}
      resetKey={`${messageId}:${isFull}`}
    >
      {renderBlocks(blocks, "rich-message", context)}
      {!isFull && (
        <span className="rich-streaming-indicator" role="status" aria-label={translate("正在接收消息")}>
          <span />
        </span>
      )}
    </TextSpoilerGroup>
  );
}
