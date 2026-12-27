# Conversation Selection and Viewport Model

This document defines the ownership and completion rules for conversation switching and message
viewport positioning. It is a contract for future changes, not a description of one incident.

## Reply content and identity

Reply bubbles and the composer reply/edit header share `messageReplyText` and `replySummary`.
Their text follows Telegram Desktop v7.3.1's `HistoryItem::inReplyText`, `Media::toPreview`
and song-name rules: photos/video/voice/video notes use type labels, animations use GIF,
stickers include their emoji, songs use performer/title with file-name fallback, and documents
keep their file names. Nonblank captions accompany the type/name. An image document keeps
its document identity even when the timeline renders it as a photo. Download names, the full
message text, clipboard text and chat-list summaries remain separate concerns.

The mapper preserves semantic preview metadata for content displayed as plain text (contact,
location, venue, dice, game, invoice, checklist, paid-media fallback and story). Reply formatting
must use that metadata instead of guessing from localized text or file-name extensions. Legacy
snapshots without this metadata retain a conservative fallback until TDLib refreshes them;
sticker emoji stored in a legacy file-name field may be recovered only when it is an emoji.
Explicit nonblank quotes override automatic summaries. Normalize whitespace for the single-line
header, preserve its full text and let CSS elide it rather than cutting UTF-16 at a fixed length.

A reply target is identified by `(chatId, messageId)`. Both preview/navigation and local hiding
must reject a same-ID candidate from another chat and fall back to the embedded reply content
and sender. Do not let history loading, cache eviction or a cross-chat ID collision change the
meaning of the reply.

Composer reply/edit targets belong to the account and conversation (including its forum topic or
discussion thread), independently of the projected history window and mounted rows. Resolve their
current content from the complete scoped cache, retaining the selected message snapshot across cache
misses. Returning to latest, paging and retention splits must preserve the panel, selected quote and
unsaved edit. A resumed reply draft may resolve outside the displayed window. Actual removal events,
complete local hiding and explicit edit invalidation revoke the target; revoking a reply also clears
its persisted target and quote without changing the draft text/entities. Cache eviction is not a
removal event. Local selected quotes remain authoritative over normalized draft echoes. Sending must
resolve retained deleted targets through the same context so their local quote conversion still
works outside the timeline. Cancel/save and account, topic or discussion changes keep their existing
scope and draft restoration behavior.

Reference behavior: [reply header](https://github.com/telegramdesktop/tdesktop/blob/v7.3.1/Telegram/SourceFiles/history/view/history_view_reply.cpp),
[composer header](https://github.com/telegramdesktop/tdesktop/blob/v7.3.1/Telegram/SourceFiles/history/view/controls/history_view_compose_controls.cpp),
[media previews](https://github.com/telegramdesktop/tdesktop/blob/v7.3.1/Telegram/SourceFiles/data/data_media_types.cpp),
[song names](https://github.com/telegramdesktop/tdesktop/blob/v7.3.1/Telegram/SourceFiles/ui/text/format_song_name.cpp).

## Evidence from the db808d7 artifact

The portable artifact used for the `16fd66a` state-model analysis was built from clean commit
`db808d7`. Its performance log shows that
selection and data projection were usually fast, while stage 6 (scroll positioning) frequently took
roughly 240-334 ms. Some navigation traces stayed open until the 8 second timeout. The same sessions
also contain repeated long frames and layout shifts.

The old UI could therefore reach this state:

1. `activeChatId` changed and the sidebar highlighted the destination.
2. A full-conversation snapshot still covered the destination until positioning reported completion.
3. A second click issued a new latest-position request and happened to release the snapshot sooner.

At the bottom of a conversation, Virtuoso, viewport/content resize observers, message mount callbacks,
and a multi-frame pin loop could all write `scrollTop`. Observer notifications restarted the loop, so
the list could alternate between Virtuoso's correction and the application's correction.

## State ownership

TDLib chat list membership (`chat_lists`) is separate from visible positions.
`folderIds` retains membership for folder management; `visibleFolderIds` contains
only non-zero positions and drives sidebar panels and keyboard navigation.
Zero-order updates hide a row immediately, even when membership remains. Search
and history access can still address that chat. Legacy native UI snapshots derive
visibility from saved list orders; old Mock fixtures retain their membership fallback.

A successful initial TDLib sync retires positions belonging only to the restored
UI cache. Partial updates and failed bootstrap attempts cannot reconcile them.
Reconciliation preserves chat records, membership, messages, drafts and outbox;
unloaded pages become visible again through subsequent live positions. A retry
after bootstrap failure must publish the successful completion boundary, and
account changes clear the pending cache identities.

There are only two authoritative inputs:

- The Telegram store owns the selected destination: `activeChatId` and `activeTopicId`.
- `App` owns one `ConversationScrollRequest`, a discriminated command with `entry`, `latest`, or
  `message` semantics and a monotonically increasing `requestId`.

There must not be separate entry/latest/message request states. A request is meaningful only when its
`chatId` matches the selected chat. `Conversation` derives its entire header, message projection, and
viewport command from that same selected destination.

## Selection transaction

Every user-visible route into a conversation follows this order:

1. Resolve the destination chat/topic and the viewport intent.
2. In one synchronous React transaction, issue the viewport command and call `selectChat` or
   `selectForumTopic`.
3. Render the destination shell immediately, hiding only its unpositioned message list. The header,
   composer and sidebar stay usable while the list waits for its entry context and measurements.
4. Start or continue background history work using the captured destination generation.
5. Ignore an asynchronous result when its generation or request is no longer current.

Selection methods are synchronous by contract. Read markers, history loading, and cache writes may
continue in the background, but callers must never await them before committing the selected
destination.

Ordinary conversation switches do not capture the source DOM or copy media pixels. A blank chat
canvas is an intentional loading state. Delayed feedback avoids flashing on fast switches, then a
single opacity entrance reveals the positioned list without changing virtual row geometry. Input
is disabled only inside the hidden list. A separate local snapshot remains valid for an explicit in-conversation
message jump because that operation has one owner and one list. For a distant virtual relocation the
snapshot stays still, and only the final controlled deceleration is revealed; source and destination
must not run separate whole-list transforms.

## Reentering a conversation

The native transport synchronizes TDLib `openChat`/`closeChat` with selection so
channel and supergroup updates remain subscribed. These requests serialize in
the background and never delay the synchronous selection transaction. Session
reset invalidates pending transitions before another account can take ownership.
Channel posts in the actual viewport are reported through `viewMessages` once
per visit, including each reentry and connection recovery. Overscan only warms
media and does not report views. Interaction updates continue through the
existing message update path; failures retry while the post remains visible.
Pin service events remain in stored history but are excluded from conversation
and discussion projections, independently of pinned-post metadata and banners.

Ordinary entry preserves the reading viewport from departure, including a viewport that was at
the bottom. Current-view following is not an instruction to follow messages that arrive while
the conversation is closed. Save the visible message anchor and offset even while following,
along with whether the viewport actually reached the raw bottom and the last known message.
An unchanged tail at a saved bottom resumes bottom alignment on entry. If the tail grew, a
viewport that was actually at the bottom and following may also resume following when the last
old message and every new message fit completely in the current viewport. Use measured height,
including album metadata, date/group spacing and the end sentinel, rather than message counts.
An entry with no local old-tail boundary or reading anchor keeps its saved reading position.
A partial history context cannot establish that every arrival is present, so it also preserves
the reading position even when its projected tail happens to fit.
Explicit latest navigation and incoming messages in an already following, open conversation
retain their behavior.

Measure a candidate tail while entry is hidden, using the existing anchor positioning owner.
Only fully mounted content with known media geometry can establish fit; an unknown image ratio
or incomplete rich content preserves the checkpoint. Verify again after bottom settlement to
include arrivals during positioning. Publish the first visible viewport only after the chosen
bottom or reading anchor is stable. A later media load must not reconsider an already shown
entry. Leaving during measurement restores the immutable departure checkpoint; stale callbacks
cannot publish a result in another conversation.

For short lists, preserve the leading flex space in the measured Header while restoring the
old viewport. Otherwise restoring the anchor would require a negative scroll offset. Explicit
latest navigation or an entry whose tail fits releases that space and resumes normal bottom alignment.

The departure capture reads the live scroller and Virtuoso handle when called; their refs may not
be available when the capture effect first registers. Validate the list identity and positioning
completion before writing memory. Switching away while restoring must preserve the prior
checkpoint, and a late snapshot callback cannot overwrite a newer capture. Account/topic/view
scopes remain independent.

At fractional zoom, integer scroll and viewport heights can leave a residual gap of up to
2 CSS pixels at the reachable end. For gaps over 1 pixel, require the footer edge to be
within 1 displayed pixel of the viewport edge before accepting that rounding. A confirmed
send can retain the departure boundary through its stable render key. Further arrivals
still go through the same fit check.

Before capturing a settled, following viewport, reconcile any outstanding raw bottom displacement
through the existing coordinator. A child resize or passive virtualizer correction may precede its
observer; that transient gap must not become a detached departure checkpoint. Reading, navigation,
and active input retain the coordinator's existing priority and cancellation rules.

Freeze the entry checkpoint before layout effects update live message counts. An anchor absent
from the projected history first uses the existing context loader and history-window selector.
Check the saved anchor or unread cursor against the filtered message IDs before building virtual
blocks. Keep the scroller mounted while waiting, with no rows from the unrelated cache. Once
positioned, losing the original target to deletion or paging must leave the live list in place.
Loading is bounded and tied to the current positioning generation; navigation or user input
invalidates it. If recovery fails, prefer another saved visible message at its original offset,
then a chronological neighbor (successor before predecessor), rather than defaulting to latest.
Do not publish readiness or expose the unpositioned destination while a local anchor is pending.
The existing anchor/bottom coordinators remain the only owners of final alignment.

## Positioning completion

`positioning=false` means the requested geometry is stable, not merely that a correction was queued.
The performance stage `positioned` and `aria-busy=false` are published only by the final settlement
callback. Controlled message navigation must not reuse the user-scroll interrupt path, because a user
interrupt intentionally accepts the current geometry while a controlled navigation does not.

Destination changes invalidate all positioning work by identity and generation. A stale callback may
not publish completion, write memory, or change the current scroll mode.

## Bottom following coordinator

Bottom following has one writer: the coordinator in `useConversationScroll`.

- Resize, total-height, and message-mount callbacks only request reconciliation.
- A new row's ref attaches before its layout-effect updates finish. Defer its first pin and
  entrance release to the commit microtask, guarded by the current list, identity and generation.
  Automatic quote folding must synchronously remeasure its containing text flow so metadata
  wrapping joins that initial layout. Cancellation releases preparation without an entrance or
  a stale scroll write; later media resizes continue through the same coordinator.
- Requests with the same identity and generation are coalesced; notifications do not restart the
  quiet window.
- The coordinator samples geometry until two quiet animation frames or an eight-frame bound.
- Tracking requests keep the bottom aligned while viewport or content geometry changes. A final
  conditional write starts a bounded verification pass because that write can trigger another
  Virtuoso measurement correction.
- User upward intent, pointer control, a detached scroll mode, or a destination generation change
  cancels the request.
- A resize, committed range or passive scroll can bring a detached reader to the live end.
  After reading compensation and upward input settle, check that the latest row is mounted
  and the raw endpoint is within the wheel tolerance. Resume following and clear the local
  arrival count together, without a scroll write. A context page, a missing departure tail,
  or an active navigation cannot establish that endpoint. Jump history retains its own button.
- A passive scroll displacement can arrive after a tracking request has settled. While following,
  a bottom distance beyond the rounding tolerance starts bounded tracking immediately. Waiting
  for quiet frames before the first correction would expose the displacement during reentry.
  Repeatedly correcting the last pixel can create a feedback loop.
  Tracking preserves pending settlement, active user input and navigation. A passive scroll event's
  `isTrusted` flag alone cannot establish user intent.
- The viewport observer, composer resize callback, message-mount callback, and Virtuoso's
  `totalListHeightChanged` signal may report committed geometry, but only the coordinator may write
  `scrollTop`. Observer notifications coalesce into the active request.
- A real row resize and a virtual-list layout commit must reconcile active tracking before paint,
  including repeated notifications within the same frame. They do not extend its deadline. Observe
  actual rows for late child-content changes after a transaction has settled. Do not discard per-row
  subpixel changes: their sum may be visible. A clamped scroll assignment that makes no progress is
  not a successful write and must not start another verification pass.
- A virtual-list layout commit after settlement must also check a following viewport for raw
  bottom displacement and request tracking before paint. Waiting for a later resize/scroll signal
  exposes an already positioned conversation with its newest message clipped by the composer.
- Virtual bottom padding represents unmounted blocks. Once the final block is mounted, discard
  any residual estimate from the previous history window and keep the real Footer. A zero native
  bottom distance can coexist with a lifted last row, so check its screen position across frames.
- Do not observe the virtualized content node to request bottom pins. Its size can change in response
  to a pin, creating a resize-pin-measurement feedback loop even when no application content changed.

Virtual rows contain their sender/day margins, and top spacing belongs to a measured Header at every
responsive breakpoint. Preserve fractional item dimensions instead of rounding each row: independent
rounding accumulates into a different endpoint than the DOM. The 12px Footer is scrollable content;
only the final 1px rounding tolerance at the raw scroll maximum may absorb downward wheel input.
Latest navigation approaches that endpoint under one application-owned animation or reconciliation
pass. If the final row is already mounted, the application skips Virtuoso's `LAST/end` command because
that command measures against the row while the application endpoint includes the Footer. An index
command is used only when it must mount an unrendered tail; the bounded bottom coordinator then owns
the final raw maximum correction.

Layout measurement must not temporarily shrink live content. Removing a wrapped
metadata class and restoring it in the same task still lets a forced layout clamp
the ancestor's scroll position. Restoring the class restores the height, not the
offset. Folded quotes therefore choose their dedicated metadata row before any
inline measurement; an already wrapped text/caption flow probes the alternative
layout in a hidden, inert, fixed-position copy with the same CSS width. Text
bubbles include their row's sizing context so a wider viewport can restore inline
metadata; fixed-width captions only copy the flow. The copy is removed synchronously
and cannot own scrolling or enter the virtual row model.
This rule applies to text, photo captions, album captions, and discussion messages,
including readers detached just above the bottom. Never compensate for a probing
mutation by adding another scroll writer.

Completed left-to-right structured rich messages and Markdown share metadata's
text-flow measurement regardless of their outermost block type. Inline content
keeps its natural float layout. For block content, the flow walks the rendered
tail through containers such as nested lists and checks the actual final text
line against metadata's measured width and an 8px gap. If it fits, metadata is
positioned at the flow's trailing edge using a bottom-relative baseline offset;
otherwise it gets a separate row. This leaves preceding blocks at full reading
width and avoids stale vertical placement when text rewraps. Padding and zoom
are included in the measurement. Invisible anchors do not block a text tail.
Code, tables, media, details, block quotes and display math own their geometry,
so the tail walk stops at those boundaries rather than overlaying their text or
controls. Channel posts, reaction footers, streaming structured content and
right-to-left messages retain their dedicated metadata placement. Width,
content and delivery changes invalidate the cached layout; probes remain
isolated from the live scroll extent.

Multiline text bubbles with left-to-right inline content can shrink to the widest
rendered line, including the time and its gap when they share the final line.
Senders and replies can still require a wider bubble. Remeasure from the full
available row width when the layout changes so a previous fit cannot lock in a
line break.

Text metadata measurements share a phased queue. Collect live geometry and read
the natural layout before narrowing any probes. Verify candidate widths together
on isolated copies and keep the original width if line widths, vertical positions
or flow height change. Remove all probes before publishing results.
The virtual list flushes that queue once after its children commit; resize notifications
are deduplicated by flow. Do not reintroduce per-message synchronous measurement or
parent state updates to mirror a child's wrapped class. Bubble padding follows that
class through CSS. Text layout results belong to immutable content through a WeakMap,
with at most eight geometry/metadata variants. Validate the actual width, typography,
text/metadata DOM and quote state before reusing a result. Quote line measurements and
Markdown parser output also survive remounts in bounded caches (256 sources/512,000
source characters, up to eight quote variants); source caches clear on account changes.
Parser trees are copied before downstream plugins may mutate them. Cached values must
never retain live DOM, event callbacks, selection state or media side effects.
Resize delivery drains after the shared observer batch in the same frame. Explicit
quote expansion/collapse drains the affected row before the viewport owner computes
its anchor. A child layout commit informs that owner without mirroring child state
in the bubble or rerendering the conversation.

Cold positioning waits up to one second for visible rich-text/math fallbacks and their fonts.
An unrelated font download or an offscreen fallback cannot hold the first screen. A following
timeline keeps the reserved box for media of unknown size when decoding completes. A later
mount can use cached photo dimensions. For an unread or restored position, the target row
takes priority over the first visible neighbor during head refresh and late measurement.
User scrolling and a new navigation release that preference.

Middle-button autoscroll outlives pointerup and the short wheel/key input timeout. Both row observers
and total-height callbacks must yield detached anchoring for its entire lifetime, until explicit input
or window blur ends it.

### Virtual index origin and viewport anchors

`firstItemIndex` is a size-cache origin, not a viewport anchor. The resolver computes prefix
displacements from ordered stable virtual block IDs (including sponsored blocks), against the last
committed render: subtract inserted blocks only when the entire old sequence is an unchanged suffix
of the new one, and add removed blocks only for the inverse operation.

Each detached reading prepend keeps the committed origin and uses the before-mutation application
anchor. Virtuoso's prepend estimate uses the last cached block size; variable text, grouping and
unknown media sizes can make that estimate several viewports wrong. Do not combine its prepend
compensation with application corrections. Cache origins and block sequences commit together;
abandoned renders do not publish either. Programmatic navigation and bottom following retain their
existing positioning paths.

Live input never receives a static history snapshot. A single gesture followed by a pause is idle:
compare input sequence against the pagination request's checkpoint, which survives cancellation of
its old anchor. If a reading target is unmounted, seek once using Virtuoso's existing size ranges,
then let the bounded application coordinator restore mounted content. Do not use `scrollToIndex`
for this reading seek: its internal measurement retries survive wheel cancellation and can move the
reader back to an obsolete target.

Reading transactions capture the visible body, media card or album caption by message identity,
plus up to two surviving neighbors. Keep those content positions, not a sender header's row top:
pagination can turn the old first message into a group continuation and remove its header. If the
content changes size/topology (for example a single photo becoming an album tile), prefer a captured
unchanged neighbor and never switch back within that transaction. Missing content falls back to the
existing row anchor. All application layout/resize callbacks use the same transaction's content
points. Release the static snapshot after those positions and dimensions converge, with the existing
bounded deadline; `ui_history_render.timedOut` distinguishes deadline release. Keep a view-local numeric
content checkpoint after settlement for delayed image decoding, video metadata and other row resizes.
Ordinary saved row memory remains separate. Passive corrections update its scroll position without
re-capturing the content checkpoint, so pixel rounding cannot accumulate with each media completion.
Media geometry commits notify the existing batched layout coordinator before paint; row-size and
total-height callbacks use the same content points. Route Virtuoso's relative size corrections
through that measured anchor while a detached content point is mounted. Otherwise its estimate can
repeat a correction the coordinator already applied. Keep the virtualizer's fallback when there is
no mounted reference, and leave programmatic navigation and direct pointer scrolling in control of
their own paths.

Wheel/key scrolling translates expected offsets by actual scroll movement (accounting for interface
scale and boundary clamping). Application writes update that movement checkpoint. Additional upward
wheel input during a structural update removes the snapshot and advances the live anchor, so the
coordinator can finish measuring without recapturing a partially positioned viewport. A live
prepend settles against the remaining offset of its selected content anchor and the measured
geometry, so ordinary upward motion does not reset the stability counter. A settlement pass
reuses its mounted geometry when it has no scroll correction to apply. Navigation,
pointer dragging and middle autoscroll retain their own cancellation and ownership rules. A first
upward gesture leaves bottom following immediately, even inside the 32px proximity threshold.
After departure, resuming following through user scrolling requires reaching the actual bottom.

Upward intent requests the next history page within one viewport of the loaded boundary, with a
64px minimum. Passive scroll/measurement events and a list shorter than the viewport never start
reader pagination. Upward wheel/key input also schedules a page for a short list, where the browser
cannot emit a scroll event. Finishing a request while the reader is still near the boundary does not
itself start another visible-page load.

Interior insertions/deletions, tail edits, group splits/merges, mixed changes and independent history
window replacements keep the origin. Mounted rows remeasure at their current indexes. Stable block
identity survives a member deletion or a pending-message ID confirmation, so neither counts as a
removed block. Bottom and non-prefix detached changes remain owned by the existing before-mutation
viewport capture and coordinator. Neither the tail message nor the preferred reading anchor may
shift the global size cache.

`ui_conversation_viewport` provides numeric-only native evidence once per second while the current
viewport is visible, and emits only when endpoint geometry or control state changes. It records the
raw scroll maximum separately from the visible Footer/message gap, clipping by ancestors, row
measurement error, scale and following/input state. Negative gaps mean content extends below the
visible viewport; `latestRowPresent` distinguishes the mounted tail from the actual latest message.
Sampling owns no scroll writes or resize reconciliation. These records diagnose persistent endpoint
failures; ordinary frame-drop events alone cannot establish pixel movement.

### Conversation diagnostics

The diagnostic build also records `ui_conversation_trace`, `ui_conversation_row`, and
`ui_conversation_member` through the existing numeric-only performance log and export pipeline.
This is instrumentation, not a scroll behavior fix. It starts for the current conversation only while
the persisted performance-monitoring switch is on (enabled by default for existing installations).
The switch is shared across windows and also controls `ui_conversation_viewport`. Turning it off
disposes diagnostic timers, animation frames, input/scroll listeners, and trace identity tables;
hot-path hooks skip diagnostic layout reads and record construction. Pending records are discarded,
while an already submitted native log batch may finish. Turning it on creates a fresh trace session
without remounting the conversation or replaying activity from the disabled interval.
No server message/chat/user IDs, text, URLs, button data, paths, or keyboard text are written.

`traceSession` identifies one mounted conversation observer; `traceRun` identifies one burst within it.
`messageToken`, `replyToken`, and `partitionToken` are opaque session-local counters, not hashes of IDs.
`rowToken` identifies the actual DOM node; `revisionToken` identifies an in-memory message object.
Thus the same logical message can be distinguished from a replaced DOM node or new object revision.
Tokens are not comparable across sessions/windows. The ID table is bounded to 4096 entries; zero means
unknown/over budget. Object identities use weak references. A conversation/account switch disposes
the observer and its ID table. Use the existing `windowId` with these keys across native windows.

Every trace record includes `traceSeq` and `traceTimeMs`. Reconstruct event time as
`traceOriginMs + traceTimeMs`; `observedAtMs`/native `timestampMs` are emission times and may be later
because pre-trigger evidence is buffered. A start marker precedes replayed history, so file order is
not necessarily event order. History can appear in successive runs; deduplicate by session/sequence
when combining runs.

Collection policy:

- Idle geometry stays at 1 Hz and is deduplicated. The most recent 96 callback/input/write events
  stay in memory. The 100 ms housekeeping timer performs no geometry reads while idle.
- A remote deletion or ghost creation triggers a burst (`triggerKind=1`). Geometry sampling can also
  trigger it for row error >8 px (`2`), or following the latest message with >32 px bottom distance,
  <-8 px latest gap, or >8 px ancestor clipping without active pointer/autoscroll (`3`). These are
  capture thresholds, not declarations that ordinary navigation is broken.
- A burst lasts at most 8 seconds or 640 records, including its terminal record. Starts are separated
  by at least 30 seconds; repeated callbacks cannot extend the deadline. `finishKind` is `1` for time,
  `2` for output budget, `3` for disposal. `droppedCount` reports overwritten/unemitted callback entries.
- During a burst, each animation frame reads raw scroll metrics. Every 100 ms the trace reports
  extrema, sample count, and direction reversals, preserving evidence of movement between snapshots.
  Row snapshots run at most every 250 ms: the mounted tail plus the largest measurement errors,
  at most eight rows. `selectedRowCount`/`mountedRowCount` make this sampling explicit.
- Rows record cached/actual height, layout height, relative top, width, offsetTop, transform/scale,
  logical/absolute indexes, partition/node identity, and removing-member counts. Member records map
  individual anonymous messages to expected/actual indexes whenever a selected row's membership
  changes (up to 16 members per row; `memberCount` exposes truncation). New runs resend membership.
- Live-message and deletion lifecycle evidence is also flushed outside bursts, including cooldown,
  so a bot's later self-deletion is not lost just because the geometry burst ended. This queue keeps
  at most 32 pending lifecycle records and flushes at most once per second while idle.
- Hiding the document pauses frame/row reads. Visibility/focus events and terminal elapsed time
  identify gaps; absence of a sample is not evidence of stable geometry. Disposal cancels all
  observer timers/listeners/frames. Existing file rotation and performance-log drop reporting apply.

`traceKind` decoding:

| Code | Meaning |
| --- | --- |
| 1 / 2 | Burst start / end |
| 3 | Per-frame scroll extrema and reversal summary |
| 4 | Application scrollTop assignment: requested, previous, and actual clamped value |
| 5 | Passive scroll event; `trusted` does not imply human input |
| 6 | Requested Virtuoso index scroll, alignment, offset, and smooth flag |
| 7 / 8 | Before-mutation / committed-list notification, including index/count changes |
| 9 / 10 | Real row resize / virtualizer total-height notification |
| 11 / 12 | Removal settling transaction started / released |
| 13 / 14 | Input category / document visibility or window focus change |
| 15 / 16 | Committed message upsert / received deletion event |
| 17 / 18 | Removal ghost created / expired, including timer deadline lag |
| 19 / 20 | Immediate removal / local deletion archive retained |
| 21 | Scroll-control snapshot: generation, follow mode, ownership, anchor, input window |
| 22 | Size returned to Virtuoso's itemSize callback, before it updates its size cache |
| 23 | Idle lifecycle queue truncation/drop count |

`writerKind`: `1` bottom pin, `2` latest animation, `3` latest approach,
`4` anchor correction, `5` resized-row correction, `6` jump animation, `7` target reveal,
`8` selection autoscroll, `9` selection return. Index commands are separately recorded as kind 6.
When a relative virtualizer correction is resolved through a measured anchor, its resulting
application write is recorded as kind 4. Browser anchoring, focus scrolling, and fallback virtualizer
writes remain observable as kind 5 / frame changes without a matching kind 4. Do not label an
unattributed movement as a definite browser or library write.

`inputKind`: wheel, keydown, pointerdown, pointerup, pointercancel = 1..5.
`keyKind`: ArrowUp, ArrowDown, PageUp, PageDown, Home, End, Space = 1..7; all other keys = 0.
`contentKind`: text, rich, media, file, sticker, service, unsupported = 1..7; other kinds = 0.
`mediaKind`: photo, video, animation, audio, voice = 1..5; other kinds = 0.
`scrollMode`: following, detached, restoring, navigating = 0..3.
`reconcileMode`: settle, track, motion = 0..2; no transaction = -1.

For deletion investigations, follow a `messageToken` from remote deletion through ghost expiry and
the commit/index records. Compare the same `rowToken` and `partitionToken` before/after mapping
changes, then compare kind 22 measurements to the next cached heights. Finally align application
writes, passive scroll changes, control ownership, and frame extrema. This distinguishes a wrong
cache mapping, genuine content resizing, repeated scroll correction, and a DOM-node replacement.

Anchor and explicit message navigation use longer quiet windows because virtual rows can mount several
frames after the target first appears.

## Required invariants

- A selected chat row, conversation header, and rendered message IDs always name the same destination.
- One click commits the destination; a second click is never part of the switching protocol.
- Ordinary switches never retain the source view; only the unpositioned destination list is hidden.
  Local jump/prepend snapshots retain their bounded, non-interactive lifecycle.
- `positioned` is emitted once per current request and only after its settlement callback.
- A following conversation remains visually motionless across idle frames.
- A detached conversation never moves because of a bottom-following notification.
- Async history results cannot restore an older selection or viewport command.

## Stable timeline partitions and visual readiness

Semantic sender/day grouping and virtual partition identity have different lifetimes.
The timeline projector reconciles against the last **committed** partitions for the same
account, conversation and view. New history is packed independently of existing partitions;
live messages can fill the final partition. Deleting a partition's first message does not
rename its surviving siblings. A sender/day change or an album topology change may split
the affected partition, but must not repack unrelated partitions. Albums remain atomic and
the four-message target continues to bound ordinary partitions and sender-avatar geometry.

Commit the projection reference in a layout effect. Do not mutate a global partition cache
during render: an interrupted render must not redefine the next committed view. Nested React
keys must use the same stable partition identity, and album identity must not depend on its
first loaded member.

Virtuoso measurements are reusable only when the ordered message-to-partition mapping,
message object versions, viewport width, language and geometry-affecting preferences still
match. Equal first/last message IDs and row counts are insufficient. A stable conversation
surface supplies width before the destination scroller mounts. Capture message versions
as weak references so size snapshots do not retain evicted history; keep at most 32 size
snapshots. Eviction does not remove semantic reading memory. On a mismatch, retain the
reading anchor and let the destination measure its actual layout.

`npm run test:performance:switch` builds an isolated production React/Mock benchmark
under ignored artifacts and performs 30 warm switches at 250ms intervals while editing.
Require zero long tasks, frame interval P95 below 22ms and maximum below 40ms,
synchronous click P95 below 16.7ms, editor processing P95 below 8ms, and first-frame
editor response P95 below 40ms. Unchanged warm text performs no line-rectangle reads.
Development runs enforce cache and behavior correctness; JSX development checks
make their timings unsuitable as production acceptance. These Chromium gates
do not prove native WebView2 or 240Hz acceptance; compare native builds against the
same account/history and retain separate blocking, positioning and visual release metrics.

Switch diagnostics count positioning only after both data readiness and a virtual range;
an early cached range cannot count the context wait a second time. `transitionDurationMs`
retains the full visual-response timeline; `presentationDurationMs` measures only the
post-positioning reveal and is used for bottleneck comparison. Presentation readiness waits
for the list opacity entrance and an uncovered painted frame, including reduced-motion behavior.
Standard production React omits Profiler callbacks: `reactProfiled=false` makes that absence
explicit and `frontendWorkDurationMs` is omitted instead of presenting projection alone as total work.

Context responses publish their history window and message rows atomically through the same
history-page merge path. Subscribers must never see a new context window without its rows.
Child text layout commits coalesce one viewport reconciliation in a microtask before paint;
the existing anchor/bottom owner still decides the correction against the final committed layout.
Read-only administrator labels remain cached for five minutes across conversation/discussion
remounts. Explicit refresh still bypasses freshness, and failed refreshes preserve existing labels.
Bubble sender maps contain only names and avatars and retain their identity across sidebar
counter/order updates. Download and action-menu handlers read current chat metadata when invoked,
so those sidebar changes cannot invalidate every visible bubble's callbacks.

Positioning feedback belongs to the viewport transaction. It may appear after a delay, but
must unmount in the same commit that publishes a positioned view. It has no independent
minimum lifetime or exit animation over destination messages. Three small loading dots use shared
motion tokens and become static with reduced motion; the positioned list fades in once without a
translation, per-row cascade, or geometry animation. The data-ready mark waits for a pending entry
target to become available, rather than reporting an unrelated cached window as ready.

Sidebar entries with cached messages or a missing unread boundary defer ordinary history refresh.
Their viewport-ready callback consumes one pending refresh intent, then yields a complete paint and
idle opportunity before starting it. A failed context read falls back to the available window and
still releases refresh. New navigation/account changes discard the intent; the store rechecks both
account and navigation generations after yielding. Empty entries still request their first page
immediately. A pending empty window cannot complete the presentation trace. An active cold
head requests 30 messages and can publish an advancing batch once it has at least 20.
Scrolling continues from the last emitted cursor. Warm recovery keeps the full request size.

Entry and reconnect accept at most one refresh page, then pause any unfinished recovery until reader
input. Independent reader cursors and resumable paused recovery remain intact. Child layout commits
leave an active reading-anchor loop to reconcile once per frame. A missing index has at most one
pending request for the same list, generation, message and offset; the mounted follow-up rejects stale
generations.

Image resource readiness survives virtual row remounts through bounded URL metadata. A
previously decoded image that is already loaded in the new element is revealed before paint
without replaying an entrance. A cache hit alone must never expose an unloaded or failed
element; stale source decodes must not publish readiness for a replacement.

Regression checks must include partial same-sender history pages at the production partition
size, deletion of a partition head, restored image opacity and node identity, source-decode
races, and loading/positioned handoff at both short and long response times. An unchanged
reading offset alone does not establish visual continuity.

The focused unit and browser tests cover command consistency, source-row isolation, unread-marker
settlement, repeated warm switching, bounded geometry reads, idle bottom stability, long-message edit
entry/cancel/save, and detached edit anchoring.

## History windows and recovery ownership

`ConversationHistory` owns separate refresh and reader cursors for each chat/topic. Transport calls
with an explicit `HistoryPageRequest` return the next cursor without consuming another window's
cursor. The existing history pager, message merge rules, deletion facts and sync generations remain
shared. A stale response cannot publish into a discarded scope or a new account/recovery generation.

The message cache is broader than the displayed timeline. A disjoint context loaded by search/reply
navigation has its own membership and older cursor. It remains cached while the latest timeline
excludes those context-only records. Normal pagination can admit returned records into the latest
timeline. Overlapping real server pages can join windows; numerical gaps between IDs cannot establish
or disprove continuity. Explicit navigation selects a window in the same transaction as its existing
viewport request. End/latest selects the latest window; jump return can select a cached context and
restore its original pixel offset. A context's local bottom is not the latest conversation window.

Newly loaded, restored and recovery-detached contexts expose `hasNewer` so downward wheel or keyboard
input can page from their newest covered message. Only confirmed server exhaustion or overlap with
the latest timeline ends that walk. Reusing an overlapping context preserves its confirmed exhaustion;
opening a context alone never starts a scan toward latest.

Recovery captures the recent server-message boundary before accepting new live updates. It refreshes
from the head until that boundary is returned/passed or the server confirms exhaustion. Distant
context membership is never a recovery target. Entry and reconnect request one head page. An unfinished
recovery preserves its cursor and publishes `recovery: paused`; it neither deletes unconfirmed messages
nor claims completion. Reentry/readiness callbacks cannot resume a paused scan. Explicit older loading
continues that repair from its committed cursor with a one-page budget per gesture, including retries
after a request failure. Taking manual ownership cancels a queued background retry. Reconnect reads
one fresh head page while preserving the unfinished boundary. Any accepted partial or stalled page
stays paused until the next gesture. Request failures before page acceptance have a bounded
three-attempt retry path using the existing retry queue. Switching accounts clears all window and
retry ownership. Reconnect retires requests but preserves reader
windows and their cursors.

A cold cache has no continuity guarantee: it may contain an old tail plus a newer head page saved
after an interrupted recovery. Validation must eventually walk through the oldest ordinary cached
message outside explicit contexts, rather than stopping at the newest cached ID; entry alone does
not authorize that scan. Further pages require reader input. After validation,
ordinary reconnects use the recent boundary again. An unfinished refresh keeps its original boundary
across further reconnects; accepting a newer page does not prove that the remaining gap is filled.

When the head page has not reached that boundary, older unconfirmed cache records move into an
existing-style context window. They remain available to saved reading anchors and are persisted via
`historyContexts`, but cannot appear immediately adjacent to the head page in the latest timeline.
Subsequent server pages admit them through the normal window merge. Upward loading resumes paused
or failed refreshes from the committed refresh cursor and coalesces with an active refresh. Pending
recovery keeps the latest window pageable even if its pre-disconnect reader had reached the oldest
message. Completion restores that reader's exhaustion state; it does not delete unconfirmed records.

Retained deletion archives have independent persistence and do not establish coverage of ordinary
server history. A restored chat can contain only 60 recent ordinary messages alongside much older
archives. Each window keeps its oldest covered message boundary; latest admits archives at or above
that boundary, and contexts also apply their newest boundary. Confirmed server exhaustion admits the
remaining older archives. Boundaries survive deletion of their original message, and retained copies
remain cached while outside the visible window. Explicit navigation can select a retained copy in a
separate context without treating the intervening history as loaded. A retained copy alone cannot
join distant server windows.

Reader pagination walks duplicate cached pages until it extends the displayed history, reaches a
confirmed end, stalls, or consumes its separate nine-page budget. Each accepted page commits its cursor;
an error can retry from that cursor, while account/recovery generations still reject stale pages.
This keeps a single upward gesture useful after restart without starting an unbounded cache scan.
Numeric reader cursors never move toward newer messages, including when an endpoint repeats a page.

Optional `historyContexts` in cache schema 4 preserves only membership present in the bounded saved
message cache. It contains no claim that an entire old cache is contiguous. Legacy caches remain
usable without this metadata; malformed optional metadata is ignored. Cache membership never takes
precedence over permanent deletion or a newer live edit.

The virtual index adapter derives from the last committed mapping. Following views preserve a
surviving bottom row; detached views preserve their reading anchor. Index/layout caches are written
only on commit. Structural changes establish a bounded bottom-follow transaction before mutation,
so list layout notifications reconcile that same owner before paint. Equivalent message refreshes
preserve existing message objects and arrays.

History diagnostics use `ui_history_data`: `purpose` 1 is recovery and 2 is reader pagination.
`stopReason` 1 means complete/page accepted, 2 stalled/no cursor progress, 3 inactive scope,
4 total budget reached and 5 request failure. `remainingBoundaryCount` is zero only when recovery
completed. These numeric fields are accepted by the native logging boundary; no message identifiers
or bodies are included.

The native pager caps each window at the requested number of distinct older messages. A response
may include the cursor message or omit it; the reserved boundary slot must never admit an extra older
message. Overflow remains for the next request, whose cursor is the last emitted message, preserving
continuity across short responses and both boundary conventions.

Regression coverage must include disjoint cached context plus repeated reconnects while idle at the
bottom, original visible DOM-node identity, every sampled frame's bottom distance, context/latest and
jump-return navigation, interrupted renders, bounded recovery continuation, independent reader
cursors, restart membership and deleted recovery boundaries. Final scroll position alone is not an
adequate assertion for this failure mode.

## Persistent snapshot capacity

Native persistence serializes each primary record with its own backup/temporary-file
rotation. Independent snapshot, account-registry and metadata records must not share a
transaction lock: decrypting, validating or syncing a large cache must not delay small
read-state/activity records. The lock registry holds weak references and no disk I/O.
Metadata read/write and saved-download lookup commands run their blocking work on the
native blocking pool, including path resolution and validation, rather than the window
event thread. Keep durable-write errors, account ownership checks and recovery copies.

WebView long-task/frame logs cover renderer work, not time spent waiting for the native
window/IPC queue. Investigate reported multi-second freezes with native round-trip timing
and input/presentation readiness as well as JS CPU profiles. A quiet request interval or
a warm-switch benchmark alone cannot validate cold entry or return after idle. The
production switch benchmark supports `NOTGRAM_SWITCH_COLD_TEST=1` to exercise fresh
conversations and a return after a full minute of idle without using a real account.

The native media registry is also shared with synchronous chat-focus commands. Asset
policy checks must snapshot applicable restrictions and release that registry before
resolving filesystem paths. Ordinary files must not trigger a scan/canonicalization of
all observed files on every thumbnail request. Keep canonical-alias matching, export
denials, expiry deadlines and account/session revocation checks intact.

Folder membership, creation, rename and deletion complete when the current account's transport
and Store confirm the result. A subsequent snapshot failure marks cache health invalid without
turning that confirmed result into an operation failure. Account changes invalidate late folder
completions, including pending-state cleanup.

Snapshots keep users referenced by persisted chats, ordinary/retained messages, embedded reply and
forward identities, reactions, service events, rich-text mentions, profiles, forum topics and unsent
content. Unrelated users accumulated during a long session stay in the live Store but are omitted
from the next snapshot. Cached profile members already carry their own identity data.

Before native staging, measure the empty-array header and 64-item UTF-8 chunks against the native
50,000-record / 64 MiB limits, reserving 64 KiB for native header metadata. Yield during measurement
to keep the UI responsive. If needed, discard rebuildable previews, picker data, profiles, forum
metadata and ordinary history; recompute user references after each removal. Dropping history also
invalidates its saved context membership. Never trim deletion archives, drafts, attachment manifests,
outbox records, chat membership or their remaining user identities to satisfy this budget. Necessary
records exceeding the limits reject the new write before staging, leaving the previous file and
the live records intact. This bounded snapshot is not an unbounded archive database.

Native staging distinguishes inactivity expiry, byte capacity and record capacity. Rejected chunks
do not consume staging budget, and only a complete committed transaction replaces the persisted file.

## Ordinary history retention

The in-memory Store trims ordinary history per chat at 2,400 messages, targeting 2,000
with hysteresis. A detached reader keeps a contiguous interval around its actual visible
anchor plus 300 recent messages. Mounted rows, selected/action/reply/edit targets, draft
reply targets, recovery boundaries, pending/failed sends and complete media albums are
protected. Deletion archives retain their independent persistence and are not counted
against this ordinary-message budget. Protected records can temporarily exceed it.

Positioning and pending history transactions defer eviction; the existing snapshot-write
callback retries after positioning. Viewport registrations contain live getters, not DOM
nodes or message arrays, and dispose when their conversation unmounts. Account reset
clears them. Inactive conversations use the recent tail; a saved reading position outside
that tail is restored through the existing message-context loader.
An open channel-discussion panel temporarily protects its source and thread caches: that
panel has a separate thread-pagination owner. Closing it allows the ordinary policy to
resume; this change does not replace its pagination or trim its displayed comment list.

The aggregate cache budget is 10,000 ordinary messages across at most 100 histories,
including dormant forum chats. A deletion archive does not exempt the rest of its chat:
retain only local records, pending/failed sends, draft reply targets and their complete
albums when reclaiming a dormant history. Mounted readers, the active chat, outbox owners
and loading ordinary/topic windows remain protected. Protected local-only containers may
exceed the conversation count, while ordinary records still yield to the budget.
Reset discarded topic memberships and native cursors
together; retained raw-message references stay available. Reopening uses the existing
context/refresh pagination without treating eviction as permanent deletion.

Eviction commits the message array and history-window membership together. It releases
ordinary file indexes, downstream download indexes and native raw-message/file indexes,
without deletion tombstones or removing locally retained copies. Empty context membership
is discarded; surviving disjoint intervals never become adjacent in one timeline.

Removing an older prefix resets the reader cursor to the surviving oldest message and
reopens older pagination. A reader interval with an evicted newer suffix exposes `hasNewer`;
downward input within one viewport requests one newer page. Negative TDLib history offsets
are shared by ordinary chats and forum topics. Short responses are walked back to the
starting boundary before publication, and one empty response does not prove exhaustion.
The controller captures latest membership before the request, since native publication
can precede its result. Overlap rejoins the intervals; End/latest selects the retained tail.

Regression coverage includes repeated live updates, hundreds of older/newer pages,
frame-by-frame reading stability, native early publication, short/empty newer responses,
file/raw-index release, archive/send/draft/album protection and reload after eviction.

## Private chat history deletion

The confirmation defaults to deleting only the current user's history. Deleting for both sides
requires an explicit checkbox selection and `chat.canDeleteForAllUsers === true`, mapped from TDLib's
`can_be_deleted_for_all_users`. The self-only and both-sides capabilities are independent; missing
capabilities authorize neither scope. An open confirmation retains its selected scope through
permission changes and failed attempts. Losing permission disables confirmation without silently
changing scope, and the user can still deselect the both-sides option.

The store checks the selected scope, and the native transport refreshes `getChat` before sending
`deleteChatHistory(remove_from_chat_list=true, revoke=forEveryone)`. The Rust request validator requires
an explicit boolean `revoke`; group/channel destruction via `deleteChat` remains unavailable.
Both scopes share the existing history-deletion boundary, retained-copy cleanup, account-generation
checks and protection for messages newer than the deleted history. Mock deletion validates scope and
local cleanup; another account's server history requires native integration verification.

## Cached message media identity

TDLib numeric file IDs are runtime handles, not persistent media identities. Both snapshot writing
and legacy snapshot migration clear main/thumbnail IDs and transfer flags from ordinary messages,
deletion archives, quoted messages, and nested article media. Remote IDs, unique IDs, and existing
local preview paths survive. A downloaded flag without a local path is not restorable readiness.

When the account is ready and online, `MediaFileRestorer` resolves persistent identities for the
selected conversation and deletion archives. Inactive ordinary conversations wait until selection.
Committed message events feed incremental discovery; selecting a visited chat never rescans all
archives. Lookups share in-flight remote IDs and run with at most four workers. New selections
promote their queued work, while every fourth dispatch reserves capacity for another chat's work.
An offline interval preserves in-flight results and unfinished patches for the same operation to
resume. Failed identities may retry on reconnection; successful bindings are reused in a bounded
runtime cache. Missing, failed, or mismatched identities may refresh a live source message once per
connection attempt. Deleted and pending messages cannot use that fallback.

File lookup, download, stream and send ownership use the account/TDLib session generation, not the
chat hydration generation. Switching conversations must not discard a valid file response. A runtime
replacement cancels old work distinctly from an unavailable file and never triggers missing-file
fallback. Navigation and reply hydration retain their separate conversation ownership checks.

`MessageFileIndex` follows committed message reset/upsert/replace/remove events. A `file.updated`
event reaches ordinary cached messages even when they are absent from the transport's raw history
index. Match the numeric handle and available persistent identity before applying progress, local
paths, or completion. Unchanged file updates preserve object identity. Ordinary media follows TDLib
cache eviction; only deletion archives retain their independently owned local copies.

Restoration and transfer patches merge against the latest message and coalesce main/thumbnail
updates before committing. Batches contain at most 32 changed messages, with a cooperative 2 ms
budget and actual task/frame yields, including across immediately fulfilled promises. Reuse history
positions, retention counts and expiration deadlines for file-only changes. Only differences in the
snapshot projection schedule persistence: runtime handles and transient progress alone do not.
Local paths and persistent identities still schedule a save. An unchanged source-message refresh
does not publish or write a snapshot.

The native transport publishes file state through `file.updated` only, rather than also mapping,
publishing and hydrating the same messages again. Raw message file patches remain ordered, read the
latest raw content, and finish in budgeted tasks; edits and deletions win while that work yields.
Avatar updates use reverse file-to-owner indexes instead of scanning every chat and user.

Media restoration does not change history membership, ordering, deletion facts, or viewport ownership.
It does not scan every conversation on each file update. Automatic download still follows the user's
media type and size preferences after a current handle is bound.

Native save failures keep their concrete IPC error in operation feedback. The native
`download_save_failed` log records only a fixed reason category, never paths, filenames, or raw OS
errors. Cache-root validation and export restrictions remain enforced.

Regression coverage includes legacy cache migration, repeated restart, automatic/manual download
without raw history hydration, independent thumbnail completion, nested/reply media, cache eviction,
account-generation cancellation, and concrete save failure feedback.

## Background update delivery

The native receive loop owns an ordered update queue for each main/settings WebView. Events only
wake the consumer; their payload never contains TDLib records. The consumer leases at most 64 records
and acknowledges a packet only after applying every record. Native read retries replay an unacknowledged
lease. Frontend application faults stop the stream instead of replaying a partially applied packet.
Closing a window or replacing its account session retires that window's stream; late closes cannot
retire a replacement stream. Reconnection retains the stream and ordinary sync-generation rules.

A suspended consumer spills ordered queue chunks beyond 512 records or 1 MiB of serialized content
to DPAPI-protected temporary files. This bounds the active memory buffer, with a separate bounded
reading chunk and one lease; it is not a total process-memory limit. Windows delete-on-close handles
remove spool contents even on process exit. Spill failures retain the current records and backpressure
the native receive loop. New messages, edits and deletions are never coalesced or dropped to reduce lag.

The frontend applies each lease in approximately 2 ms slices, yielding a macrotask between slices and
packets. The budget is cooperative: a single update cannot be preempted. Native receive diagnostics
include pending records, in-flight records and acknowledged batches. Optional UI diagnostics report
queue age and delivery duration separately from synchronous processing time.

Native connection recovery owns actual system-wake and network detection. Browser focus, visibility
and timer drift request only a non-forced check; background throttling alone must not reset a healthy
TDLib connection. Overlapping folder refreshes share chat lookups within the current sync generation.
Hidden folder warmup waits for a visible document and the selected list to finish loading.

Receiving a live update does not authorize a desktop notification. Public previews and linked
channel discussion groups can receive updates without membership. Notification eligibility requires
a known chat, and groups/channels require server-mapped `isMember === true`; private chats need no
membership flag and Saved Messages never notify. Check membership before resolving forum topics and
again against current state after the lookup, so leaving a group during the request cannot leak an
alert. Keep these updates in message history and discussion views; membership gates presentation,
not update delivery, and a followed channel has its own membership independent of its discussion group.

Desktop notification presentation uses an app-owned, initially hidden WebView2 window. Rust owns its
queue and revision; serialize create/show/dismiss operations so concurrent alerts cannot create a
duplicate window or hide a newer queue. Create the window before accepting a request, and retain
accepted items even when the change event fails. Frontend ingress retries rejected requests at most
twice, abandoning an older retry when the same account/chat/topic receives a newer request.

The child subscribes before reading its initial snapshot, and reads again on visibility changes and
every two seconds as a missed-event fallback. Ignore equal or older revisions so polling does not
rerender cards or renew their lifetime. Native optional avatar paths may be null; text limits count
Unicode scalars on both sides. Bound the final combined title/body to 200/1000 scalars before invoking
Rust, preserving complete surrogate pairs when truncating.

Showing the child must never depend on `requestAnimationFrame`: a hidden WebView can suspend frames.
Measure its committed DOM immediately, retry failed native shows with delays capped at five seconds,
and start each item version's ten-second dismissal timer only after a successful show. Failed dismiss
commands leave the native item available for a later retry. Delivery diagnostics record only numeric
phase (0=create, 1=enqueue/event, 2=show), success, queue revision and visible count; never include routes,
preview text, avatar paths or raw error strings. Browser tests simulate paused frames and lost events;
actual Windows visibility, monitor changes, sleep/wake and sound still require native acceptance.

Regression coverage includes ordered new/edit/delete bursts through encrypted overflow, acknowledgement
and I/O retry behavior, session disposal, and user input while a large backlog is still being applied.

## Local reading without remote receipts

`blockReadReceipts` is an opt-in application preference. `withLocalReadState` routes normal chat,
forum topic, discussion, mention and reaction reads to durable local state while it is enabled.
Channel visibility must not call `viewMessages` in this mode: TDLib reads history sources even
with `force_read=false`. Keep `openChat`/`closeChat` subscriptions for channel updates. The TDLib
request boundary rechecks the preference after asynchronous preparation; a retired request is
handled locally without pretending that the server acknowledged it. Already sent requests cannot
be withdrawn. Turning the preference off does not upload a backlog; subsequent ordinary reading
can advance the server boundary normally.

The encrypted `notgram:local-read-state:v1` account metadata stores read cursors, per-scope effective
counts, and sparse mention/reaction acknowledgements. It loads before either cache restoration or
TDLib connection. Account, chat and topic identities are separate; numeric IDs compare without
floating-point conversion. Removing an account removes these records through the existing metadata
cleanup. Media cleanup, message retention and UI-cache rebuilds must preserve them. Cache counts
are already projected and must never be fed back as raw server counts.

TDLib snapshots remain unchanged. Chat-list pages, message/history/search results and live events
receive the local projection before entering the Store. Sidebar totals, mention navigation,
notification filtering and conversation entry therefore share the same effective state. Forum
reads use this projection instead of also deducting through `ForumUnreadState`. Whole-group reads
cover topics; a topic read must not clear another topic. Outgoing delivery receipts remain remote.

An aggregate server count minus a fixed historical offset is insufficient after offline arrivals,
deletion or another device's reads. Private read-only pagination reconciles messages beyond the
effective cursor, with independent topic boundaries and sparse attention filters. It never emits
history into the timeline, advances a reader cursor or sends a read request. At most two chats
reconcile concurrently and pages yield to the event loop. Commit only a complete pass within the
same account and unread revision; preserve the previous effective count on failure or stalled
pagination, and retry on an update/reconnection. Repeated history records do not animate as new
messages. Reaction acknowledgements include sender/type identity so a different reaction on the
same message remains visible.

Local topic count publications carry `source: "local"`. Apply their projected fields in the Store
without scheduling a remote topic refresh: list results can hydrate replies and otherwise feed
back into another unread recount. Publish only changed effective counts and persist local read
metadata only when its serialized value changes. Remote topic updates retain the normal refresh
path. Repeated live, history and topic-preview snapshots must preserve hydrated reply content for
the same referenced chat/message; explicit content, a changed reference or removal takes precedence.

Regression coverage includes all remote read entry points, activation during a queued request,
restart after UI-cache deletion, multiple offline pages, duplicate updates, remote deletion/reads,
independent topic and whole-forum reads, mention restoration, changed reactions, corrupted durable
records and account switches with requests in flight. Browser coverage checks 1366px/390px restart
badges for both zero and new offline messages, and the standalone settings preference.

## Unread mention navigation

With remote receipts enabled, the TDLib chat mention count and per-message unread flags own mention state.
Local receipt blocking applies the durable projection described above. The conversation
attention index is a navigation index, not a second unread authority. Restore explicit unread
mentions from cached snapshots and history pages; an old reply to an outgoing message alone does
not establish unread state. Live replies keep their existing local attention behavior.

The sidebar retains its attention badge when ordinary unread messages reach zero. The conversation
button includes mentions reported by the chat count even before their IDs have been loaded. Recover
those IDs through the existing unread-mention search on entry, count changes and reconnection;
coalesce requests and allow a click to retry. Search recovery must not expand the current history
window or mark messages read. Navigation loads the selected message's context through the existing
viewport owner and discards a delayed jump after another navigation or account change.

Only visible message rows in the active, visible window submit mention reads. Retained sidebar or
search focus and message selections do not block these reads or transfer focus to the composer.
Hidden or inert history surfaces, including those behind modal dialogs, keep their unread state.
Start mention visibility observation only after entry positioning reveals the list and while the
mobile conversation is open. Recreate it when either state becomes available: removing `inert` or
`visibility: hidden` need not change intersection geometry or produce another focus event.
A successful view request does not itself clear a server-backed mention: retain the entry until
TDLib reports the read, including when its reaction is acknowledged first. A zero chat mention
count clears known mention flags and entries
without consuming unrelated local replies or reactions. Late searches cannot overwrite newer
message state, restore deleted messages, or cross account generations; a reduced aggregate count
also invalidates a search snapshot that could contain a remotely read, uncached message.

## Local user blocking

Each account stores a per-user display mode with the existing local block record. Missing or
unknown modes retain the original `mask` behavior. Masking uses animal identities in groups and
discussions and supports the existing temporary reveal scopes. Sender tags and album captions
remain in layout while concealed; revealing a message or sender must not resize those surfaces.
Overlapping real-name and alias sizing spans reserve the wider identity before and after a reveal,
so short real names cannot clip the animal alias or change the bubble width.
Successful native metadata writes broadcast only the changed key; other windows reload the
durable records and notify their existing subscribers. A delayed reload cannot replace a newer
local edit. This keeps mode changes in the independent settings window visible in the chat window.

The `hide` mode excludes incoming messages before timeline grouping and virtualization, including
private chats, topics, discussion threads and the pinned view. It has no placeholder or reveal
override. Search results, shared media, media-viewer navigation, reply previews, draft/action
targets and chat-list previews must apply the same exclusion. Keep source messages available for
history synchronization and reply-sender resolution; display filtering must not delete server or
cached history. Changing back to masking or unblocking restores the original records.

Blocked unread reactions are filtered synchronously before attention indexing and rendering,
independently of remote read completion or failure. Precise unread sender metadata takes
precedence over older aggregate participants. Mixed or unknown unread senders preserve their
attention entry. Since TDLib's reaction read command is chat-wide, automatically issue it only
when all known unread reactions belong to blocked senders and the known message count covers the
server count; otherwise retain unrelated unread reactions until the existing visibility read path
can acknowledge them.

## Centered conversation notices

TDLib service events retain a small, whitelisted display model in `MessageContent.event`:
actor/member identities, readable event fields, related-message targets, and optional existing
local/minithumbnail photos. Never persist payment credentials, Passport payloads, gift redemption
codes, or Web App data in this model. Legacy service text/member IDs remain readable.

`presentServiceEvent` localizes events at render time and keeps person and message references
structured. `ServiceMessageContent` renders names in bold without underlines, supports existing
profile/message navigation, and folds secondary information into details. Name substitution must
not interpret user text as markup or template slots. Local user aliases apply to every identity,
and related-message summaries must not expose locally blocked content. Unknown message types use
a friendly fallback without protocol identifiers. Retained deleted service records explain their
state in a tooltip and accessible description instead of adding another visible line.

Timeline dates, floating dates, service messages, loading notices, and empty states share the
`conversation-notice` style and theme token. The token is blended with the canvas in advance so
floating notices keep the same color over messages or media. Floating notices use the measured
timeline center, accounting for scrollbar gutters and interface scaling; the alignment observer
never writes scroll position. Channel/discussion service rows reserve no avatar column and cannot
inherit channel-post bubble styles.

Regression coverage includes the pinned TDLib service-type inventory, event-specific wording and
amounts, multilingual names/details, local privacy, related-message navigation, photo fallback,
long names, light/dark themes, narrow windows, and alignment at 100% and 125% interface scale.
