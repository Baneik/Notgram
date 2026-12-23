import { translate } from "../i18n";
import { TdSessionSupersededError } from "../telegram/tdSession";
import type { TelegramTransport } from "../telegram/transport";
import type { TelegramState } from "./telegramStore.types";

type MediaActions = Pick<TelegramState,
  "cacheFile" | "releaseFile" | "recoverFile" | "streamFile" | "suspendFileStream" |
  "downloadFile" | "cancelFileDownload" | "openFile" | "saveFileToDownloads" | "saveFileAs" | "openDownloadDirectory"
>;

interface Options {
  transport: Pick<TelegramTransport, keyof MediaActions>;
  beginAction: () => (() => boolean) | undefined;
  retainedPath: (fileId: number) => string | undefined;
  set: (patch: Pick<TelegramState, "operationError">) => void;
  errorMessage: (error: unknown, fallback: string) => string;
}

export function createMediaActions({ transport, beginAction, retainedPath, set, errorMessage }: Options): MediaActions {
  const runFileAction = async (run: () => Promise<unknown>, fallback: string) => {
    const isCurrent = beginAction();
    if (!isCurrent) return;
    try {
      await run();
      if (isCurrent()) set({ operationError: undefined });
    } catch (error) {
      if (isCurrent()) set({ operationError: errorMessage(error, fallback) });
    }
  };

  const suspendFileStream: MediaActions["suspendFileStream"] = async (fileId, source) => {
    // Cleanup must still reach the original native lease after workspace retirement.
    try {
      await transport.suspendFileStream(fileId, source);
    } catch {
      // The old session may already have been closed.
    }
  };

  return {
    async cacheFile(fileId, priority) {
      const isCurrent = beginAction();
      if (!isCurrent) throw new TdSessionSupersededError();
      if (retainedPath(fileId)) return;
      await transport.cacheFile(fileId, priority);
      if (!isCurrent()) throw new TdSessionSupersededError();
    },

    releaseFile: fileId => transport.releaseFile?.(fileId),

    async recoverFile(fileId, priority) {
      const isCurrent = beginAction();
      if (!isCurrent) return false;
      try {
        await transport.recoverFile(fileId, priority);
        return isCurrent();
      } catch {
        return false;
      }
    },

    async streamFile(fileId, size, mimeType) {
      const isCurrent = beginAction();
      if (!isCurrent) return;
      try {
        const source = await transport.streamFile({ fileId, size, mimeType });
        if (!isCurrent()) {
          await suspendFileStream(fileId, source);
          return;
        }
        set({ operationError: undefined });
        return source;
      } catch (error) {
        if (isCurrent() && !(error instanceof TdSessionSupersededError)) {
          set({ operationError: errorMessage(error, translate("视频流加载失败")) });
        }
      }
    },

    suspendFileStream,

    async downloadFile(fileId, fileName) {
      const isCurrent = beginAction();
      if (!isCurrent) throw new Error(translate("文件下载已取消"));
      try {
        const path = await transport.downloadFile(fileId, fileName, retainedPath(fileId));
        if (!isCurrent()) throw new Error(translate("文件下载已取消"));
        set({ operationError: undefined });
        return path;
      } catch (error) {
        if (isCurrent()) set({ operationError: errorMessage(error, translate("文件下载失败")) });
        throw error;
      }
    },

    async openFile(sourcePath, fileId) {
      const isCurrent = beginAction();
      if (!isCurrent) return false;
      try {
        await transport.openFile(sourcePath);
        if (!isCurrent()) return false;
        set({ operationError: undefined });
        return true;
      } catch (error) {
        if (!isCurrent()) return false;
        if (fileId !== undefined) {
          try {
            await transport.recoverFile(fileId, 32);
            if (isCurrent()) set({ operationError: translate("文件缓存已失效并已重新下载，请再次打开") });
            return false;
          } catch {
            // Preserve the original open error when recovery also fails.
          }
        }
        if (isCurrent()) set({ operationError: errorMessage(error, translate("无法打开文件")) });
        return false;
      }
    },

    cancelFileDownload: fileId => runFileAction(() => transport.cancelFileDownload(fileId), translate("取消文件下载失败")),
    saveFileToDownloads: (path, name) => runFileAction(() => transport.saveFileToDownloads(path, name), translate("无法保存文件")),
    saveFileAs: (path, name) => runFileAction(() => transport.saveFileAs(path, name), translate("无法另存文件")),
    openDownloadDirectory: () => runFileAction(() => transport.openDownloadDirectory(), translate("无法打开下载目录")),
  };
}
