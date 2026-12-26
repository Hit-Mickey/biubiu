import { Select, SelectItem } from "@heroui/react";
import { RiArrowDownLine, RiArrowUpLine } from "@remixicon/react";

import IconButton from "@/components/icon-button";

import { sortFields, type SortOrder } from "./order";

export default function TrackSort({ listSort, setSort }: { listSort: SortOrder; setSort: (sort: SortOrder) => void }) {
  return (
    <>
      <Select
        aria-label="歌曲排序"
        size="sm"
        className="w-36"
        disallowEmptySelection
        selectedKeys={[listSort.key]}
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
