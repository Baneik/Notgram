import { LOCAL_READ_STATE_KEY } from "../telegram/localReadState";
import type { LocalReadDependencies } from "../telegram/localReadTransport";
import { flushAccountMetadata, readAccountMetadata, writeAccountMetadata } from "./accountMetadata";
import { preferencesStore } from "./preferencesStore";

export const localReadDependencies: LocalReadDependencies = {
  metadata: {
    read: () => readAccountMetadata(LOCAL_READ_STATE_KEY),
    write: value => writeAccountMetadata(LOCAL_READ_STATE_KEY, value),
    flush: flushAccountMetadata,
  },
  isBlocked: () => preferencesStore.getState().blockReadReceipts,
  subscribeToBlocking: onEnabled => preferencesStore.subscribe((next, previous) => {
    if (next.blockReadReceipts && !previous.blockReadReceipts) onEnabled();
  }),
};
