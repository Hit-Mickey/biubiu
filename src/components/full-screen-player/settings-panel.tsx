import { useEffect, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";

import { Switch } from "@heroui/react";
import { useShallow } from "zustand/shallow";

import { isHex } from "@/common/utils/color";
import ColorPicker from "@/components/color-picker";
import BilingualLyricsSwitch from "@/components/lyrics/bilingual-switch";
import { StatusLyricsLink } from "@/components/lyrics/status-lyrics-controls";
import { useFullScreenPlayerSettings } from "@/store/full-screen-player-settings";
import { usePlayList } from "@/store/play-list";

const FullScreenPlayerSettingsPanel = ({ isUiVisible = true }: { isUiVisible?: boolean }) => {
  const { playId, list } = usePlayList(
    useShallow(state => ({
      playId: state.playId,
      list: state.list,
    })),
  );
  const playItem = list.find(item => item.id === playId);
  const missingLocalCover =
    playItem?.source === "local" && !playItem.cover && window.electron.getPlatform() !== "android";
  const { showLyrics, showCover, showBlurredBackground, backgroundColor, lyricsColor, update } =
    useFullScreenPlayerSettings(
      useShallow(s => ({
        showLyrics: s.showLyrics,
        showCover: s.showCover,
        showBlurredBackground: s.showBlurredBackground,
        backgroundColor: s.backgroundColor,
        lyricsColor: s.lyricsColor,
        update: s.update,
      })),
    );

  const { control, setValue } = useForm({
    defaultValues: {
      showLyrics,
      showCover,
      showBlurredBackground,
      backgroundColor,
      lyricsColor,
    },
    mode: "onChange",
  });

  const [lyricsPickerOpen, setLyricsPickerOpen] = useState(false);
  const [backgroundPickerOpen, setBackgroundPickerOpen] = useState(false);

  useEffect(() => {
    if (!isUiVisible) {
      setLyricsPickerOpen(false);
      setBackgroundPickerOpen(false);
    }
  }, [isUiVisible]);

  useEffect(() => {
    setValue("showLyrics", showLyrics);
    setValue("showCover", showCover);
    setValue("showBlurredBackground", showBlurredBackground);
    setValue("backgroundColor", backgroundColor);
    setValue("lyricsColor", lyricsColor);
  }, [setValue, showLyrics, showCover, showBlurredBackground, backgroundColor, lyricsColor]);

  const values = useWatch({ control });

  useEffect(() => {
    if (!values || typeof values !== "object") return;
    update({
      showLyrics: values.showLyrics,
      showCover: values.showCover,
      showBlurredBackground: values.showBlurredBackground,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values?.showLyrics, values?.showCover, values?.showBlurredBackground, update]);

  useEffect(() => {
    if (!values || typeof values !== "object") return;
    const sanitizeColor = (v?: string) => (isHex(v) ? v! : "#ffffff");
    const id = window.setTimeout(() => {
      update({
        lyricsColor: sanitizeColor(values.lyricsColor),
        backgroundColor: sanitizeColor(values.backgroundColor),
      });
    }, 200);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values?.lyricsColor, values?.backgroundColor, update]);

  return (
    <div className="full-player-settings-form min-w-[320px] space-y-4">
      <div className="flex items-center justify-between">
        <div className="text-medium mr-6">显示歌词</div>
        <Controller
          control={control}
          name="showLyrics"
          render={({ field }) => <Switch isSelected={field.value} onValueChange={field.onChange} />}
        />
      </div>
      {values?.showLyrics && (
        <div className="flex items-center justify-between">
          <div className="text-medium mr-6">歌词字体颜色</div>
          <Controller
            control={control}
            name="lyricsColor"
            render={({ field }) => {
              const v = field.value;
              const pickerValue = isHex(v) ? v : "#ffffff";
              return (
                <ColorPicker
                  value={pickerValue}
                  onChange={hex => field.onChange(hex)}
                  isOpen={lyricsPickerOpen && isUiVisible}
                  onOpenChange={setLyricsPickerOpen}
                >
                  <div
                    className="border-default h-8 w-12 rounded-full border"
                    style={{ backgroundColor: field.value || undefined }}
                  />
                </ColorPicker>
              );
            }}
          />
        </div>
      )}
      {values?.showLyrics && <BilingualLyricsSwitch />}
      {window.electron.getPlatform() === "android" && <StatusLyricsLink player />}

      <div className="flex items-center justify-between">
        <div className="text-medium mr-6">显示封面</div>
        <Controller
          control={control}
          name="showCover"
          render={({ field }) => (
            <Switch isSelected={field.value} onValueChange={field.onChange} isDisabled={missingLocalCover} />
          )}
        />
      </div>

      <div className="flex items-center justify-between">
        <div className="text-medium mr-6">显示虚化背景</div>
        <Controller
          control={control}
          name="showBlurredBackground"
          render={({ field }) => <Switch isSelected={field.value} onValueChange={field.onChange} />}
        />
      </div>
      {!values?.showBlurredBackground && (
        <div className="flex items-center justify-between">
          <div className="text-medium mr-6">背景颜色</div>
          <Controller
            control={control}
            name="backgroundColor"
            render={({ field }) => {
              return (
                <ColorPicker
                  value={field.value}
                  onChange={hex => field.onChange(hex)}
                  isOpen={backgroundPickerOpen && isUiVisible}
                  onOpenChange={setBackgroundPickerOpen}
                >
                  <div
                    className="border-default h-8 w-12 rounded-full border"
                    style={{ backgroundColor: field.value }}
                  />
                </ColorPicker>
              );
            }}
          />
        </div>
      )}
    </div>
  );
};

export default FullScreenPlayerSettingsPanel;
