import { expect, it } from "vitest";
import { normalizeWebmSticker } from "./webmSticker";

// Minimal EBML elements with one-byte sizes, inside an unknown-size Segment.
const element = (id: number[], ...data: number[]) => [...id, 0x80 | data.length, ...data];
const segment = [0x18, 0x53, 0x80, 0x67, 0xff];
const tracks = (alpha: number) => element([0x16, 0x54, 0xae, 0x6b],
  ...element([0xae], ...element([0xe0], ...element([0x53, 0xc0], alpha))));
const tags = (value: string, name = "ALPHA_MODE") => element([0x12, 0x54, 0xc3, 0x67],
  ...element([0x73, 0x73], ...element([0x67, 0xc8],
    ...element([0x45, 0xa3], ...new TextEncoder().encode(name)),
    ...element([0x44, 0x87], ...new TextEncoder().encode(value)))));
const webm = (data: number[]) => new Blob([new Uint8Array(data)], { type: "video/webm" });

it("repairs only the quoted tag and leaves the original and frame payload intact", async () => {
  const cluster = element([0x1f, 0x43, 0xb6, 0x75], ...tags('"1"'));
  const prefix = [...segment, ...tracks(1), ...cluster];
  const input = [...prefix, ...tags('"1"')];
  const original = webm(input);
  const fixed = await normalizeWebmSticker(original);
  expect(new Uint8Array(await original.arrayBuffer())).toEqual(new Uint8Array(input));
  expect(new Uint8Array(await fixed.arrayBuffer())).toEqual(new Uint8Array([...prefix, ...tags("1\0\0")]));
  expect(await normalizeWebmSticker(fixed)).toBe(fixed);
});

it("leaves normal, unrelated, disabled and incomplete metadata alone", async () => {
  for (const data of [
    [...segment, ...tracks(1), ...tags("1")],
    [...segment, ...tracks(1), ...tags('"1"', "TITLE")],
    [...segment, ...tracks(0), ...tags('"1"')],
    [...segment, ...tags('"1"')],
    [...segment, ...tracks(1), ...tags('"1"').slice(0, -1)],
    [...segment, ...tracks(1), 0x12, 0x54, 0xc3, 0x67, 0x00],
    [0x18, 0x53],
  ]) {
    const original = webm(data);
    expect(await normalizeWebmSticker(original)).toBe(original);
  }
});
