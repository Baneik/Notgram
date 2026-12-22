import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { ChatProfile, ProfileMember, User } from "../telegram/types";
import { emptyProfileState } from "./profileState";
import {
  createProfileController,
  type ProfileControllerOptions,
  type ProfileStoreState,
} from "./telegramStore.profile";

type ProfileTransport = ProfileControllerOptions["transport"];

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
};

const profile = (id: string): ChatProfile => ({
  id,
  kind: "group",
  chatId: id,
  title: `Group ${id}`,
  avatar: { label: "G", color: "#999999" },
  statusLabel: "group",
  members: [],
  canViewMembers: false,
});

const member = (id: string): ProfileMember => ({
  user: { id, displayName: id, avatar: { label: "M", color: "#999999" }, presence: "offline" },
  role: "member",
});

const account = (id: string): ChatProfile => ({
  ...profile(id), kind: "self", chatId: undefined, userId: id, title: id,
});

const createHarness = () => {
  let state: ProfileStoreState = {
    accountProfile: emptyProfileState(),
    contacts: [],
    contactsError: undefined,
    contactsLoading: false,
    profile: emptyProfileState(),
  };
  const set: ProfileControllerOptions["set"] = (patch) => {
    state = { ...state, ...patch };
  };
  const transport = {
    getChatProfile: vi.fn<ProfileTransport["getChatProfile"]>(),
    getChatProfileMembers: vi.fn<ProfileTransport["getChatProfileMembers"]>(),
    getUserProfile: vi.fn<ProfileTransport["getUserProfile"]>(),
    getCurrentUserProfile: vi.fn<ProfileTransport["getCurrentUserProfile"]>(),
    updateCurrentUserProfile: vi.fn<ProfileTransport["updateCurrentUserProfile"]>(),
    setCurrentUserAvatar: vi.fn<ProfileTransport["setCurrentUserAvatar"]>(),
    getContacts: vi.fn<ProfileTransport["getContacts"]>(),
  };
  const registerCurrentAccount = vi.fn<ProfileControllerOptions["registerCurrentAccount"]>().mockResolvedValue(undefined);
  const controller = createProfileController({
    transport,
    get: () => state,
    set,
    scheduleCacheWrite: vi.fn(),
    registerCurrentAccount,
    onError: (error, fallback) => error instanceof Error ? error.message : fallback,
  });
  return { controller, transport, registerCurrentAccount, getState: () => state };
};

describe("telegram store profile controller", () => {
  it("only reads profiles and can also write contact list state", () => {
    type ReadState = ReturnType<ProfileControllerOptions["get"]>;
    type Patch = Parameters<ProfileControllerOptions["set"]>[0];
    expectTypeOf<keyof ReadState>().toEqualTypeOf<"profile" | "accountProfile">();
    expectTypeOf<keyof Patch>().toEqualTypeOf<keyof ReadState | "contacts" | "contactsLoading" | "contactsError">();
  });

  it("does not repopulate a reset session with a late response", async () => {
    const pending = deferred<ChatProfile>();
    const harness = createHarness();
    harness.transport.getChatProfile.mockReturnValue(pending.promise);
    const request = harness.controller.loadChatProfile("chat-1");
    harness.controller.reset();
    pending.resolve(profile("chat-1"));
    await request;
    expect(harness.controller.getCachedProfiles()).toEqual([]);
  });
  it("deduplicates an in-flight profile load and exposes hydrated cache entries", async () => {
    const pending = deferred<ChatProfile>();
    const harness = createHarness();
    harness.transport.getChatProfile.mockReturnValue(pending.promise);

    const first = harness.controller.loadChatProfile("chat-1");
    const second = harness.controller.loadChatProfile("chat-1");
    expect(harness.transport.getChatProfile).toHaveBeenCalledTimes(1);
    pending.resolve(profile("chat-1"));
    await Promise.all([first, second]);

    expect(harness.getState().profile.value?.title).toBe("Group chat-1");
    harness.controller.hydrateCachedProfiles([profile("cached")]);
    expect(harness.controller.getCachedProfiles().map(({ id }) => id)).toEqual(["cached"]);
  });

  it("ignores a stale profile response after the view is cleared", async () => {
    const pending = deferred<ChatProfile>();
    const harness = createHarness();
    harness.transport.getChatProfile.mockReturnValue(pending.promise);

    const request = harness.controller.loadChatProfile("chat-1");
    harness.controller.clearProfile();
    pending.resolve(profile("chat-1"));
    await request;

    expect(harness.getState().profile).toEqual(emptyProfileState());
  });

  it("merges member pages into the visible profile and cache only once", async () => {
    const { controller, transport, getState } = createHarness();
    transport.getChatProfile.mockResolvedValue({
      ...profile("group"), members: [member("one")], canViewMembers: true,
      memberCount: 2, memberOffset: 1, memberHasMore: true,
    });
    transport.getChatProfileMembers.mockResolvedValue({
      members: [member("one"), member("two")], offset: 2, hasMore: true,
    });
    await controller.loadChatProfile("group");
    const request = controller.loadMoreChatProfileMembers("group");
    await expect(controller.loadMoreChatProfileMembers("group")).resolves.toBe(false);
    await expect(request).resolves.toBe(true);
    await expect(controller.loadMoreChatProfileMembers("group")).resolves.toBe(false);

    expect(transport.getChatProfileMembers).toHaveBeenCalledExactlyOnceWith("group", 1);
    expect(getState().profile.value).toMatchObject({
      members: [member("one"), member("two")], memberOffset: 2, memberHasMore: false,
    });
    expect(controller.getCachedProfiles()).toEqual([getState().profile.value]);
  });

  it("ignores account edits and contacts that finish after a session reset", async () => {
    const { controller, transport, registerCurrentAccount, getState } = createHarness();
    const edit = deferred<ChatProfile>();
    const contacts = deferred<User[]>();
    transport.getCurrentUserProfile
      .mockResolvedValueOnce(account("old"))
      .mockResolvedValueOnce(account("new"));
    transport.updateCurrentUserProfile.mockReturnValueOnce(edit.promise);
    transport.getContacts
      .mockReturnValueOnce(contacts.promise)
      .mockResolvedValueOnce([member("new").user]);

    await controller.loadCurrentUserProfile();
    const saving = controller.updateCurrentUserProfile({ firstName: "Edited", lastName: "", username: "", bio: "" });
    const loading = controller.loadContacts();
    expect(getState().accountProfile.updating).toBe(true);
    expect(getState().contactsLoading).toBe(true);
    controller.reset();
    await controller.loadCurrentUserProfile();
    await controller.loadContacts();
    edit.resolve(account("edited"));
    contacts.resolve([member("old").user]);
    await expect(saving).resolves.toBe(false);
    await loading;

    expect(registerCurrentAccount).not.toHaveBeenCalled();
    expect(getState().accountProfile.value).toEqual(account("new"));
    expect(getState().contacts).toEqual([member("new").user]);
    expect(getState().contactsLoading).toBe(false);
  });
});
