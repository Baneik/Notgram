import { describe, expect, it } from "vitest";
import { createSettingsBackup, decodeSettingsBackup, encodeSettingsBackup } from "../backup/settingsBackup";
import { parsePalette, readableColors, type PaletteChoice } from "./palette";

const custom = { accent: "#931453", canvas: "#eeeeee", incoming: "#ffffff", outgoing: "#fcdcfb" };

describe("chat colors", () => {
  it("keeps saved custom colors when selecting a different preset and drops unrelated data", () => {
    const palette: PaletteChoice = { selected: "grove", custom };
    const source = createSettingsBackup({
      lightPalette: palette, darkPalette: { selected: "iris" }, backgroundStyle: "dots",
    });
    expect(decodeSettingsBackup(encodeSettingsBackup(source))).toEqual(source);
    expect(parsePalette({ ...palette, custom: { ...custom, extra: true }, unrelated: 42 })).toEqual(palette);
  });

  it.each([null, {}, { selected: "unknown" }, { selected: "custom" },
    { selected: "custom", custom: { ...custom, canvas: "url(image)" } },
    { selected: "iris", custom: { ...custom, accent: "#ffff" } },
  ])("rejects invalid palette input %j", value => {
    expect(parsePalette(value)).toBeUndefined();
    expect(() => createSettingsBackup({ lightPalette: value as PaletteChoice })).toThrow("invalid-backup");
  });

  it("preserves readable colors and adjusts extreme combinations without changing the input", () => {
    expect(readableColors(custom, "light")).toEqual(custom);
    const luminance = (hex: string) => {
      const [r, g, b] = hex.match(/[a-f\d]{2}/gi)!.map(channel => parseInt(channel, 16) / 255)
        .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    for (const scheme of ["light", "dark"] as const) {
      for (const accent of ["#000000", "#ffffff", "#ff0000", "#ffff00", "#0000ff", "#00ffff"]) {
        const raw = { accent, canvas: accent, incoming: accent, outgoing: accent };
        const colors = readableColors(raw, scheme);
        const a = luminance(colors.accent) + 0.05;
        for (const bubble of [colors.incoming, colors.outgoing]) {
          const b = luminance(bubble) + 0.05;
          expect(scheme === "dark" ? a / b : b / a).toBeGreaterThanOrEqual(4.5);
        }
        const rgb = colors.canvas.match(/[a-f\d]{2}/gi)!.map(channel => parseInt(channel, 16));
        expect(Math.max(...rgb) - Math.min(...rgb)).toBeLessThanOrEqual(scheme === "dark" ? 4 : 6);
        expect(raw.canvas).toBe(accent);
      }
    }
  });
});
