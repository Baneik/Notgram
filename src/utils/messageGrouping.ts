import type { Message } from "../telegram/types";
import { localDateKey } from "./formatters";
import { belongsToSameAlbum } from "./mediaAlbums";

export type MessageGroupPosition = "single" | "first" | "middle" | "last";

// A pause is measured between neighbours, including across sender changes.
// Album tiles belong to one visual message even when uploads take a while.
export const startsTimeSegment = (left: Message, right: Message) =>
  Date.parse(right.sentAt) - Date.parse(left.sentAt) >= 60 * 60_000 && !belongsToSameAlbum(left, right);

const belongsToSameGroup = (left?: Message, right?: Message) => Boolean(
  left &&
  right &&
  left.content.kind !== "service" &&
  left.content.kind !== "unsupported" &&
  right.content.kind !== "service" &&
  right.content.kind !== "unsupported" &&
  left.senderId === right.senderId &&
  left.outgoing === right.outgoing &&
  localDateKey(left.sentAt) === localDateKey(right.sentAt) &&
  !startsTimeSegment(left, right),
);

export const groupConsecutiveMessages = (messages: Message[]): Message[][] =>
  messages.reduce<Message[][]>((groups, message) => {
    const current = groups.at(-1);
    if (current && belongsToSameGroup(current.at(-1), message)) {
      current.push(message);
    } else {
      groups.push([message]);
    }
    return groups;
  }, []);

export const messageGroupPosition = (
  messages: Message[],
  index: number,
): MessageGroupPosition => {
  const message = messages[index];
  if (!message) return "single";
  const joinsPrevious = belongsToSameGroup(messages[index - 1], message);
  const joinsNext = belongsToSameGroup(message, messages[index + 1]);
  if (!joinsPrevious && !joinsNext) return "single";
  if (!joinsPrevious) return "first";
  return joinsNext ? "middle" : "last";
};

export const isGroupFirst = (position: MessageGroupPosition) =>
  position === "single" || position === "first";

export const isGroupLast = (position: MessageGroupPosition) =>
  position === "single" || position === "last";
