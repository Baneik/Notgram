import type { CachedHistoryContext, ChatHistoryPage, HistoryPageRequest, Message } from "../telegram/types";
import { SyncRetryQueue } from "../telegram/syncRetryQueue";
import { historyScopeKey } from "../telegram/conversationTarget";
import { compareMessages, reachedCachedHistoryBoundary } from "./telegramStore.messages";

// Entry and reconnect refresh the head; older repair requires reader input.
export const HISTORY_REFRESH_PAGE_BUDGET = 1;
export const HISTORY_READER_PAGE_BUDGET = 9;
const HISTORY_RETRY_BUDGET = 3;
type HistoryBoundary = Pick<Message, "id" | "sentAt">;

const serverMessage = (message: Message) => !message.isLocallyDeleted &&
  !message.isPending && message.delivery !== "sending" && message.delivery !== "failed";

export interface HistoryWindowView {
  id: string;
  /** Context-only records remain cached without entering the latest timeline. */
  excludedIds: ReadonlySet<string>;
  messageIds?: ReadonlySet<string>;
  /** Archives do not establish coverage of the surrounding server history. */
  oldest?: HistoryBoundary;
  newest?: HistoryBoundary;
  hasMore?: boolean;
  hasNewer?: boolean;
}

export interface ConversationHistoryState {
  loading: boolean;
  background?: boolean;
  hasMore: boolean;
  initialized: boolean;
  view?: HistoryWindowView;
  recovery?: "refreshing" | "complete" | "paused" | "failed";
}

export interface HistoryPatch {
  chatId: string;
  topicId?: string;
  state: ConversationHistoryState;
}

export { historyScopeKey };

export const projectHistoryWindow = (messages: Message[], view?: HistoryWindowView) => {
  if (!view) return messages;
  const projected = messages.filter(message => {
    const member = view.messageIds ? view.messageIds.has(message.id) : !view.excludedIds.has(message.id);
    if (!message.isLocallyDeleted) return member;
    if (view.messageIds?.has(message.id)) return true;
    return (view.hasMore === false || Boolean(view.oldest && compareMessages(message, view.oldest) >= 0)) &&
      (!view.messageIds || Boolean(view.newest && compareMessages(message, view.newest) <= 0));
  });
  return projected.length === messages.length ? messages : projected;
};

interface Window {
  id: string;
  ids: Set<string>;
  cursor?: string;
  hasMore: boolean;
  hasNewer?: boolean;
  failures?: number;
  loading?: boolean;
  oldest?: HistoryBoundary;
  newest?: HistoryBoundary;
}

const extendRange = (window: Window, messages: Message[]) => {
  for (const message of messages) {
    if (!window.oldest || compareMessages(message, window.oldest) < 0) {
      window.oldest = { id: message.id, sentAt: message.sentAt };
    }
    if (!window.newest || compareMessages(message, window.newest) > 0) {
      window.newest = { id: message.id, sentAt: message.sentAt };
    }
  }
};

interface Refresh {
  boundary: Set<string>;
  detachedIds?: Set<string>;
  cursor?: string;
  pages: number;
  pageBudget: number;
  failures: number;
  advancesReader: boolean;
  ownedCursor?: string;
}

interface Scope {
  chatId: string;
  topicId?: string;
  latest: Window;
  contexts: Map<string, Window>;
  selected: Window;
  excluded: Set<string>;
  needsRefresh: boolean;
  validated?: boolean;
  refresh?: Refresh;
  targetId?: string;
  view?: HistoryWindowView;
  firstPage?: { promise: Promise<void>; resolve: () => void };
}

interface HistoryHost {
  acceptsServerId?: (chatId: string, messageId: string) => boolean;
  online: () => boolean;
  active: (chatId: string, topicId?: string) => boolean;
  messages: (chatId: string, topicId?: string) => Message[];
  state: (chatId: string, topicId?: string) => ConversationHistoryState | undefined;
  publish: (chatId: string, topicId: string | undefined, state: ConversationHistoryState, page?: Pick<ChatHistoryPage, "messages">) => void;
  request: (chatId: string, topicId: string | undefined, request: HistoryPageRequest) => Promise<ChatHistoryPage>;
  error: (error: unknown, topicId?: string) => void;
  diagnostic: (chatId: string, details: Record<string, number | boolean>) => void;
}

/** Owns refresh and reader cursors independently. A context read is never a
 * request to scan the gap between that context and the latest messages. */
export class ConversationHistory {
  private scopes = new Map<string, Scope>();
  private pending = new Map<string, Promise<void>>();
  private generation = 0;
  private retries: SyncRetryQueue;

  constructor(private readonly host: HistoryHost) {
    this.retries = new SyncRetryQueue(host.online);
  }

  private scope(chatId: string, topicId?: string, rows = this.host.messages(chatId, topicId)) {
    const key = historyScopeKey(chatId, topicId);
    let scope = this.scopes.get(key);
    if (!scope) {
      const messages = rows.filter(serverMessage);
      const latest: Window = { id: "latest", ids: new Set(messages.map(message => message.id)), hasMore: true };
      extendRange(latest, messages);
      scope = { chatId, topicId, latest, selected: latest, contexts: new Map(), excluded: new Set(), needsRefresh: true };
      this.scopes.set(key, scope);
    } else {
      extendRange(scope.latest, rows
        .filter(message => !scope!.excluded.has(message.id) && serverMessage(message)));
    }
    return scope;
  }

  private current(scope: Scope, generation: number) {
    return generation === this.generation && this.scopes.get(historyScopeKey(scope.chatId, scope.topicId)) === scope;
  }

  private settleFirstPage(scope: Scope) {
    const first = scope.firstPage;
    if (!first) return;
    scope.firstPage = undefined;
    first.resolve();
  }

  cachedContexts(messages: Message[]): CachedHistoryContext[] {
    const cached = new Map<string, Set<string>>();
    for (const message of messages) {
      const ids = cached.get(message.chatId) ?? new Set<string>();
      ids.add(message.id);
      cached.set(message.chatId, ids);
    }
    return [...this.scopes.values()].flatMap(scope => [...scope.contexts.values()].flatMap(window => {
      const messageIds = [...window.ids].filter(id => scope.excluded.has(id) && cached.get(scope.chatId)?.has(id));
      const target = window.id.startsWith("context:") ? window.id.slice("context:".length) : undefined;
      const targetId = target && messageIds.includes(target) ? target : messageIds[0];
      return messageIds.length ? [{ chatId: scope.chatId, topicId: scope.topicId, targetId, messageIds }] : [];
    }));
  }

  restoreContexts(contexts: CachedHistoryContext[], rows: ReadonlyMap<string, Message[]>) {
    const restored = new Set<Scope>();
    for (const context of contexts) {
      const items = (rows.get(context.chatId) ?? []).filter(message => !context.topicId || message.topicId === context.topicId);
      const ids = new Set(context.messageIds);
      const messages = items.filter(message => ids.has(message.id));
      if (!messages.length) continue;
      const scope = this.scope(context.chatId, context.topicId, items);
      const window: Window = { id: `context:${context.targetId}`, ids: new Set(messages.map(message => message.id)),
        cursor: messages[0]?.id, hasMore: true, hasNewer: true };
      extendRange(window, messages);
      scope.contexts.set(window.id, window);
      scope.excluded = new Set([...scope.excluded, ...window.ids]);
      scope.latest.oldest = scope.latest.newest = undefined;
      extendRange(scope.latest, items
        .filter(message => !scope.excluded.has(message.id) && serverMessage(message)));
      restored.add(scope);
    }
    return [...restored].map(scope => this.patch(scope));
  }

  private patch(scope: Scope): HistoryPatch {
    return { chatId: scope.chatId, topicId: scope.topicId, state: this.stateFor(scope) };
  }

  private acceptedPage(chatId: string, page: ChatHistoryPage): ChatHistoryPage {
    const accepts = this.host.acceptsServerId;
    if (!accepts) return page;
    // A deleted row may still be the transport's pagination cursor. It must
    // not establish overlap or become a member of a detached window again.
    return {
      ...page,
      messageIds: page.messageIds.filter(id => accepts(chatId, id)),
      messages: page.messages?.filter(message => message.chatId === chatId && accepts(chatId, message.id)),
      nextFromMessageId: page.nextFromMessageId ?? page.messageIds.at(-1),
    };
  }

  private view(scope: Scope): HistoryWindowView {
    const ids = scope.selected === scope.latest ? undefined : scope.selected.ids;
    const { oldest, newest } = scope.selected;
    const hasMore = scope.selected.hasMore || (scope.selected === scope.latest && Boolean(scope.refresh));
    if (scope.view?.id === scope.selected.id && scope.view.excludedIds === scope.excluded && scope.view.messageIds === ids &&
      scope.view.hasNewer === scope.selected.hasNewer &&
      scope.view.oldest === oldest && scope.view.newest === newest && scope.view.hasMore === hasMore) return scope.view;
    scope.view = { id: scope.selected.id, excludedIds: scope.excluded, messageIds: ids, oldest, newest, hasMore, hasNewer: scope.selected.hasNewer };
    return scope.view;
  }

  private publish(scope: Scope, patch: Partial<ConversationHistoryState> = {}, page?: Pick<ChatHistoryPage, "messages">) {
    this.host.publish(scope.chatId, scope.topicId, this.stateFor(scope, patch), page);
  }

  private stateFor(scope: Scope, patch: Partial<ConversationHistoryState> = {}): ConversationHistoryState {
    const previous = this.host.state(scope.chatId, scope.topicId);
    const view = this.view(scope);
    return {
      loading: false, initialized: previous?.initialized ?? false,
      ...previous, ...patch, hasMore: view.hasMore!, view,
      ...(scope.selected.loading ? { loading: true, background: false } : {}),
    };
  }

  clear() {
    this.generation++;
    this.retries.clear();
    this.pending.clear();
    for (const scope of this.scopes.values()) this.settleFirstPage(scope);
    this.scopes.clear();
  }

  invalidate() {
    this.generation++;
    this.retries.clear();
    this.pending.clear();
    for (const scope of this.scopes.values()) {
      this.settleFirstPage(scope);
      scope.needsRefresh = true;
      const previous = scope.refresh;
      scope.refresh = { boundary: previous?.boundary ?? this.refreshBoundary(scope), pages: 0,
        pageBudget: HISTORY_REFRESH_PAGE_BUDGET, failures: 0,
        detachedIds: previous?.detachedIds,
        advancesReader: !scope.latest.cursor || Boolean(previous?.advancesReader && previous.ownedCursor === scope.latest.cursor),
        ownedCursor: scope.latest.cursor };
      for (const window of [scope.latest, ...scope.contexts.values()]) {
        window.loading = false;
        window.failures = 0;
      }
      this.publish(scope, { loading: false, background: false, recovery: undefined });
    }
  }

  discard(chatId: string) {
    this.retries.clearMatching(key => key === chatId || key.startsWith(`${chatId}:`));
    for (const [key, scope] of this.scopes) {
      if (scope.chatId !== chatId) continue;
      this.settleFirstPage(scope);
      this.scopes.delete(key);
      for (const pendingKey of this.pending.keys()) {
        if (pendingKey.startsWith(`${key}:`)) this.pending.delete(pendingKey);
      }
    }
  }

  protectedIds(chatId: string) {
    return [...this.scopes.values()].filter(scope => scope.chatId === chatId)
      .flatMap(scope => [...scope.refresh?.boundary ?? [], ...(scope.targetId ? [scope.targetId] : [])]);
  }

  /** Cache eviction is not deletion. Keep each surviving contiguous interval
   * independently pageable, and drop membership IDs along with message objects. */
  retain(chatId: string, previous: Message[], kept: Message[], anchorId?: string) {
    const patches: HistoryPatch[] = [];
    const keptIds = new Set(kept.map(message => message.id));
    for (const scope of this.scopes.values()) {
      if (scope.chatId !== chatId) continue;
      const scoped = previous.filter(message => (!scope.topicId || message.topicId === scope.topicId) && serverMessage(message));
      const latest = scoped.filter(message => !scope.excluded.has(message.id));
      const survivingRuns = (source: Message[]) => {
        const runs: Message[][] = [];
        let run: Message[] = [];
        for (const message of source) {
          if (keptIds.has(message.id)) run.push(message);
          else if (run.length) { runs.push(run); run = []; }
        }
        if (run.length) runs.push(run);
        return runs;
      };
      const runs = survivingRuns(latest);
      const tail = runs.at(-1) ?? [];
      const wasLatest = scope.selected === scope.latest;
      const selectedAnchor = anchorId ?? scope.targetId;
      const reading = selectedAnchor ? runs.find(items => items.some(message => message.id === selectedAnchor)) : undefined;
      const resetRange = (window: Window, items: Message[], source?: Message[]) => {
        const oldest = source?.[0] ?? window.oldest;
        const newest = source?.at(-1) ?? window.newest;
        const lostPrefix = oldest && items[0] && compareMessages(items[0], oldest) > 0;
        const lostSuffix = newest && items.at(-1) && compareMessages(items.at(-1)!, newest) < 0;
        window.ids = new Set(items.map(message => message.id));
        window.oldest = window.newest = undefined;
        extendRange(window, items);
        if (lostPrefix) { window.cursor = items[0]?.id; window.hasMore = true; }
        if (lostSuffix) window.hasNewer = true;
      };
      for (const [key, window] of [...scope.contexts]) {
        const runs = survivingRuns(scoped.filter(message => window.ids.has(message.id)));
        const selectedRun = runs.find(items => items.some(message => message.id === selectedAnchor)) ?? runs.at(-1);
        if (!selectedRun) { scope.contexts.delete(key); continue; }
        const original: Window = { ...window };
        resetRange(window, selectedRun);
        for (const items of runs.filter(items => items !== selectedRun)) {
          const part: Window = { ...original, id: `retained:${items[0].id}` };
          resetRange(part, items);
          scope.contexts.set(part.id, part);
        }
      }
      resetRange(scope.latest, tail, latest);
      scope.latest.hasNewer = false;
      for (const items of runs.slice(0, -1)) {
        const id = `retained:${items[0].id}`;
        const window: Window = { id, ids: new Set(items.map(message => message.id)),
          cursor: items[0].id, hasMore: true, hasNewer: true };
        extendRange(window, items);
        scope.contexts.set(id, window);
        if (wasLatest && reading === items) scope.selected = window;
      }
      if (scope.selected !== scope.latest && !scope.contexts.has(scope.selected.id)) scope.selected = scope.latest;
      scope.excluded = new Set([...scope.contexts.values()].flatMap(window => [...window.ids]));
      if (scope.refresh?.detachedIds) scope.refresh.detachedIds = new Set([...scope.refresh.detachedIds].filter(id => keptIds.has(id)));
      scope.view = undefined;
      patches.push(this.patch(scope));
    }
    return patches;
  }

  newer(chatId: string, topicId?: string) {
    const scope = this.scope(chatId, topicId);
    const window = scope.selected;
    if (!window.hasNewer || !window.newest || window.loading) return Promise.resolve();
    const generation = this.generation;
    return this.run(`${historyScopeKey(chatId, topicId)}:newer`, async () => {
      window.loading = true;
      this.publish(scope, { loading: true, background: false });
      try {
        // Native transports can publish the fetched records before resolving
        // the page. Those new records are not evidence of overlap with latest.
        const latestIds = new Set(this.host.messages(chatId, topicId)
          .filter(message => !scope.excluded.has(message.id) && serverMessage(message)).map(message => message.id));
        const result = await this.host.request(chatId, topicId, { purpose: "newer", fromMessageId: window.newest!.id });
        if (!this.current(scope, generation)) return;
        const page = this.acceptedPage(chatId, result);
        window.ids = new Set([...window.ids, ...page.messageIds]);
        extendRange(window, page.messages ?? this.host.messages(chatId, topicId).filter(message => page.messageIds.includes(message.id)));
        window.hasNewer = page.hasMore;
        window.loading = false;
        if (page.messageIds.some(id => latestIds.has(id))) {
          scope.contexts.delete(window.id);
          scope.excluded = new Set([...scope.excluded].filter(id => !window.ids.has(id)));
          extendRange(scope.latest, [...this.host.messages(chatId, topicId).filter(message => window.ids.has(message.id)), ...page.messages ?? []]);
          scope.latest.cursor = window.cursor;
          scope.latest.hasMore = window.hasMore;
          if (scope.selected === window) scope.selected = scope.latest;
        } else scope.excluded = new Set([...scope.excluded, ...page.messageIds]);
        this.publish(scope, { loading: false }, page);
      } catch (error) {
        if (!this.current(scope, generation)) return;
        window.loading = false;
        this.host.error(error, topicId);
        this.publish(scope, { loading: false });
      }
    });
  }

  /** Navigation selects a window synchronously with its viewport request. */
  focus(chatId: string, topicId?: string, messageId?: string) {
    const scope = this.scope(chatId, topicId);
    const previous = scope.selected;
    scope.targetId = messageId;
    const messages = this.host.messages(chatId, topicId);
    const retained = messageId ? messages.find(message => message.id === messageId && message.isLocallyDeleted) : undefined;
    const retainedContext = retained ? [...scope.contexts.values()].find(window => window.ids.has(retained.id) ||
      ((!window.hasMore || Boolean(window.oldest && compareMessages(retained, window.oldest) >= 0)) &&
        Boolean(window.newest && compareMessages(retained, window.newest) <= 0))) : undefined;
    if (retained && !retainedContext && !scope.excluded.has(retained.id) && scope.latest.hasMore &&
      (!scope.latest.oldest || compareMessages(retained, scope.latest.oldest) < 0)) {
      this.context(chatId, topicId, retained.id, [retained]);
    }
    let selected = retainedContext ?? scope.latest;
    if (!retainedContext && messageId && scope.excluded.has(messageId)) {
      selected = [...scope.contexts.values()].find(window => window.ids.has(messageId)) ?? scope.latest;
    }
    const changed = previous !== selected;
    scope.selected = selected;
    this.publish(scope);
    return changed;
  }

  context(chatId: string, topicId: string | undefined, targetId: string, messages: Message[]) {
    const scope = this.scope(chatId, topicId);
    const incoming = messages.filter(message => message.chatId === chatId);
    const scoped = incoming.filter(message => !topicId || message.topicId === topicId);
    if (scoped.length === 0) return;
    // Use pre-context cache membership, not the merged Store, to establish overlap.
    const latestIds = new Set(this.host.messages(chatId, topicId)
      .filter(message => !scope.excluded.has(message.id) && serverMessage(message)).map(message => message.id));
    if (scoped.some(message => latestIds.has(message.id))) {
      for (const message of scoped) scope.latest.ids.add(message.id);
      extendRange(scope.latest, scoped);
      if (scoped.some(message => scope.excluded.has(message.id))) {
        const returned = new Set(scoped.map(message => message.id));
        scope.excluded = new Set([...scope.excluded].filter(id => !returned.has(id)));
        if (scope.targetId && returned.has(scope.targetId)) scope.selected = scope.latest;
      }
      this.publish(scope, {}, { messages: incoming });
      return;
    }
    const returnedIds = new Set(scoped.map(message => message.id));
    const overlapping = [...scope.contexts.values()].filter(window => [...window.ids].some(id => returnedIds.has(id)));
    const previous = overlapping.find(window => window === scope.selected) ?? overlapping[0];
    const existing = previous ? this.host.messages(chatId, topicId).filter(message => previous.ids.has(message.id)) : [];
    const ordered = [...existing, ...scoped].sort(compareMessages);
    // A detached context does not establish the newest server boundary.
    const window: Window = previous ?? { id: `context:${targetId}`, ids: new Set(), hasMore: true, hasNewer: true };
    const cursor = ordered[0]?.id;
    if (cursor !== window.cursor) window.hasMore = true;
    window.ids = new Set([...window.ids, ...returnedIds]);
    extendRange(window, ordered);
    window.cursor = cursor;
    scope.contexts.set(window.id, window);
    scope.excluded = new Set([...scope.excluded, ...window.ids]);
    if ((scope.targetId && window.ids.has(scope.targetId)) || scope.selected.id === window.id) scope.selected = window;
    this.publish(scope, {}, { messages: incoming });
  }

  /** Return patches like retain() so the host can commit membership and rows together. */
  changeIdentity(chatId: string, oldId: string, newId?: string) {
    const patches: HistoryPatch[] = [];
    const change = (ids: Set<string>) => {
      const next = new Set(ids);
      next.delete(oldId);
      if (newId) next.add(newId);
      return next;
    };
    for (const scope of this.scopes.values()) {
      if (scope.chatId !== chatId) continue;
      if (scope.targetId === oldId) scope.targetId = newId;
      if (scope.refresh?.detachedIds?.has(oldId)) scope.refresh.detachedIds = change(scope.refresh.detachedIds);
      if (newId && scope.refresh?.boundary.has(oldId)) scope.refresh.boundary = change(scope.refresh.boundary);
      for (const window of [scope.latest, ...scope.contexts.values()]) {
        if (!window.ids.has(oldId)) continue;
        window.ids = change(window.ids);
        // Deleted endpoints still delimit the server interval for the next page.
        if (!newId) continue;
        if (window.cursor === oldId) window.cursor = newId;
        if (window.oldest?.id === oldId) window.oldest = { ...window.oldest, id: newId };
        if (window.newest?.id === oldId) window.newest = { ...window.newest, id: newId };
      }
      if (scope.excluded.has(oldId)) scope.excluded = change(scope.excluded);
      if (this.view(scope) !== this.host.state(chatId, scope.topicId)?.view) {
        patches.push(this.patch(scope));
      }
    }
    return patches;
  }

  ensure(chatId: string, topicId?: string) {
    const scope = this.scope(chatId, topicId);
    if (!scope.needsRefresh || (scope.refresh && this.host.state(chatId, topicId)?.recovery === "paused")) return Promise.resolve();
    if (this.host.messages(chatId, topicId).length > 0) {
      this.publish(scope, { initialized: true });
      const generation = this.generation;
      queueMicrotask(() => { if (this.current(scope, generation)) void this.refresh(scope); });
      return Promise.resolve();
    }
    if (!scope.firstPage) {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      scope.firstPage = { promise, resolve };
    }
    const first = scope.firstPage;
    void this.refresh(scope).finally(() => first.resolve());
    return first.promise;
  }

  older(chatId: string, topicId?: string) {
    const scope = this.scope(chatId, topicId);
    const recovery = this.host.state(chatId, topicId)?.recovery;
    if (scope.selected === scope.latest && scope.refresh && recovery && recovery !== "complete") {
      const pending = this.pending.get(`${historyScopeKey(chatId, topicId)}:refresh`);
      if (pending) return pending;
      this.retries.complete(`${historyScopeKey(chatId, topicId)}:refresh`);
      scope.refresh.pages = 0;
      // A reader gesture owns one page, including any retry after a failure.
      // Taking ownership also cancels any queued background retry.
      scope.refresh.pageBudget = 1;
      scope.refresh.failures = 0;
      return this.refresh(scope);
    }
    if (this.host.state(chatId, topicId)?.hasMore !== false) scope.selected.hasMore = true;
    if (!scope.selected.cursor) {
      const refresh = this.pending.get(`${historyScopeKey(chatId, topicId)}:refresh`);
      if (refresh) return refresh;
    }
    return this.readOlder(scope, scope.selected);
  }

  private run(key: string, operation: () => Promise<void>) {
    if (!this.host.online()) return Promise.resolve();
    const existing = this.pending.get(key);
    if (existing) return existing;
    // Register ownership before any synchronous Store notification can re-enter.
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    this.pending.set(key, promise);
    const release = () => {
      if (this.pending.get(key) === promise) this.pending.delete(key);
    };
    void operation().then(() => { release(); resolve(); }, error => { release(); reject(error); });
    return promise;
  }

  private accept(scope: Scope, window: Window, page: ChatHistoryPage) {
    window.ids = new Set([...window.ids, ...page.messageIds]);
    extendRange(window, page.messages ?? this.host.messages(scope.chatId, scope.topicId).filter(message => page.messageIds.includes(message.id)));
    const cursor = page.nextFromMessageId ?? page.messageIds.at(-1) ?? window.cursor;
    // A repeated newer page must not move an older reader forward.
    if (!window.cursor || !cursor || !/^\d+$/.test(window.cursor) || !/^\d+$/.test(cursor) || BigInt(cursor) <= BigInt(window.cursor)) {
      window.cursor = cursor;
    }
    window.hasMore = page.hasMore;
    if (window === scope.latest && page.messageIds.some(id => scope.excluded.has(id))) {
      scope.excluded = new Set([...scope.excluded].filter(id => !page.messageIds.includes(id)));
      // A cold unread context can arrive before the head page. Once that page
      // covers the entire context, it is part of the live timeline, not a frozen
      // finite window that would hide subsequently received messages.
      if (scope.selected !== scope.latest && [...scope.selected.ids].every(id => !scope.excluded.has(id))) {
        scope.selected = scope.latest;
      }
    }
  }

  private retry(scope: Scope, operation: () => Promise<void>, window?: Window) {
    return this.host.active(scope.chatId, scope.topicId) && (!window || scope.selected === window)
      ? operation() : Promise.resolve();
  }

  private refreshBoundary(scope: Scope) {
    const messages = this.host.messages(scope.chatId, scope.topicId)
      .filter(message => !scope.excluded.has(message.id) && serverMessage(message));
    // A restored cache may already contain a new head page and an old tail with
    // a hole between them. Only a server walk through its oldest record validates it.
    const boundary = scope.validated ? messages.at(-1) : messages[0];
    return new Set(boundary ? [boundary.id] : []);
  }

  private separateUncoveredCache(scope: Scope, page: ChatHistoryPage) {
    const returned = page.messages ?? this.host.messages(scope.chatId, scope.topicId)
      .filter(message => page.messageIds.includes(message.id));
    const oldest = returned.filter(serverMessage).sort(compareMessages)[0];
    if (!oldest) return;
    const cached = this.host.messages(scope.chatId, scope.topicId).filter(message =>
      !scope.excluded.has(message.id) && serverMessage(message) && compareMessages(message, oldest) < 0);
    if (!cached.length) return;
    // Keep the old reading checkpoint available through the existing context
    // navigation/cache path, without presenting the unfilled gap as adjacent rows.
    const target = cached.find(message => message.id === scope.targetId) ?? cached.at(-1)!;
    const window: Window = { id: `context:${target.id}`, ids: new Set(cached.map(message => message.id)),
      cursor: cached[0].id, hasMore: true, hasNewer: true };
    extendRange(window, cached);
    scope.contexts.set(window.id, window);
    scope.excluded = new Set([...scope.excluded, ...window.ids]);
    const refresh = scope.refresh!;
    refresh.detachedIds = new Set([...(refresh.detachedIds ?? []), ...window.ids]);
    if (scope.selected === scope.latest && scope.targetId && window.ids.has(scope.targetId)) scope.selected = window;
    scope.latest.oldest = scope.latest.newest = undefined;
    extendRange(scope.latest, this.host.messages(scope.chatId, scope.topicId)
      .filter(message => !scope.excluded.has(message.id) && serverMessage(message)));
  }

  private refresh(scope: Scope) {
    const key = `${historyScopeKey(scope.chatId, scope.topicId)}:refresh`;
    const generation = this.generation;
    return this.run(key, async () => {
      if (!this.current(scope, generation)) return;
      const refresh = scope.refresh ??= { boundary: this.refreshBoundary(scope), pages: 0,
        pageBudget: HISTORY_REFRESH_PAGE_BUDGET, failures: 0,
        advancesReader: !scope.latest.cursor, ownedCursor: scope.latest.cursor };
      const startedAt = performance.now();
      const beforeCount = this.host.messages(scope.chatId, scope.topicId).length;
      this.publish(scope, { loading: true, background: this.host.messages(scope.chatId, scope.topicId).length > 0, recovery: "refreshing" });
      let stopReason = 0;
      try {
        while (refresh.pages < refresh.pageBudget) {
          const result = await this.host.request(scope.chatId, scope.topicId, { purpose: "refresh", fromMessageId: refresh.cursor });
          if (!this.current(scope, generation)) return;
          const page = this.acceptedPage(scope.chatId, result);
          const previousCursor = refresh.cursor;
          refresh.cursor = page.nextFromMessageId ?? page.messageIds.at(-1) ?? refresh.cursor;
          refresh.pages++;
          const boundaryReached = refresh.boundary.size === 0 ||
            page.messageIds.some(id => refresh.boundary.has(id)) ||
            reachedCachedHistoryBoundary(refresh.boundary, new Set(page.messageIds));
          const complete = !page.hasMore || (!page.stalled && boundaryReached);
          if (!previousCursor && !complete) this.separateUncoveredCache(scope, page);
          // Refresh must not consume an existing reader's older cursor.
          const previousReaderCursor = scope.latest.cursor;
          const previousHasMore = scope.latest.hasMore;
          const advancesReader = refresh.advancesReader && refresh.ownedCursor === previousReaderCursor;
          this.accept(scope, scope.latest, page);
          if (!advancesReader) {
            scope.latest.cursor = previousReaderCursor;
            scope.latest.hasMore = previousHasMore && page.hasMore;
          } else refresh.ownedCursor = scope.latest.cursor;
          stopReason = complete ? 1 : page.stalled || refresh.cursor === previousCursor ? 2 : 0;
          if (complete) {
            // The whole detached cache is now inside the validated server walk.
            // Restore it before resuming the pre-reconnect older reader cursor;
            // that cursor may already be below records absent from this response.
            if (refresh.detachedIds) {
              scope.excluded = new Set([...scope.excluded].filter(id => !refresh.detachedIds!.has(id)));
              extendRange(scope.latest, this.host.messages(scope.chatId, scope.topicId)
                .filter(message => refresh.detachedIds!.has(message.id) && serverMessage(message)));
              if (scope.selected !== scope.latest && [...scope.selected.ids].every(id => !scope.excluded.has(id))) {
                scope.selected = scope.latest;
              }
            }
            scope.needsRefresh = false;
            scope.validated = true;
            scope.refresh = undefined;
            this.retries.complete(key);
          }
          this.publish(scope, { loading: false, background: false, initialized: true, recovery: complete ? "complete" : "refreshing" }, page);
          this.settleFirstPage(scope);
          if (complete) break;
          if (stopReason === 2) {
            if (++refresh.failures < HISTORY_RETRY_BUDGET && refresh.pages < refresh.pageBudget) {
              this.retries.schedule(key, () => this.retry(scope, () => this.refresh(scope)));
            }
            break;
          }
        }
        if (scope.needsRefresh) {
          this.publish(scope, { loading: false, background: false, recovery: "paused" });
          if (stopReason === 0) stopReason = 4;
        }
      } catch (error) {
        if (!this.current(scope, generation)) return;
        this.host.error(error, scope.topicId);
        this.publish(scope, { loading: false, background: false, recovery: "failed" });
        if (++refresh.failures < HISTORY_RETRY_BUDGET) this.retries.schedule(key, () => this.retry(scope, () => this.refresh(scope)), error);
        stopReason = 5;
      }
      this.host.diagnostic(scope.chatId, { durationMs: performance.now() - startedAt, purpose: 1,
        beforeCount, afterCount: this.host.messages(scope.chatId, scope.topicId).length,
        localCacheHit: beforeCount > 0, failed: stopReason === 5,
        pageCount: refresh.pages, stopReason, remainingBoundaryCount: scope.needsRefresh ? refresh.boundary.size : 0 });
    });
  }

  private readOlder(scope: Scope, window: Window) {
    if (!window.hasMore) return Promise.resolve();
    const key = `${historyScopeKey(scope.chatId, scope.topicId)}:older:${window.id}`;
    const generation = this.generation;
    return this.run(key, async () => {
      if (!this.current(scope, generation)) return;
      const startedAt = performance.now();
      window.loading = true;
      this.publish(scope, { loading: true, background: scope.selected !== window });
      try {
        const boundary = window.oldest;
        let pageCount = 0;
        let stalled = false;
        while (pageCount < HISTORY_READER_PAGE_BUDGET) {
          const cursor = window.cursor;
          const latestIds = window !== scope.latest ? new Set(this.host.messages(scope.chatId, scope.topicId)
            .filter(message => !scope.excluded.has(message.id) && serverMessage(message)).map(message => message.id)) : undefined;
          const result = await this.host.request(scope.chatId, scope.topicId, { purpose: "older", fromMessageId: cursor });
          if (!this.current(scope, generation)) return;
          const page = this.acceptedPage(scope.chatId, result);
          pageCount++;
          this.accept(scope, window, page);
          if (window !== scope.latest) {
            scope.excluded = new Set([...scope.excluded, ...page.messageIds.filter(id => !latestIds?.has(id))]);
          }
          stalled = page.hasMore && (page.stalled === true || window.cursor === cursor);
          // A warm snapshot can extend below several server pages. Keep walking
          // those duplicate pages so a single upward gesture reaches older content.
          const advanced = !boundary || Boolean(window.oldest && compareMessages(window.oldest, boundary) < 0);
          const done = advanced || !page.hasMore || stalled || pageCount === HISTORY_READER_PAGE_BUDGET ||
            !this.host.active(scope.chatId, scope.topicId) || scope.selected !== window;
          window.loading = !done;
          this.publish(scope, { loading: !done, background: scope.selected !== window, initialized: true }, page);
          if (done) break;
        }
        if (stalled) {
          window.failures = (window.failures ?? 0) + 1;
          if (window.failures < HISTORY_RETRY_BUDGET) this.retries.schedule(key, () => this.retry(scope, () => this.readOlder(scope, window), window));
        } else { window.failures = 0; this.retries.complete(key); }
        this.host.diagnostic(scope.chatId, { durationMs: performance.now() - startedAt, purpose: 2, pageCount, stopReason: stalled ? 2 : 1 });
      } catch (error) {
        if (!this.current(scope, generation)) return;
        window.loading = false;
        this.host.error(error, scope.topicId);
        this.publish(scope, { loading: false, background: false });
        window.failures = (window.failures ?? 0) + 1;
        if (window.failures < HISTORY_RETRY_BUDGET) this.retries.schedule(key, () => this.retry(scope, () => this.readOlder(scope, window), window), error);
      }
    });
  }
}
