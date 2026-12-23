import { translate } from "../i18n";
import { useStickerSetRefresh } from "../hooks/useStickerSetRefresh";
import { Clock3, Images, LoaderCircle, Search, Sticker, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEventHandler,
  type HTMLAttributes,
} from "react";
import { useTelegramStore } from "../store/telegramStore";
import { autoplayAllowed } from "../utils/motionPreference";
import { usePreferencesStore } from "../store/preferencesStore";
import type {
  EmojiPickerAsset,
  EmojiPickerCatalog,
  MessageReplyQuote,
  StickerSet,
} from "../telegram/types";
import { EmojiAssetVisual } from "./EmojiAssetVisual";
import { MotionSelectionIndicator } from "./MotionSelectionIndicator";
import { useContentMotion } from "../hooks/useContentMotion";
import { useStickerExport } from "./StickerExportMenu";

type PickerTab = "emoji" | "sticker" | "animation";

interface EmojiPickerProps {
  chatId: string;
  discussionThreadId?: string;
  replyToMessageId?: string;
  replyQuote?: MessageReplyQuote;
  disableNotification?: boolean;
  onEmoji: (emoji: string) => void;
  onAssetSent: () => void;
  onBeforeAssetSend?: () => void;
  onClose: (restoreFocus?: boolean) => void;
  onRequestComposerFocus: () => void;
  onCaptureComposerFocus: () => () => void;
  onPointerEnter?: PointerEventHandler<HTMLElement>;
  onPointerLeave?: PointerEventHandler<HTMLElement>;
}

const RECENT_EMOJI_KEY = "notgram.recent-emojis";
const RECENT_STICKERS = "recent";

const emojiGroups = [
  {
    id: "faces",
    get title() { return translate("表情与人物"); },
    emojis: "😀 😃 😄 😁 😆 😅 😂 🤣 😊 😇 🙂 🙃 😉 😌 😍 🥰 😘 😗 😙 😚 😋 😛 😝 😜 🤪 🤨 🧐 🤓 😎 🥸 🤩 🥳 😏 😒 😞 😔 😟 😕 🙁 ☹️ 😣 😖 😫 😩 🥺 😢 😭 😤 😠 😡 🤬 🤯 😳 🥵 🥶 😱 😨 😰 😥 😓 🤗 🤔 🫣 🤭 🫢 🫡 🤫 🫠 🤥 😶 🫥 😐 🫤 😑 😬 🙄 😯 😦 😧 😮 😲 🥱 😴 🤤 😪 😵 🤐 🤢 🤮 🤧 😷 🤒 🤕".split(" "),
  },
  {
    id: "gestures",
    get title() { return translate("手势与身体"); },
    emojis: "👋 🤚 🖐️ ✋ 🖖 🫱 🫲 🫳 🫴 👌 🤌 🤏 ✌️ 🤞 🫰 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 🫵 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 🫶 👐 🤲 🤝 🙏 ✍️ 💅 🤳 💪 🦾 🦿 🦵 🦶 👂 👃 🧠 🫀 🫁 🦷 👀 👁️ 👅 👄".split(" "),
  },
  {
    id: "animals",
    get title() { return translate("动物与自然"); },
    emojis: "🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐻‍❄️ 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐒 🐔 🐧 🐦 🐤 🦆 🦅 🦉 🦇 🐺 🐗 🐴 🦄 🐝 🪲 🦋 🐌 🐞 🐜 🪰 🪱 🐢 🐍 🦎 🐙 🦑 🦐 🦞 🦀 🐠 🐟 🐡 🐬 🐳 🌵 🎄 🌲 🌳 🌴 🪴 🌱 🌿 ☘️ 🍀 🍁 🍂 🍃 🌸 🌼 🌻 🌞 🌝 🌚 ⭐ 🌟 ✨ ⚡ 🔥 🌈 ☀️ ☁️ ❄️".split(" "),
  },
  {
    id: "food",
    get title() { return translate("食物与饮品"); },
    emojis: "🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍈 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🥦 🥬 🥒 🌶️ 🫑 🌽 🥕 🫒 🧄 🧅 🥔 🍠 🥐 🥯 🍞 🥖 🥨 🧀 🥚 🍳 🧈 🥞 🧇 🥓 🍔 🍟 🍕 🌭 🥪 🌮 🌯 🥗 🍝 🍜 🍲 🍛 🍣 🍱 🥟 🍤 🍙 🍚 🍘 🍥 🥠 🍦 🍧 🍨 🍩 🍪 🎂 🍰 🧁 🍫 🍬 🍭 ☕ 🍵 🧋 🥤 🍺 🍻 🥂 🍷".split(" "),
  },
  {
    id: "activity",
    get title() { return translate("活动与物品"); },
    emojis: "⚽ 🏀 🏈 ⚾ 🥎 🎾 🏐 🏉 🎱 🏓 🏸 🥅 🏒 🥊 🥋 🎽 🛹 🛼 🛷 ⛸️ 🎿 🏂 🪂 🏋️ 🤸 ⛹️ 🤺 🏇 🧘 🎮 🕹️ 🎲 ♟️ 🎯 🎳 🎸 🎹 🎺 🎻 🥁 🎬 🎨 🚗 🚕 🚌 🚑 🚒 🚲 ✈️ 🚀 🛸 ⌚ 📱 💻 ⌨️ 🖥️ 🖨️ 📷 🎥 📞 💡 📚 ✏️ 📝 📌 📎 🔒 🔑 🔨 🧰 🧲 🧪 💊 🎁 🎈 🎉 ✅ ❌ ❗ ❓ 💯".split(" "),
  },
  {
    id: "symbols",
    get title() { return translate("符号与旗帜"); },
    emojis: "❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❤️‍🔥 ❤️‍🩹 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 ☮️ ✝️ ☪️ 🕉️ ☸️ ✡️ 🔯 🕎 ☯️ ☦️ 🛐 ⛎ ♈ ♉ ♊ ♋ ♌ ♍ ♎ ♏ ♐ ♑ ♒ ♓ ▶️ ⏸️ ⏹️ ⏺️ ⏭️ ⏮️ 🔀 🔁 🔂 ➕ ➖ ➗ ✖️ ♾️ ‼️ ⁉️ ❔ ❕ ⚠️ 🚸 🔱 ⚜️ 🔰 ♻️ ©️ ®️ ™️ 🏁 🚩 🎌 🏳️ 🏴".split(" "),
  },
] as const;

const readRecentEmojis = () => {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT_EMOJI_KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string").slice(0, 36)
      : [];
  } catch {
    return [];
  }
};

function LazyEmojiAsset({
  asset,
  onSelect,
  autoplay,
  sending,
  exportMenuProps,
}: {
  asset: EmojiPickerAsset;
  onSelect: (asset: EmojiPickerAsset) => void;
  autoplay: boolean;
  sending: boolean;
  exportMenuProps?: Pick<HTMLAttributes<HTMLElement>, "onContextMenu" | "onKeyDown">;
}) {
  const label = asset.kind === "animation" ? translate("发送 GIF") : translate("发送贴纸 {{value0}}", { value0: asset.emoji ?? "" }).trim();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const active = hovered || focused;

  return (
    <button
      className="emoji-asset-button"
      type="button"
      aria-label={label}
      title={label}
      disabled={sending}
      aria-busy={sending}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onClick={() => onSelect(asset)}
      {...exportMenuProps}
    >
      <EmojiAssetVisual asset={asset} autoplay={autoplay && (asset.kind === "animation" || active)}
        previewOnly={asset.kind === "sticker" && !active} label={label} />
      {sending && <LoaderCircle className="emoji-asset-sending spin" size={18} />}
    </button>
  );
}

export function EmojiPicker({
  chatId,
  discussionThreadId,
  replyToMessageId,
  replyQuote,
  disableNotification = false,
  onEmoji,
  onAssetSent,
  onBeforeAssetSend,
  onClose,
  onRequestComposerFocus,
  onCaptureComposerFocus,
  onPointerEnter,
  onPointerLeave,
}: EmojiPickerProps) {
  const loadEmojiPicker = useTelegramStore((state) => state.loadEmojiPicker);
  const emojiRevision = useTelegramStore((state) => state.emojiRevision);
  const getCachedEmojiPicker = useTelegramStore((state) => state.getCachedEmojiPicker);
  const loadStickerSet = useTelegramStore((state) => state.loadStickerSet);
  const getCachedStickerSet = useTelegramStore((state) => state.getCachedStickerSet);
  const searchStickers = useTelegramStore((state) => state.searchStickers);
  const sendSticker = useTelegramStore((state) => state.sendSticker);
  const sendAnimation = useTelegramStore((state) => state.sendAnimation);
  const accountId = useTelegramStore((state) => state.activeAccountId);
  const autoplayAnimations = usePreferencesStore((state) => autoplayAllowed(
    state.autoplayAnimations,
    state,
  ));
  const panelRef = useRef<HTMLElement>(null);
  const stickerExport = useStickerExport(chatId);
  const searchRef = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<PickerTab>("sticker");
  const contentRef = useRef<HTMLDivElement>(null);
  useContentMotion(contentRef, ["emoji", "sticker", "animation"].indexOf(tab));
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<EmojiPickerCatalog | undefined>(getCachedEmojiPicker);
  const [catalogLoading, setCatalogLoading] = useState(() => !getCachedEmojiPicker());
  const [recentEmojis, setRecentEmojis] = useState(readRecentEmojis);
  const [selectedStickerSetId, setSelectedStickerSetId] = useState(RECENT_STICKERS);
  const [loadedStickerSet, setLoadedStickerSet] = useState<StickerSet>();
  const [stickerSetLoading, setStickerSetLoading] = useState<string>();
  const [failedStickerSetIds, setFailedStickerSetIds] = useState<Set<string>>(() => new Set());
  const [searchResult, setSearchResult] = useState<{ query: string; assets?: EmojiPickerAsset[] }>();
  const [retryRevision, setRetryRevision] = useState(0);
  const pendingAssets = useMemo(() => new Set<number>(), [accountId, chatId]);
  const pendingOwner = useRef(pendingAssets);
  const [sendingAssetIds, setSendingAssetIds] = useState<ReadonlySet<number>>(() => new Set());
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    pendingOwner.current = pendingAssets;
    setSendingAssetIds(new Set());
    return () => { mounted.current = false; };
  }, [pendingAssets]);
  const selectedStickerSet = getCachedStickerSet(selectedStickerSetId)
    ?? (loadedStickerSet?.id === selectedStickerSetId ? loadedStickerSet : undefined);

  useEffect(() => {
    let active = true;
    setCatalog(getCachedEmojiPicker());
    setCatalogLoading(!getCachedEmojiPicker());
    void loadEmojiPicker().then((nextCatalog) => {
      if (!active) return;
      setCatalog(nextCatalog);
      setCatalogLoading(false);
    });
    return () => { active = false; };
  }, [emojiRevision, getCachedEmojiPicker, loadEmojiPicker, retryRevision]);

  useEffect(() => {
    const closeFromOutside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".emoji-picker, .emoji-trigger, .sticker-export-menu")) return;
      onClose();
    };
    const closeFromKeyboard = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (stickerExport.menuOpen) return;
      event.preventDefault();
      onClose(true);
    };
    document.addEventListener("pointerdown", closeFromOutside);
    document.addEventListener("keydown", closeFromKeyboard);
    return () => {
      document.removeEventListener("pointerdown", closeFromOutside);
      document.removeEventListener("keydown", closeFromKeyboard);
    };
  }, [onClose, stickerExport.menuOpen]);

  useEffect(() => { stickerExport.closeMenu(); }, [query, selectedStickerSetId, stickerExport.closeMenu, tab]);

  useEffect(() => {
    if (tab !== "sticker" || selectedStickerSetId === RECENT_STICKERS) return;
    let active = true;
    if (!getCachedStickerSet(selectedStickerSetId)) setStickerSetLoading(selectedStickerSetId);
    void loadStickerSet(selectedStickerSetId).then((stickerSet) => {
      if (!active) return;
      if (stickerSet) {
        setLoadedStickerSet(stickerSet);
        setFailedStickerSetIds((current) => {
          const next = new Set(current); next.delete(selectedStickerSetId); return next;
        });
      } else {
        setFailedStickerSetIds((current) => new Set(current).add(selectedStickerSetId));
      }
      setStickerSetLoading((current) => current === selectedStickerSetId ? undefined : current);
    });
    return () => { active = false; };
  }, [emojiRevision, getCachedStickerSet, loadStickerSet, retryRevision, selectedStickerSetId, tab]);

  useStickerSetRefresh(tab === "sticker" && !query.trim() && selectedStickerSetId !== RECENT_STICKERS
    ? selectedStickerSetId : undefined);

  useEffect(() => {
    if (tab !== "sticker" || !query.trim()) {
      setSearchResult(undefined);
      return;
    }
    let active = true;
    const timer = globalThis.setTimeout(() => {
      void searchStickers(query, chatId).then((assets) => {
        if (active) setSearchResult({ query: query.trim(), assets });
      });
    }, 250);
    return () => {
      active = false;
      globalThis.clearTimeout(timer);
    };
  }, [chatId, query, retryRevision, searchStickers, tab]);

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleEmojiGroups = useMemo(() => {
    const groups = recentEmojis.length > 0
      ? [{ id: "recent", title: translate("最近使用"), emojis: recentEmojis }, ...emojiGroups]
      : [...emojiGroups];
    if (!normalizedQuery) return groups;
    return groups.map((group) => ({
      ...group,
      emojis: group.emojis.filter((emoji) => emoji.includes(normalizedQuery)),
    })).filter((group) => group.emojis.length > 0);
  }, [normalizedQuery, recentEmojis]);

  const stickerAssets = normalizedQuery
    ? searchResult?.query === query.trim() ? searchResult.assets ?? [] : []
    : selectedStickerSetId === RECENT_STICKERS
      ? catalog?.recentStickers ?? []
      : selectedStickerSet?.stickers ?? [];

  const rememberEmoji = useCallback((emoji: string) => {
    const next = [emoji, ...recentEmojis.filter((candidate) => candidate !== emoji)].slice(0, 36);
    setRecentEmojis(next);
    try { localStorage.setItem(RECENT_EMOJI_KEY, JSON.stringify(next)); } catch { /* noop */ }
    onEmoji(emoji);
    onRequestComposerFocus();
  }, [onEmoji, onRequestComposerFocus, recentEmojis]);

  const sendAsset = useCallback(async (asset: EmojiPickerAsset) => {
    if (!mounted.current || pendingAssets.has(asset.fileId)) return;
    const restoreFocus = onCaptureComposerFocus();
    pendingAssets.add(asset.fileId);
    setSendingAssetIds(new Set(pendingAssets));
    onBeforeAssetSend?.();
    const sent = asset.kind === "animation"
      ? await sendAnimation(asset, replyToMessageId, replyQuote, chatId, disableNotification, discussionThreadId)
      : await sendSticker(asset, replyToMessageId, replyQuote, chatId, disableNotification, discussionThreadId);
    pendingAssets.delete(asset.fileId);
    // An acknowledgement from a closed or replaced picker cannot clear a new
    // reply, dismiss another conversation's picker, or steal composer focus.
    if (!mounted.current || pendingOwner.current !== pendingAssets) return;
    setSendingAssetIds(new Set(pendingAssets));
    if (sent) {
      mounted.current = false;
      onClose();
      onAssetSent();
      restoreFocus();
    }
  }, [chatId, discussionThreadId, disableNotification, onAssetSent, onBeforeAssetSend, onClose, onCaptureComposerFocus, pendingAssets, replyQuote, replyToMessageId, sendAnimation, sendSticker]);

  const closeAndRestoreComposerFocus = () => {
    onClose();
    onRequestComposerFocus();
  };

  const placeholder = tab === "emoji"
    ? translate("搜索 Emoji")
    : tab === "sticker" ? translate("搜索贴纸") : translate("搜索 GIF");

  return (
    <section
      id="emoji-picker"
      ref={panelRef}
      className="emoji-picker"
      role="dialog"
      aria-label={translate("表情、贴纸与 GIF")}
      onPointerEnter={onPointerEnter}
      onPointerLeave={(event) => { if (!stickerExport.menuOpen && !stickerExport.pending) onPointerLeave?.(event); }}
    >
      <header className="emoji-picker-tabs" role="tablist" aria-label={translate("内容类型")}>
        <button className={tab === "emoji" ? "is-active" : ""} type="button" role="tab" aria-selected={tab === "emoji"} onClick={() => { setTab("emoji"); setQuery(""); }}>
          Emoji
        </button>
        <button className={tab === "sticker" ? "is-active" : ""} type="button" role="tab" aria-selected={tab === "sticker"} onClick={() => { setTab("sticker"); setQuery(""); }}>{translate("贴纸")}</button>
        <button className={tab === "animation" ? "is-active" : ""} type="button" role="tab" aria-selected={tab === "animation"} onClick={() => { setTab("animation"); setQuery(""); }}>{translate("GIF 动态图")}</button>
        <button className="emoji-picker-close" type="button" aria-label={translate("关闭表情面板")} title={translate("关闭")} onClick={closeAndRestoreComposerFocus}>
          <X size={17} />
        </button>
        <MotionSelectionIndicator selection={tab} selector="[role=tab][aria-selected=true]" />
      </header>

      <label className="emoji-picker-search">
        <Search size={16} strokeWidth={1.8} />
        <input ref={searchRef} type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={placeholder} aria-label={placeholder} />
      </label>

      <div ref={contentRef} className="emoji-picker-content">
        {tab === "emoji" ? (
          visibleEmojiGroups.length > 0 ? visibleEmojiGroups.map((group) => (
            <section className="emoji-section" key={group.id}>
              <h3>{group.title}</h3>
              <div className="emoji-grid">
                {group.emojis.map((emoji) => (
                  <button type="button" key={`${group.id}:${emoji}`} aria-label={translate("插入 {{value0}}", { value0: emoji })} onClick={() => rememberEmoji(emoji)}>{emoji}</button>
                ))}
              </div>
            </section>
          )) : <div className="emoji-picker-empty">{translate("没有匹配的 Emoji")}</div>
        ) : catalogLoading && !normalizedQuery ? (
          <div className="emoji-picker-empty"><LoaderCircle className="spin" size={20} />{translate("正在读取你的内容")}</div>
        ) : tab === "sticker" ? (
          <section className="emoji-section">
            <h3>{normalizedQuery ? translate("搜索结果") : selectedStickerSetId === RECENT_STICKERS ? translate("最近使用") : selectedStickerSet?.title ?? translate("贴纸包")}</h3>
            {normalizedQuery && searchResult?.query !== query.trim() ? (
              <div className="emoji-picker-empty" role="status"><LoaderCircle className="spin" size={20} />{translate("正在搜索贴纸")}</div>
            ) : normalizedQuery && !searchResult?.assets ? (
              <div className="emoji-picker-empty emoji-picker-error" role="alert">
                <span>{translate("无法搜索贴纸")}</span>
                <button type="button" onClick={() => { setSearchResult(undefined); setRetryRevision((value) => value + 1); }}>{translate("重试")}</button>
              </div>
            ) : !normalizedQuery && !catalog ? (
              <div className="emoji-picker-empty emoji-picker-error" role="alert">
                <span>{translate("无法读取表情与贴纸")}</span>
                <button type="button" onClick={() => setRetryRevision((value) => value + 1)}>{translate("重试")}</button>
              </div>
            ) : !normalizedQuery && !selectedStickerSet && stickerSetLoading === selectedStickerSetId ? (
              <div className="emoji-picker-empty"><LoaderCircle className="spin" size={20} />{translate("正在加载贴纸包")}</div>
            ) : !normalizedQuery && !selectedStickerSet && failedStickerSetIds.has(selectedStickerSetId) ? (
              <div className="emoji-picker-empty emoji-picker-error">
                <span>{translate("贴纸包加载失败")}</span>
                <button
                  type="button"
                  onClick={() => setRetryRevision((value) => value + 1)}
                >{translate("重试")}</button>
              </div>
            ) : stickerAssets.length > 0 ? (
              <div className="emoji-asset-grid">
                {stickerAssets.map((asset) => <LazyEmojiAsset key={asset.id} asset={asset} autoplay={autoplayAnimations} sending={sendingAssetIds.has(asset.fileId)} onSelect={(value) => void sendAsset(value)} exportMenuProps={stickerExport.menuProps({ kind: "sticker", sticker: asset })} />)}
              </div>
            ) : <div className="emoji-picker-empty">{translate("没有可用的贴纸")}</div>}
          </section>
        ) : (
          <section className="emoji-section">
            <h3>{translate("已保存的 GIF")}</h3>
            {(catalog?.savedAnimations ?? []).filter((asset) => !normalizedQuery || asset.fileName.toLocaleLowerCase().includes(normalizedQuery)).length > 0 ? (
              <div className="emoji-animation-grid">
                {(catalog?.savedAnimations ?? []).filter((asset) => !normalizedQuery || asset.fileName.toLocaleLowerCase().includes(normalizedQuery)).map((asset) => (
                  <LazyEmojiAsset key={asset.id} asset={asset} autoplay={autoplayAnimations} sending={sendingAssetIds.has(asset.fileId)} onSelect={(value) => void sendAsset(value)} />
                ))}
              </div>
            ) : <div className="emoji-picker-empty">{translate("没有已保存的 GIF")}</div>}
          </section>
        )}
      </div>

      {stickerExport.status}

      <footer className="emoji-picker-packs" aria-label={translate("快捷分类")}>
        {tab === "emoji" ? (
          <>
            <button type="button" title={translate("最近使用")} onClick={() => panelRef.current?.querySelector(".emoji-picker-content")?.scrollTo({ top: 0 })}><Clock3 size={18} /></button>
            {emojiGroups.map((group, index) => (
              <button type="button" key={group.id} title={group.title} onClick={() => panelRef.current?.querySelectorAll<HTMLElement>(".emoji-section")[recentEmojis.length > 0 ? index + 1 : index]?.scrollIntoView({ block: "start" })}>
                <span>{group.emojis[0]}</span>
              </button>
            ))}
          </>
        ) : tab === "sticker" ? (
          <>
            <button className={selectedStickerSetId === RECENT_STICKERS ? "is-active" : ""} type="button" title={translate("最近使用")} onClick={() => { setQuery(""); setSelectedStickerSetId(RECENT_STICKERS); }}><Clock3 size={18} /></button>
            {(catalog?.stickerSets ?? []).map((stickerSet) => (
              <button className={selectedStickerSetId === stickerSet.id ? "is-active" : ""} type="button" key={stickerSet.id} title={stickerSet.title} onClick={() => { setQuery(""); setSelectedStickerSetId(stickerSet.id); }}
                {...stickerExport.menuProps({ kind: "set", stickerSetId: stickerSet.id })}>
                {stickerSet.covers[0]
                  ? <EmojiAssetVisual asset={stickerSet.covers[0]} autoplay={false} previewOnly label={stickerSet.title} className="sticker-pack-cover" />
                  : <Sticker size={18} />}
              </button>
            ))}
          </>
        ) : (
          <button className="is-active" type="button" title={translate("已保存的 GIF")}><Images size={18} /></button>
        )}
      </footer>
      {stickerExport.menu}
    </section>
  );
}
