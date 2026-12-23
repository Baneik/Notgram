import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { translate } from "../i18n";
import { telegramStore, useTelegramStore } from "../store/telegramStore";
import {
  ManagedDownloadIndex,
  readManagedDownloadRequests,
  subscribeDownloadMetadata,
  writeManagedDownloadRequests,
} from "../utils/downloadManager";

export function useManagedDownloads() {
  const activeAccountId = useTelegramStore((state) => state.activeAccountId);
  const chats = useTelegramStore((state) => state.chats);
  const subscribeMessageChanges = useTelegramStore((state) => state.subscribeMessageChanges);
  const downloadFile = useTelegramStore((state) => state.downloadFile);
  const cancelFileDownload = useTelegramStore((state) => state.cancelFileDownload);
  const [requests, setRequests] = useState(readManagedDownloadRequests);
  const persisted = useRef(requests);
  const [index] = useState(() => new ManagedDownloadIndex(telegramStore.getState().messages));
  const [revision, setRevision] = useState(0);

  // Mounting and receiving another window's metadata are reads. Echoing either
  // back to storage would also trigger another round of cross-window updates.
  useEffect(() => subscribeDownloadMetadata(() => {
    persisted.current = readManagedDownloadRequests();
    setRequests(persisted.current);
  }), []);

  useEffect(() => {
    if (requests === persisted.current) return;
    persisted.current = requests;
    writeManagedDownloadRequests(requests.values());
  }, [requests]);

  useEffect(() => subscribeMessageChanges((event) => {
    const changedFileIds = event.type === "reset"
      ? index.rebuild(event.messages)
      : event.type === "upsert"
        ? index.upsert(event.messages)
        : event.type === "replace"
          ? index.replace(event.oldMessageId, event.message)
          : index.remove(event.chatId, event.messageIds);
    if (changedFileIds.size === 0) return;
    const accountId = telegramStore.getState().activeAccountId;
    for (const fileId of changedFileIds) {
      if (!persisted.current.has(`${accountId}:${fileId}`)) continue;
      setRevision((value) => value + 1);
      break;
    }
  }), [index, subscribeMessageChanges]);

  const managedDownloads = useMemo(() => index.collect(chats,
    [...requests.values()].filter((item) => item.accountId === activeAccountId),
  ), [activeAccountId, chats, index, requests, revision]);

  const requestDownload = useCallback((fileId: number, fileName: string) => {
    const state = telegramStore.getState();
    if (state.accountPending || state.activeAccountId !== activeAccountId) return Promise.resolve();
    const key = `${activeAccountId}:${fileId}`;
    // A cancel or retry can replace this record before the native save returns.
    const request = index.createRequest(
      activeAccountId, fileId, fileName, state.chats, persisted.current.get(key),
    );
    setRequests((current) => new Map(current).set(key, request));
    return downloadFile(fileId, fileName).then((savedPath) => {
      setRequests((current) => {
        const record = current.get(key);
        if (record !== request) return current;
        const next = new Map(current);
        next.set(key, {
          ...record,
          status: "completed",
          savedPath: savedPath || undefined,
          error: undefined,
          updatedAt: new Date().toISOString(),
        });
        return next;
      });
    }).catch((error: unknown) => {
      setRequests((current) => {
        const record = current.get(key);
        if (record !== request) return current;
        const message = error instanceof Error ? error.message : translate("文件下载失败");
        const next = new Map(current);
        next.set(key, {
          ...record,
          status: message.includes(translate("取消")) ? "cancelled" : "failed",
          error: message,
          updatedAt: new Date().toISOString(),
        });
        return next;
      });
    });
  }, [activeAccountId, downloadFile, index]);

  const cancelManagedDownload = useCallback((fileId: number) => {
    const state = telegramStore.getState();
    if (state.accountPending || state.activeAccountId !== activeAccountId) return Promise.resolve();
    const key = `${activeAccountId}:${fileId}`;
    setRequests((current) => {
      const record = current.get(key);
      if (!record) return current;
      const next = new Map(current);
      next.set(key, {
        ...record,
        status: "cancelled",
        error: undefined,
        updatedAt: new Date().toISOString(),
      });
      return next;
    });
    return cancelFileDownload(fileId);
  }, [activeAccountId, cancelFileDownload]);

  const removeDownloadRecords = useCallback((fileIds: number[]) => {
    setRequests((current) => {
      const next = new Map(current);
      for (const fileId of fileIds) next.delete(`${activeAccountId}:${fileId}`);
      return next;
    });
  }, [activeAccountId]);

  return { managedDownloads, requestDownload, cancelManagedDownload, removeDownloadRecords };
}
