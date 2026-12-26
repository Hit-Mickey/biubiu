import React, { useEffect, useState } from "react";
import { useForm } from "react-hook-form";

import { Tab, Tabs } from "@heroui/react";
import { useShallow } from "zustand/react/shallow";

import { detectPlatform } from "@/bridge/env";
import ScrollContainer from "@/components/scroll-container";
import { useAppUpdateStore } from "@/store/app-update";
import { useSettings } from "@/store/settings";

import BackupPanel from "./backup-panel";
import ListeningHistory from "./listening-history";
import MenuSettings from "./menu-settings";
import ProxySettings from "./proxy-settings";
import ShortcutSettingsPage from "./shortcut-settings";
import { SystemSettingsTab } from "./system-settings";

const useSystemSettingsForm = () => {
  const [appVersion, setAppVersion] = useState<string>("");
  const {
    fontFamily,
    primaryColor,
    backgroundColor,
    borderRadius,
    downloadPath,
    closeWindowOption,
    autoStart,
    audioQuality,
    lyricSearchSource,
    hiddenMenuKeys,
    displayMode,
    ffmpegPath,
    themeMode,
    pageTransition,
    showSearchHistory,
    proxySettings,
    reportPlayHistory,
    mixWithOtherApps,
  } = useSettings(
    useShallow(s => ({
      fontFamily: s.fontFamily,
      primaryColor: s.primaryColor,
      backgroundColor: s.backgroundColor,
      borderRadius: s.borderRadius,
      downloadPath: s.downloadPath,
      closeWindowOption: s.closeWindowOption,
      autoStart: s.autoStart,
      audioQuality: s.audioQuality,
      lyricSearchSource: s.lyricSearchSource,
      hiddenMenuKeys: s.hiddenMenuKeys,
      displayMode: s.displayMode,
      ffmpegPath: s.ffmpegPath,
      themeMode: s.themeMode,
      pageTransition: s.pageTransition,
      showSearchHistory: s.showSearchHistory,
      proxySettings: s.proxySettings,
      reportPlayHistory: s.reportPlayHistory,
      mixWithOtherApps: s.mixWithOtherApps,
    })),
  );
  const updateSettings = useSettings(s => s.update);
  const { isUpdateAvailable, latestVersion } = useAppUpdateStore(
    useShallow(s => ({
      isUpdateAvailable: s.isUpdateAvailable ?? false,
      latestVersion: s.latestVersion,
    })),
  );

  const { control, watch, setValue } = useForm<AppSettings>({
    defaultValues: {
      fontFamily,
      primaryColor,
      backgroundColor,
      borderRadius,
      downloadPath,
      closeWindowOption,
      autoStart,
      audioQuality,
      lyricSearchSource,
      hiddenMenuKeys,
      displayMode,
      ffmpegPath,
      themeMode,
      pageTransition,
      showSearchHistory,
      proxySettings: proxySettings ?? {
        type: "none",
        host: "",
        port: undefined,
        username: "",
        password: "",
      },
      reportPlayHistory,
      mixWithOtherApps,
    },
  });

  useEffect(() => {
    const subscription = watch((values, { name }) => {
      if (!name) return;
      const patch = { [name]: (values as any)[name] } as Partial<AppSettings>;
      updateSettings(patch);
      if (name === "proxySettings" && values.proxySettings && window.electron?.setProxySettings) {
        window.electron.setProxySettings(values.proxySettings as ProxySettings);
      }
    });
    return () => subscription.unsubscribe();
  }, [watch, updateSettings]);

  useEffect(() => {
    window.electron?.getAppVersion?.().then(v => setAppVersion(v));
  }, []);

  return {
    appVersion,
    audioQuality,
    control,
    isUpdateAvailable,
    latestVersion,
    setValue,
  };
};

const SettingsPage = () => {
  const system = useSystemSettingsForm();
  const isAndroid = detectPlatform() === "android";

  const settingTabs = [
    <Tab key="system" title="常规设置">
      <SystemSettingsTab {...system} />
    </Tab>,
    <Tab key="menu" title="菜单设置">
      <MenuSettings control={system.control} />
    </Tab>,
    ...(!isAndroid
      ? [
          <Tab key="shortcut" title="快捷键设置">
            <ShortcutSettingsPage />
          </Tab>,
        ]
      : []),
    <Tab key="library" title="曲库与备份">
      <Tabs
        variant="underlined"
        aria-label="曲库工具"
        defaultSelectedKey="records"
        classNames={{
          base: "settings-tab-row",
          tabList: "settings-tab-list",
          panel: "settings-panel",
        }}
      >
        <Tab key="records" title="听歌统计">
          <ListeningHistory />
        </Tab>
        <Tab key="backups" title="数据备份">
          <BackupPanel />
        </Tab>
      </Tabs>
    </Tab>,
    <Tab key="proxy" title="代理设置">
      <ProxySettings control={system.control} />
    </Tab>,
  ];

  return (
    <ScrollContainer enableBackToTop className="h-full w-full">
      <div className="settings-page m-auto mb-6 max-w-[900px] px-8 py-4">
        <div className="min-w-0 space-y-6">
          <h1>设置</h1>
          <Tabs
            aria-label="设置选项"
            classNames={{
              base: "settings-tab-row",
              tabList: "settings-tab-list",
              panel: "settings-panel px-1 py-0",
              cursor: "rounded-medium",
            }}
          >
            {settingTabs}
          </Tabs>
        </div>
      </div>
    </ScrollContainer>
  );
};

export default SettingsPage;
