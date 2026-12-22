import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createSessionController,
  type SessionRequestScope,
  type SessionControllerOptions,
} from "./telegramStore.session";

type SessionTransport = SessionControllerOptions["transport"];

const createHarness = () => {
  const set = vi.fn<SessionControllerOptions["set"]>();
  const transport = {
    getActiveSessions: vi.fn<SessionTransport["getActiveSessions"]>(),
    terminateSession: vi.fn<SessionTransport["terminateSession"]>(),
    terminateAllOtherSessions: vi.fn<SessionTransport["terminateAllOtherSessions"]>(),
    getPrivacySettingRules: vi.fn<SessionTransport["getPrivacySettingRules"]>(),
    setPrivacySettingRules: vi.fn<SessionTransport["setPrivacySettingRules"]>(),
  };
  const controller = createSessionController({
    transport,
    set,
    onError: (error, fallback) => error instanceof Error ? error.message : fallback,
  });
  return { controller, transport, set };
};

describe("telegram store session controller", () => {
  it("can only write operation errors", () => {
    type Patch = Parameters<SessionControllerOptions["set"]>[0];
    expectTypeOf<Patch>().toEqualTypeOf<{ operationError: string | undefined }>();
  });

  it("returns session data and clears an old operation error after termination", async () => {
    const harness = createHarness();
    harness.transport.getActiveSessions.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
    await expect(harness.controller.getActiveSessions()).resolves.toEqual([]);
    expect(harness.set).toHaveBeenCalledWith({ operationError: "offline" });
    harness.transport.terminateSession.mockResolvedValue(undefined);

    await expect(harness.controller.getActiveSessions()).resolves.toEqual([]);
    expect(harness.set).toHaveBeenCalledTimes(1);
    await expect(harness.controller.terminateSession("session-1")).resolves.toBe(true);
    expect(harness.transport.terminateSession).toHaveBeenCalledWith("session-1");
    expect(harness.set).toHaveBeenLastCalledWith({ operationError: undefined });
  });

  it("converts privacy transport failures into the store error contract", async () => {
    const harness = createHarness();
    harness.transport.getPrivacySettingRules.mockRejectedValue(new Error("privacy failed"));

    await expect(harness.controller.getPrivacySettingRules("showStatus")).resolves.toEqual([]);
    expect(harness.set).toHaveBeenCalledWith({ operationError: "privacy failed" });
  });

  it("forwards privacy rules and clears the previous error only after a successful write", async () => {
    const { controller, transport, set } = createHarness();
    transport.setPrivacySettingRules.mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce(undefined);
    await expect(controller.setPrivacySettingRules("showStatus", [])).resolves.toBe(false);
    expect(set).toHaveBeenLastCalledWith({ operationError: "denied" });
    await expect(controller.setPrivacySettingRules("allowCalls", [{ kind: "allowContacts" }])).resolves.toBe(true);
    expect(transport.setPrivacySettingRules).toHaveBeenLastCalledWith("allowCalls", [{ kind: "allowContacts" }]);
    expect(set).toHaveBeenLastCalledWith({ operationError: undefined });
  });

  it("drops results and operation errors after the account scope is retired", async () => {
    const set = vi.fn<SessionControllerOptions["set"]>();
    const transport = {
      getActiveSessions: vi.fn<SessionTransport["getActiveSessions"]>(),
      terminateSession: vi.fn<SessionTransport["terminateSession"]>(),
      terminateAllOtherSessions: vi.fn<SessionTransport["terminateAllOtherSessions"]>(),
      getPrivacySettingRules: vi.fn<SessionTransport["getPrivacySettingRules"]>(),
      setPrivacySettingRules: vi.fn<SessionTransport["setPrivacySettingRules"]>(),
    };
    let current: SessionRequestScope = { accountId: "default", generation: 1 };
    const controller = createSessionController({
      transport,
      set,
      onError: (error, fallback) => error instanceof Error ? error.message : fallback,
      getScope: () => current,
      isCurrent: (scope) => scope.accountId === current.accountId && scope.generation === current.generation,
    });
    let finishSessions!: (sessions: import("../telegram/types").DeviceSession[]) => void;
    transport.getActiveSessions.mockImplementationOnce(() => new Promise(resolve => { finishSessions = resolve; }));
    const oldRead = controller.getActiveSessions();
    current = { accountId: "secondary", generation: 2 };
    finishSessions([]);
    await expect(oldRead).resolves.toEqual([]);
    expect(set).not.toHaveBeenCalled();

    transport.setPrivacySettingRules.mockRejectedValueOnce(new Error("old privacy failure"));
    const oldWrite = controller.setPrivacySettingRules("showStatus", [{ kind: "restrictAll" }]);
    current = { accountId: "default", generation: 3 };
    await expect(oldWrite).resolves.toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  it("lets a privacy write retire an older read for the same setting", async () => {
    const { controller, transport, set } = createHarness();
    let rejectRead!: (error: Error) => void;
    transport.getPrivacySettingRules.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRead = reject; }));
    const oldRead = controller.getPrivacySettingRules("showPhoneNumber");
    transport.setPrivacySettingRules.mockResolvedValueOnce(undefined);
    await expect(controller.setPrivacySettingRules("showPhoneNumber", [{ kind: "allowContacts" }])).resolves.toBe(true);
    rejectRead(new Error("retired privacy read"));
    await expect(oldRead).resolves.toEqual([]);
    expect(set).toHaveBeenLastCalledWith({ operationError: undefined });
  });
});
