import React, { useState } from "react";
import { useLocation, useNavigate } from "react-router";

import { RiArrowLeftLine, RiMenuLine, RiSearchLine } from "@remixicon/react";
import clx from "classnames";

import { DefaultMenuList } from "@/common/constants/menus";
import IconButton from "@/components/icon-button";
import { useUser } from "@/store/user";

import WindowAction from "../../components/window-action";
import AppUpdateNotify from "./app-update";
import Navigation from "./navigation";
import Search from "./search";
import UserCard from "./user";
import UserFeed from "./user-feed";

const platform = window.electron.getPlatform();

interface Props {
  phone: boolean;
  searching: boolean;
  onPanelChange: (panel?: "menu" | "search") => void;
}

const pageNames: Record<string, string> = {
  "/dynamic-feed": "动态",
  "/search": "搜索结果",
  "/settings": "设置",
  "/user": "个人主页",
  "/collection": "收藏夹",
};

const LayoutNavbar = ({ phone, searching, onPanelChange }: Props) => {
  const user = useUser(s => s.user);
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [isSearchFocused, setIsSearchFocused] = useState(false);
  const [isUserDropdownOpen, setIsUserDropdownOpen] = useState(false);

  const isNoDrag = isSearchFocused || isUserDropdownOpen;

  if (platform === "android" && pathname === "/settings/status-lyrics") {
    return (
      <header className="flex h-full items-center gap-2 px-2">
        <IconButton
          className="size-11"
          aria-label="返回"
          onPress={() => (window.history.state?.idx > 0 ? navigate(-1) : navigate("/settings", { replace: true }))}
        >
          <RiArrowLeftLine size={22} />
        </IconButton>
        <h1 className="text-lg font-semibold">悬浮窗状态栏歌词</h1>
      </header>
    );
  }
  if (phone) {
    if (searching) {
      return (
        <div className="phone-search flex h-full items-center pr-4 pl-1">
          <IconButton className="size-11 flex-none" aria-label="关闭搜索" onPress={() => onPanelChange()}>
            <RiArrowLeftLine size={22} />
          </IconButton>
          <Search onSubmit={() => onPanelChange()} />
        </div>
      );
    }
    const title =
      DefaultMenuList.find(item => item.href === pathname)?.title ??
      pageNames[pathname.replace(/^(\/[^/]+).*/, "$1")] ??
      "BiuBiu";
    return (
      <header className="phone-header grid h-full grid-cols-[1fr_auto_1fr] items-center pr-4 pl-2">
        <div className="flex items-center">
          <IconButton
            className="size-11"
            aria-label="打开导航菜单"
            aria-haspopup="dialog"
            onPress={() => onPanelChange("menu")}
          >
            <RiMenuLine size={22} />
          </IconButton>
          {user?.isLogin && <UserFeed />}
        </div>
        <h1 className="text-[17px] font-semibold">{title}</h1>
        <div className="flex items-center justify-end gap-1">
          <IconButton className="size-11" aria-label="搜索歌曲" onPress={() => onPanelChange("search")}>
            <RiSearchLine size={21} />
          </IconButton>
          <UserCard />
        </div>
      </header>
    );
  }

  return (
    <div
      className={clx("app-navbar flex h-full items-center justify-between pr-2 pl-4", {
        "window-drag": !isNoDrag,
        "window-no-drag": isNoDrag,
      })}
    >
      <div className="window-no-drag flex items-center justify-start space-x-2">
        {platform !== "android" && <Navigation />}
        <Search onFocusChange={setIsSearchFocused} />
      </div>
      <div className="window-no-drag flex items-center justify-center space-x-4">
        <AppUpdateNotify />
        {Boolean(user?.isLogin) && <UserFeed />}
        <UserCard onDropdownOpenChange={setIsUserDropdownOpen} />
        {["linux", "windows"].includes(platform) && <WindowAction />}
      </div>
    </div>
  );
};

export default LayoutNavbar;
