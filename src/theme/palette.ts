import type { ColorScheme } from "./theme";

export const paletteIds = ["original", "lagoon", "grove", "apricot", "rose", "iris"] as const;
export type PaletteId = typeof paletteIds[number];
export const colorFields = ["accent", "canvas", "incoming", "outgoing"] as const;
export type ChatColors = Record<typeof colorFields[number], string>;
export type PaletteChoice = { selected: PaletteId | "custom"; custom?: ChatColors };
export const originalPalette: PaletteChoice = { selected: "original" };

export function parsePalette(value: unknown): PaletteChoice | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { selected, custom } = value as Partial<PaletteChoice>;
  if (!selected || (selected !== "custom" && !paletteIds.includes(selected))) return;
  if (custom === undefined) return selected === "custom" ? undefined : { selected };
  if (!custom || typeof custom !== "object" || !colorFields.every(field =>
    typeof custom[field] === "string" && /^#[\da-f]{6}$/i.test(custom[field]))) return;
  const { accent, canvas, incoming, outgoing } = custom;
  return { selected, custom: { accent, canvas, incoming, outgoing } };
}

// Preset colors live alongside the rest of the theme, including the original palette.
export function readPreset(id: PaletteId): ChatColors {
  const [accent, canvas, incoming, outgoing] = getComputedStyle(document.documentElement)
    .getPropertyValue("--palette-" + id).trim().split(/\s+/);
  return { accent, canvas, incoming, outgoing };
}

const channelsOf = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const toHex = (channels: number[]) => "#" + channels.map(c => Math.round(c).toString(16).padStart(2, "0")).join("");

// Limit channel spread around the chosen shade without washing dark backgrounds
// toward white. Keep the original picker value for future edits and backups.
function mutedCanvas(hex: string, dark: boolean) {
  const rgb = channelsOf(hex);
  const spread = Math.max(...rgb) - Math.min(...rgb);
  const limit = dark ? 4 : 6;
  if (spread <= limit) return hex;
  const gray = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  return toHex(rgb.map(c => gray + (c - gray) * limit / spread));
}

// Move only out-of-range colors toward black or white. Protect foreground
// contrast even when two independently picked colors start out identical.
function boundLuminance(hex: string, minimum: number, maximum: number) {
  const rgb = channelsOf(hex);
  const luminance = (channels: number[]) => {
    const [r, g, b] = channels.map(c => c / 255).map(c =>
      c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const initial = luminance(rgb);
  if (initial >= minimum && initial <= maximum) return hex;
  const lighten = initial < minimum;
  const mix = (amount: number) => rgb.map(c => Math.round(c + ((lighten ? 255 : 0) - c) * amount));
  let low = 0;
  let high = 1;
  for (let i = 0; i < 10; i++) {
    const mid = (low + high) / 2;
    const level = luminance(mix(mid));
    if (lighten ? level < minimum : level > maximum) low = mid;
    else high = mid;
  }
  return toHex(mix(high));
}

export function readableColors(colors: ChatColors, scheme: ColorScheme): ChatColors {
  const dark = scheme === "dark";
  const canvas = mutedCanvas(colors.canvas, dark);
  const bubble = (color: string) => dark ? boundLuminance(color, 0, 0.055) : boundLuminance(color, 0.73, 1);
  return {
    accent: dark ? boundLuminance(colors.accent, 0.44, 1) : boundLuminance(colors.accent, 0, 0.12),
    canvas: dark ? boundLuminance(canvas, 0, 0.045) : boundLuminance(canvas, 0.66, 1),
    incoming: bubble(colors.incoming),
    outgoing: bubble(colors.outgoing),
  };
}

export function applyPalette(choice: PaletteChoice, scheme: ColorScheme) {
  const raw = choice.selected === "custom" ? choice.custom
    : choice.selected === "original" ? undefined : readPreset(choice.selected);
  const colors = raw && readableColors(raw, scheme);
  const { style } = document.documentElement;
  for (const field of colorFields) {
    const key = "--picked-" + field;
    if (colors) style.setProperty(key, colors[field]);
    else style.removeProperty(key);
  }
  if (colors) {
    // A near-black or near-white accent should not turn sender names into title text.
    style.setProperty("--picked-link", scheme === "dark"
      ? boundLuminance(colors.accent, 0.44, 0.58)
      : boundLuminance(colors.accent, 0.075, 0.12));
  } else {
    style.removeProperty("--picked-link");
  }
  document.documentElement.toggleAttribute("data-custom-palette", !!colors);
}
