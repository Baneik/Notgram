import { translate } from "../i18n";
import type { TelegramTransport } from "../telegram/transport";
import type {
  DeviceSession,
  PrivacyRule,
  PrivacySettingKey,
} from "../telegram/types";
import type { TelegramState } from "./telegramStore.types";

type SessionTransport = Pick<
  TelegramTransport,
  | "getActiveSessions"
  | "terminateSession"
  | "terminateAllOtherSessions"
  | "getPrivacySettingRules"
  | "setPrivacySettingRules"
>;

export interface SessionController {
  getActiveSessions: () => Promise<DeviceSession[]>;
  terminateSession: (sessionId: string) => Promise<boolean>;
  terminateAllOtherSessions: () => Promise<boolean>;
  getPrivacySettingRules: (setting: PrivacySettingKey) => Promise<PrivacyRule[]>;
  setPrivacySettingRules: (setting: PrivacySettingKey, rules: PrivacyRule[]) => Promise<boolean>;
}

export interface SessionControllerOptions {
  transport: SessionTransport;
  set: (patch: { operationError: TelegramState["operationError"] }) => void;
  onError: (error: unknown, fallback: string) => string;
  getScope?: () => SessionRequestScope;
  isCurrent?: (scope: SessionRequestScope) => boolean;
}

export interface SessionRequestScope {
  accountId: string;
  generation: number;
  connectionGeneration?: number;
  connectionStatus?: string;
}

/** Keeps account security/session commands out of the root Telegram Store. */
export const createSessionController = ({
  transport,
  set,
  onError,
  getScope = () => ({ accountId: "default", generation: 0 }),
  isCurrent = () => true,
}: SessionControllerOptions): SessionController => {
  let operationSequence = 0;
  const operationTokens = new Map<string, number>();
  const beginOperation = (key: string) => {
    const token = ++operationSequence;
    operationTokens.set(key, token);
    return token;
  };
  const isLatestOperation = (key: string, token: number) => operationTokens.get(key) === token;

  return {
    getActiveSessions: async () => {
      const scope = getScope();
      const token = beginOperation("sessions");
      try {
        const sessions = await transport.getActiveSessions();
        return isCurrent(scope) && isLatestOperation("sessions", token) ? sessions : [];
      } catch (error) {
        if (isCurrent(scope) && isLatestOperation("sessions", token)) {
          set({ operationError: onError(error, translate("无法读取设备会话")) });
        }
        return [];
      }
    },

    terminateSession: async (sessionId) => {
      const scope = getScope();
      const token = beginOperation("sessions");
      try {
        await transport.terminateSession(sessionId);
        if (!isCurrent(scope) || !isLatestOperation("sessions", token)) return false;
        set({ operationError: undefined });
        return true;
      } catch (error) {
        if (isCurrent(scope) && isLatestOperation("sessions", token)) {
          set({ operationError: onError(error, translate("无法终止设备会话")) });
        }
        return false;
      }
    },

    terminateAllOtherSessions: async () => {
      const scope = getScope();
      const token = beginOperation("sessions");
      try {
        await transport.terminateAllOtherSessions();
        if (!isCurrent(scope) || !isLatestOperation("sessions", token)) return false;
        set({ operationError: undefined });
        return true;
      } catch (error) {
        if (isCurrent(scope) && isLatestOperation("sessions", token)) {
          set({ operationError: onError(error, translate("无法终止其他设备")) });
        }
        return false;
      }
    },

    getPrivacySettingRules: async (setting) => {
      const scope = getScope();
      const operationKey = `privacy:${setting}`;
      const token = beginOperation(operationKey);
      try {
        const rules = await transport.getPrivacySettingRules(setting);
        return isCurrent(scope) && isLatestOperation(operationKey, token) ? rules : [];
      } catch (error) {
        if (isCurrent(scope) && isLatestOperation(operationKey, token)) {
          set({ operationError: onError(error, translate("无法读取隐私设置")) });
        }
        return [];
      }
    },

    setPrivacySettingRules: async (setting, rules) => {
      const scope = getScope();
      const operationKey = `privacy:${setting}`;
      const token = beginOperation(operationKey);
      try {
        await transport.setPrivacySettingRules(setting, rules);
        if (!isCurrent(scope) || !isLatestOperation(operationKey, token)) return false;
        set({ operationError: undefined });
        return true;
      } catch (error) {
        if (isCurrent(scope) && isLatestOperation(operationKey, token)) {
          set({ operationError: onError(error, translate("无法保存隐私设置")) });
        }
        return false;
      }
    },
  };
};
