import React, { useMemo } from "react";
import { useLocation, useParams } from "react-router";

import { Avatar, Button, Link as HeroLink, Tooltip } from "@heroui/react";
import clx from "classnames";
import { twMerge } from "tailwind-merge";

import { detectPlatform } from "@/bridge/env";

export interface MenuItemProps {
  /** 菜单项标签 */
  title: string;
  /** 菜单项链接 */
  href?: string;
  /** 唯一标识，用于排序等场景 */
  id?: number | string;
  /** 菜单项图标 */
  icon?: React.ComponentType<{ size?: number | string; className?: string }>;
  /** 封面 */
  cover?: string;
  /** 激活状态图标 */
  activeIcon?: React.ComponentType<{ size?: number | string; className?: string }>;
  className?: string;
  onPress?: VoidFunction;
  collapsed?: boolean;
  /** 用于 dnd-kit 等场景，把拖拽监听器绑定到可交互元素上 */
  dndProps?: { className?: string } & Record<string, unknown>;
}

const MenuItem: React.FC<MenuItemProps> = ({
  title,
  href,
  cover,
  icon: Icon,
  activeIcon: ActiveIcon,
  className,
  onPress,
  collapsed,
  dndProps,
}) => {
  const android = (window.electron?.getPlatform?.() ?? detectPlatform()) === "android";
  const location = useLocation();
  const { id } = useParams();

  const isActive = useMemo(() => {
    return location.pathname === href || (id && href?.split("?")[0].includes(id));
  }, [location.pathname, href, id]);

  const iconContent = useMemo(() => {
    const icon =
      isActive && ActiveIcon ? (
        <ActiveIcon size={18} className="text-primary" />
      ) : Icon ? (
        <Icon size={18} />
      ) : undefined;

    if (icon && (android || !collapsed)) {
      return icon;
    }

    return (
      <Avatar
        name={title}
        src={cover ? `${cover}@672w_378h_1c.avif` : undefined}
        showFallback
        radius="md"
        fallback={icon}
        alt={title}
        className="h-10 w-10 flex-none"
      />
    );
  }, [android, cover, isActive, Icon, ActiveIcon, title, collapsed]);

  const { className: dndClassName, ...dndRest } = (dndProps ?? {}) as {
    className?: string;
  } & Record<string, unknown>;

  if (collapsed) {
    return (
      <Tooltip closeDelay={0} content={title} placement="right" offset={-3}>
        <Button
          as={href ? HeroLink : "button"}
          href={href}
          aria-current={isActive ? "page" : undefined}
          aria-label={title}
          fullWidth
          variant={isActive ? "flat" : "light"}
          color={isActive ? "primary" : "default"}
          onPress={onPress}
          className={clx("w-full min-w-0 justify-center rounded-md px-0 py-1", className, dndClassName, {
            "h-10": android,
            "h-auto": !android,
            "text-primary": isActive,
          })}
          {...(dndRest as any)}
        >
          {iconContent}
        </Button>
      </Tooltip>
    );
  }

  return (
    <Button
      as={href ? HeroLink : "button"}
      href={href}
      aria-current={isActive ? "page" : undefined}
      fullWidth
      disableRipple
      variant={isActive ? "flat" : "light"}
      color={isActive ? "primary" : "default"}
      onPress={onPress}
      startContent={iconContent}
      className={twMerge("justify-start px-2 text-inherit", className, dndClassName)}
      {...(dndRest as any)}
    >
      <span className="side-menu-label pointer-events-none truncate">{title}</span>
    </Button>
  );
};

export default MenuItem;
