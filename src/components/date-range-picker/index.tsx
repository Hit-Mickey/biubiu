import { useState } from "react";

import {
  Button,
  DateRangePicker as HeroDateRangePicker,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tab,
  Tabs,
  type DateValue,
  type RangeValue,
} from "@heroui/react";
import { getLocalTimeZone } from "@internationalized/date";
import { RiCalendarLine } from "@remixicon/react";
import moment from "moment";

import { detectPlatform } from "@/bridge/env";

const presets = [
  { key: "all", label: "全部时间" },
  { key: "today", label: "今天" },
  { key: "yesterday", label: "昨天" },
  { key: "week", label: "近一周" },
];

interface Props {
  onDateRangeChange?: (range: { start?: number; end?: number } | null) => void;
}

const DateRangePicker = ({ onDateRangeChange }: Props) => {
  const android = detectPlatform() === "android";
  const [open, setOpen] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string>("all");
  const [dateRange, setDateRange] = useState<RangeValue<DateValue> | null>(null);

  const handlePresetChange = (key: string) => {
    setOpen(false);
    setSelectedKey(key);
    setDateRange(null); // Clear manual picker when preset is selected

    let start: number | undefined;
    let end: number | undefined;

    switch (key) {
      case "all":
        start = undefined;
        end = undefined;
        break;
      case "today":
        start = moment().startOf("day").valueOf();
        end = moment().endOf("day").valueOf();
        break;
      case "yesterday":
        start = moment().subtract(1, "days").startOf("day").valueOf();
        end = moment().subtract(1, "days").endOf("day").valueOf();
        break;
      case "week":
        start = moment().subtract(7, "days").startOf("day").valueOf();
        end = moment().endOf("day").valueOf();
        break;
    }

    onDateRangeChange?.(key === "all" ? null : { start, end });
  };

  const handleDateRangeChange = (value: RangeValue<DateValue> | null) => {
    setDateRange(value);
    setSelectedKey(""); // Clear preset selection when manual picker is used

    if (value && value.start && value.end) {
      setOpen(false);
      const start = value.start.toDate(getLocalTimeZone()).getTime();
      const end = value.end.toDate(getLocalTimeZone()).getTime();
      onDateRangeChange?.({ start, end });
    } else {
      onDateRangeChange?.(null);
    }
  };

  const options = (
    <div className={android ? "flex w-full flex-col gap-2" : "-ml-1 flex items-center space-x-4"}>
      <Tabs
        aria-label="时间范围"
        variant="light"
        selectedKey={selectedKey}
        onSelectionChange={key => handlePresetChange(key as string)}
        classNames={{
          cursor: "rounded-medium",
          tabList: android ? "gap-0 w-full px-0" : undefined,
          tab: android ? "px-1 text-sm" : undefined,
        }}
      >
        {presets.map(preset => (
          <Tab key={preset.key} title={preset.label} />
        ))}
      </Tabs>

      <div className={android ? "w-full" : "w-64"}>
        <HeroDateRangePicker
          aria-label="选择日期范围"
          // @ts-ignore 忽略类型检查，因为 HeroDateRangePicker 的类型定义有问题
          value={dateRange}
          onChange={handleDateRangeChange}
          visibleMonths={android ? 1 : 2}
        />
      </div>
    </div>
  );
  if (!android) return options;
  return (
    <Popover placement="bottom-start" isOpen={open} onOpenChange={setOpen}>
      <PopoverTrigger>
        <Button
          className="shrink-0 px-2"
          variant="light"
          aria-label="按日期筛选"
          color={selectedKey === "all" ? "default" : "primary"}
          startContent={<RiCalendarLine size={17} />}
        >
          {presets.find(item => item.key === selectedKey)?.label ?? "自定义"}
        </Button>
      </PopoverTrigger>
      <PopoverContent aria-label="时间范围" className="w-[min(19rem,calc(100vw-2rem))] p-2">
        {options}
      </PopoverContent>
    </Popover>
  );
};

export default DateRangePicker;
