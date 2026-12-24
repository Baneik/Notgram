const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const VIDEO = 0xe0;
const ALPHA_MODE = 0x53c0;
const TAGS = 0x1254c367;
const TAG = 0x7373;
const SIMPLE_TAG = 0x67c8;
const TAG_NAME = 0x45a3;
const TAG_STRING = 0x4487;

// Follow only the requested EBML path. Skip frame payloads by their declared
// sizes so a matching byte sequence in compressed video can never be edited.
function* elements(bytes: Uint8Array, path: readonly number[]): Generator<Uint8Array, undefined> {
  let offset = 0;
  while (offset < bytes.length) {
    // The first set bit gives the VINT width. IDs keep it, sizes discard it.
    const idWidth = Math.clz32(bytes[offset]) - 23;
    if (idWidth > 4 || offset + idWidth >= bytes.length) return;
    let id = 0;
    for (let i = 0; i < idWidth; i++) id = id * 256 + bytes[offset++];
    const sizeWidth = Math.clz32(bytes[offset]) - 23;
    if (sizeWidth > 8 || offset + sizeWidth > bytes.length) return;
    const mask = 0xff >> sizeWidth;
    let size = bytes[offset++] & mask;
    let unknownSize = size === mask;
    for (let i = 1; i < sizeWidth; i++) {
      if (bytes[offset] !== 0xff) unknownSize = false;
      size = size * 256 + bytes[offset++];
    }
    if (unknownSize) {
      if (id !== SEGMENT) return;
      size = bytes.length - offset;
    }
    if (size > bytes.length - offset) return;
    if (id === path[0]) {
      const value = bytes.subarray(offset, offset + size);
      if (path.length === 1) yield value;
      else yield* elements(value, path.slice(1));
    }
    offset += size;
  }
}

/** Correct only the in-memory playback copy. Chromium requires the exact
 * string 1, but some encoders override the video AlphaMode with literal "1". */
export async function normalizeWebmSticker(blob: Blob): Promise<Blob> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const segment = elements(bytes, [SEGMENT]).next().value;
  if (!segment) return blob;
  const alpha = elements(segment, [TRACKS, TRACK_ENTRY, VIDEO, ALPHA_MODE]).next().value;
  if (alpha?.length !== 1 || alpha[0] !== 1) return blob;

  let changed = false;
  for (const tag of elements(segment, [TAGS, TAG, SIMPLE_TAG])) {
    const name = elements(tag, [TAG_NAME]).next().value;
    if (name?.length !== 10 || String.fromCharCode(...name).toUpperCase() !== "ALPHA_MODE") continue;
    const value = elements(tag, [TAG_STRING]).next().value;
    if (value?.length !== 3 || String.fromCharCode(...value) !== '"1"') continue;
    // EBML strings allow trailing NULs. Keep all element sizes and cue offsets.
    value.set([0x31, 0, 0]);
    changed = true;
  }
  return changed ? new Blob([bytes], { type: "video/webm" }) : blob;
}
