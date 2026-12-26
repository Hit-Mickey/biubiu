import { Select, SelectItem } from "@heroui/react";
import { RiArrowDownLine, RiArrowUpLine } from "@remixicon/react";

import { detectPlatform } from "@/bridge/env";
import IconButton from "@/components/icon-button";

import { sortFields, type SortOrder } from "./order";

export default function TrackSort({ listSort, setSort }: { listSort: SortOrder; setSort: (sort: SortOrder) => void }) {
  const android = detectPlatform() === "android";
  return (
    <>
      <Select
        aria-label="歌曲排序"
        size="sm"
        className="w-36"
        popoverProps={android ? { className: "min-w-36", placement: "bottom-end" } : undefined}
        disallowEmptySelection
        selectedKeys={[listSort.key]}
        renderValue={android ? items => items[0]?.textValue?.replace(/^文件(?=创建时间|更新时间)/, "") : undefined}
        onChange={event => {
          const field = sortFields.find(field => field.key === event.target.value);
          if (field) setSort({ ...listSort, key: field.key });
        }}
      >
        {sortFields.map(field => (
          <SelectItem key={field.key}>{field.name}</SelectItem>
        ))}
      </Select>
      <IconButton
        aria-label={listSort.descending ? "改为升序" : "改为降序"}
        tooltip={listSort.descending ? "改为升序" : "改为降序"}
        variant="flat"
        isDisabled={listSort.key === "default"}
        onPress={() => setSort({ ...listSort, descending: !listSort.descending })}
      >
        {listSort.descending ? <RiArrowDownLine size={16} /> : <RiArrowUpLine size={16} />}
      </IconButton>
    </>
  );
}
