import { Check, CheckCheck, RotateCcw, SlidersHorizontal } from "lucide-react";
import { useState, type CSSProperties } from "react";
import { translate } from "../i18n";
import type { BackgroundStyle } from "../store/preferencesStore";
import { colorFields, originalPalette, paletteIds, readPreset, type PaletteChoice } from "../theme/palette";
import "./chatPalette.css";

interface Props {
  choice: PaletteChoice;
  background: BackgroundStyle;
  onPalette: (value: PaletteChoice) => void;
  onBackground: (value: BackgroundStyle) => void;
}

function ColorField({ label, value, onChange }: {
  label: string;
  value: string;
  onChange: (color: string) => void;
}) {
  const [draft, setDraft] = useState<string>();
  return (
    <div className="palette-field">
      <span>{label}</span>
      <div>
        <input type="color" aria-label={label} value={value}
          onChange={event => onChange(event.target.value)} />
        <input type="text" spellCheck={false} autoComplete="off" maxLength={7}
          aria-label={translate("{{value0}}（HEX）", { value0: label })}
          value={draft ?? value.toUpperCase()}
          onFocus={event => event.target.select()}
          onChange={event => {
            const next = event.target.value;
            setDraft(next);
            if (/^#?[\da-f]{6}$/i.test(next)) onChange("#" + next.slice(-6).toLowerCase());
          }}
          onBlur={() => setDraft(undefined)}
          onKeyDown={event => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      </div>
    </div>
  );
}

export function ChatPaletteSettings({ choice, background, onPalette, onBackground }: Props) {
  const labels = {
    original: translate("雾蓝"), lagoon: translate("晴海"), grove: translate("青杉"),
    apricot: translate("暖杏"), rose: translate("蔷薇"), iris: translate("鸢尾"),
  };
  const fields = {
    accent: translate("强调色"), canvas: translate("聊天底色"),
    incoming: translate("接收气泡"), outgoing: translate("发送气泡"),
  };
  const backgrounds = { plain: translate("简洁"), soft: translate("柔和"), dots: translate("点阵") };
  const colors = choice.selected === "custom" ? choice.custom! : readPreset(choice.selected);

  return (
    <div className="chat-palette">
      <div className="palette-preview" aria-hidden="true">
        <span>{translate("周末去看展吗？")}</span>
        <span>{translate("好呀，周六见！")} <CheckCheck size={15} /></span>
      </div>
      <div className="palette-heading">
        <strong>{translate("配色方案")}</strong>
        <button type="button" disabled={choice.selected === "original" && !choice.custom}
          onClick={() => onPalette(originalPalette)}>
          <RotateCcw size={13} />{translate("恢复配色")}
        </button>
      </div>
      <div className="palette-options" role="group" aria-label={translate("配色方案")}>
        {paletteIds.map(id => {
          const preset = readPreset(id);
          return (
            <button type="button" key={id} aria-pressed={choice.selected === id}
              onClick={() => onPalette({ ...choice, selected: id })}>
              <span style={{ "--sample-accent": preset.accent, "--sample-bubble": preset.outgoing } as CSSProperties}>
                {choice.selected === id && <Check size={15} strokeWidth={3} />}
              </span>
              {labels[id]}
            </button>
          );
        })}
        <button type="button" aria-pressed={choice.selected === "custom"}
          onClick={() => onPalette({ selected: "custom", custom: choice.custom ?? colors })}>
          <span><SlidersHorizontal size={16} /></span>{translate("自定义")}
        </button>
      </div>
      <div className="palette-fields">
        {colorFields.map(field => (
          <ColorField key={field} label={fields[field]} value={colors[field]}
            onChange={color => onPalette({ selected: "custom", custom: { ...colors, [field]: color } })} />
        ))}
      </div>
      <p>{translate("浅色和深色分别保存。聊天底色自动降低饱和度，配色会按文字对比度调整。")}</p>
      <div className="palette-heading"><strong>{translate("背景样式")}</strong></div>
      <div className="background-options" role="group" aria-label={translate("背景样式")}>
        {(["plain", "soft", "dots"] as const).map(style => (
          <button key={style} type="button" aria-pressed={background === style} onClick={() => onBackground(style)}>
            <span data-texture={style} />{backgrounds[style]}
            {background === style && <Check size={14} strokeWidth={2.5} />}
          </button>
        ))}
      </div>
    </div>
  );
}
