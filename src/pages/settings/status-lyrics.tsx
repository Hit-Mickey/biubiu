import { useState } from "react";

import { Button, Slider, Switch } from "@heroui/react";
import { RiArrowRightSLine } from "@remixicon/react";

import ColorPicker from "@/components/color-picker";
import { StatusLyricsSwitch } from "@/components/lyrics/status-lyrics-controls";
import ScrollContainer from "@/components/scroll-container";
import { defaultStatusStyle, useStatusLyrics } from "@/store/status-lyrics";

const card = "bg-default-100/70 rounded-2xl p-4 space-y-5";
const sectionTitle = "text-default-500 mb-2 px-3 text-sm font-medium";

function Adjustment({
  name,
  label,
  min,
  max,
  unit,
  step = 1,
}: {
  name: "horizontal" | "vertical" | "width" | "size";
  label: string;
  min: number;
  max: number;
  unit: string;
  step?: number;
}) {
  const value = useStatusLyrics(s => s.style[name]);
  const update = useStatusLyrics(s => s.update);
  return (
    <Slider
      label={label}
      aria-label={label}
      minValue={min}
      maxValue={max}
      step={step}
      value={value}
      getValue={() => `${value.toFixed(step < 1 ? 1 : 0)} ${unit}`}
      onChange={next => {
        if (typeof next === "number") update({ [name]: next });
      }}
      classNames={{ label: "text-base", value: "text-base tabular-nums", trackWrapper: "py-2" }}
    />
  );
}

function Option({
  name,
  label,
  hint,
}: {
  name: "leftAlign" | "hideTranslation" | "hideInPlayer";
  label: string;
  hint?: string;
}) {
  const checked = useStatusLyrics(s => s.style[name]);
  const update = useStatusLyrics(s => s.update);
  return (
    <Switch
      disableAnimation
      isSelected={checked}
      onValueChange={value => update({ [name]: value })}
      classNames={{
        base: "m-0 flex w-full max-w-none flex-row-reverse justify-between gap-3 p-0",
        wrapper: "m-0 shrink-0",
        label: "ms-0 min-w-0",
      }}
    >
      {label}
      {hint && <span className="text-default-500 mt-1 block text-sm">{hint}</span>}
    </Switch>
  );
}

export default function StatusLyricsSettings() {
  const [picker, setPicker] = useState(false);
  const color = useStatusLyrics(s => s.style.color);
  const update = useStatusLyrics(s => s.update);
  return (
    <ScrollContainer className="h-full w-full">
      <div className="mx-auto max-w-xl space-y-6 px-4 pt-3 pb-6">
        <div className="bg-default-100/70 flex items-center justify-between gap-3 rounded-2xl p-4">
          <div className="min-w-0">
            <h2 className="font-medium">悬浮窗状态栏歌词</h2>
            <p className="text-default-500 mt-1 text-sm">
              请在系统设置中允许 BiuBiu 显示在其他应用上层。播放带同步歌词的歌曲时可实时调整，暂停后自动隐藏。
            </p>
          </div>
          <StatusLyricsSwitch />
        </div>
        <section>
          <h2 className={sectionTitle}>位置</h2>
          <div className={card}>
            <Adjustment name="horizontal" label="左右位置" min={0} max={100} unit="%" />
            <Adjustment name="vertical" label="上下位置" min={0} max={200} unit="px" />
            <Adjustment name="width" label="宽度" min={60} max={600} unit="dp" />
          </div>
        </section>
        <section>
          <h2 className={sectionTitle}>样式</h2>
          <div className={card}>
            <Adjustment name="size" label="大小" min={8} max={30} step={0.5} unit="dp" />
            <ColorPicker
              value={color}
              presets={["#ffffff", "#191919", "#1088ff", "#ffce54", "#59e1b9", "#fd8fae"]}
              onChange={color => update({ color })}
              isOpen={picker}
              onOpenChange={setPicker}
            >
              <button type="button" className="flex min-h-10 w-full items-center gap-2 text-start">
                <span className="flex-1">选择颜色</span>
                <span className="border-default-300 h-6 w-10 rounded-full border" style={{ backgroundColor: color }} />
                <RiArrowRightSLine className="text-default-500" size={20} />
              </button>
            </ColorPicker>
            <Option name="leftAlign" label="歌词文本居左对齐" hint="关闭时在设定宽度内居中显示。" />
            <Option name="hideTranslation" label="状态栏歌词不显示翻译" hint="根据相同的时间戳识别译文。" />
            <Option name="hideInPlayer" label="在播放界面隐藏" hint="切到其他应用后恢复显示。" />
          </div>
        </section>
        <Button className="w-full" variant="flat" onPress={() => update(defaultStatusStyle)}>
          恢复默认位置和样式
        </Button>
      </div>
    </ScrollContainer>
  );
}
