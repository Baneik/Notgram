import { invoke, isTauri } from "@tauri-apps/api/core";

export interface MediaStreamStatus {
  downloadedBytes: number;
  active: boolean;
  completed: boolean;
  rangeHttpStatus?: number;
}

export interface MediaStreamOwner { session: number; lease: number }
export const mediaStreamOwner = (source?: string): MediaStreamOwner | undefined => {
  if (!source) return undefined;
  try {
    const url = new URL(source);
    const session = url.searchParams.get("session"), lease = url.searchParams.get("lease");
    if (!session || !lease || !/^\d+$/.test(session) || !/^\d+$/.test(lease)) return undefined;
    const result = { session: Number(session), lease: Number(lease) };
    return Object.values(result).every(value => Number.isSafeInteger(value) && value >= 0) ? result : undefined;
  } catch { return undefined; }
};

export const updateMediaStreamPlayback = async (
  fileId: number | undefined,
  currentTime: number,
  duration: number,
  paused: boolean,
  source?: string,
) => {
  if (!isTauri() || fileId === undefined) return;
  const owner = mediaStreamOwner(source);
  if (source !== undefined && !owner) return;
  await invoke("telegram_update_media_stream", {
    fileId,
    currentTime,
    duration,
    paused,
    ...(owner ? { owner } : {}),
  });
};

export const suspendMediaStream = async (fileId: number | undefined, source?: string) => {
  if (!isTauri() || fileId === undefined) return;
  const owner = mediaStreamOwner(source);
  if (source !== undefined && !owner) return;
  await invoke("telegram_suspend_media_stream", { fileId, ...owner });
};

export const readMediaStreamStatus = async (
  fileId: number | undefined,
  source?: string,
): Promise<MediaStreamStatus | undefined> => {
  if (!isTauri() || fileId === undefined) return undefined;
  const owner = mediaStreamOwner(source);
  if (source !== undefined && !owner) return undefined;
  return invoke<MediaStreamStatus | null>("telegram_media_stream_status", { fileId, ...(owner ? { owner } : {}) })
    .then((status) => status ?? undefined);
};

export const formatTransferSpeed = (bytesPerSecond: number) => {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "0 B/s";
  const units = ["B/s", "KB/s", "MB/s", "GB/s"];
  let value = bytesPerSecond;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 || unit === 0 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
};
