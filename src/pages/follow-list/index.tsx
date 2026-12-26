import React, { useEffect, useRef, useState } from "react";

import { addToast, Button, Input, Spinner, Tooltip, useDisclosure } from "@heroui/react";
import { RiAddLine, RiDeleteBinLine, RiEditLine, RiSearchLine } from "@remixicon/react";

import ScrollContainer, { type ScrollRefObject } from "@/components/scroll-container";
import VirtualGridPageList from "@/components/virtual-grid-page-list";
import { getRelationFollowings, type RelationListItem } from "@/service/relation-followings";
import {
  deleteRelationTag,
  getRelationTag,
  getRelationTags,
  searchFollowings,
  type RelationTag,
  type RelationTagUser,
} from "@/service/relation-tag";
import { useModalStore } from "@/store/modal";
import { useUser } from "@/store/user";

import GroupModal from "./group-modal";
import SetGroupModal from "./set-group-modal";
import UserCard from "./user-card";

import "./style.css";

const PAGE_SIZE = 20;

const FollowList = () => {
  const user = useUser(s => s.user);
  const onOpenConfirmModal = useModalStore(s => s.onOpenConfirmModal);
  const scrollRef = useRef<ScrollRefObject>(null);

  const [list, setList] = useState<(RelationListItem | RelationTagUser)[]>([]);
  const [tags, setTags] = useState<RelationTag[]>([]);
  const [allCount, setAllCount] = useState<number>(0);
  const [activeTab, setActiveTab] = useState<string>("all");
  const page = useRef(0);
  const requests = useRef({ tags: 0, list: 0 });
  const pending = useRef(false);
  const members = useRef<typeof list>([]);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(true);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [inputValue, setInputValue] = useState("");

  const onSearchChange = (val: string) => {
    setInputValue(val);
  };

  const onSearchSubmit = () => {
    setSearchKeyword(inputValue);
  };

  const onClear = () => {
    setInputValue("");
    setSearchKeyword("");
  };

  // Modal State for Create/Rename
  const { isOpen, onOpen, onOpenChange, onClose } = useDisclosure();
  const [modalMode, setModalMode] = useState<"create" | "rename">("create");
  const [currentTag, setCurrentTag] = useState<RelationTag | null>(null);

  // Modal State for Set Group
  const setGroupModalDisclosure = useDisclosure();
  const [currentOperatingUser, setCurrentOperatingUser] = useState<RelationListItem | RelationTagUser | null>(null);

  // Derived state for current active tag
  const activeTagId = Number(activeTab);
  const isCustomTag = !isNaN(activeTagId) && activeTagId !== 0 && activeTagId !== -10;
  const activeTag = tags.find(t => t.tagid === activeTagId);

  const fetchTags = async () => {
    const id = ++requests.current.tags;
    try {
      const res = await getRelationTags();
      if (id !== requests.current.tags) return;
      if (res.code !== 0) throw new Error(res.message);
      setTags(res.data ?? []);
    } catch {
      if (id === requests.current.tags) addToast({ title: "加载关注分组失败", color: "warning" });
    }
  };

  useEffect(() => {
    const current = requests.current;
    setTags([]);
    setAllCount(0);
    setActiveTab("all");
    if (user?.mid) void fetchTags();
    return () => {
      current.tags++;
    };
  }, [user?.mid]);

  const fetchData = async (pn: number) => {
    if (!user?.mid || pending.current) return;
    pending.current = true;
    const id = ++requests.current.list;
    setLoading(true);
    setFailed(false);
    try {
      let items: typeof list;
      let total: number | undefined;
      if (activeTab === "all") {
        const res = searchKeyword
          ? await searchFollowings({ vmid: user.mid, pn, ps: PAGE_SIZE, name: searchKeyword })
          : await getRelationFollowings({ vmid: user.mid, pn, ps: PAGE_SIZE });
        if (id !== requests.current.list) return;
        if (res.code !== 0) throw new Error(res.message);
        items = res.data.list ?? [];
        total = res.data.total;
        if (!searchKeyword) setAllCount(total ?? 0);
      } else {
        const res = await getRelationTag({ tagid: activeTagId, pn, ps: PAGE_SIZE });
        if (id !== requests.current.list) return;
        if (res.code !== 0) throw new Error(res.message);
        items = res.data ?? [];
        total = activeTag?.count;
      }
      const previous = members.current;
      const seen = new Set(previous.map(u => u.mid));
      const added = items.filter(u => {
        if (seen.has(u.mid)) return false;
        seen.add(u.mid);
        return true;
      });
      members.current = previous.concat(added);
      setList(members.current);
      setHasMore(added.length > 0 && (total ? members.current.length < total : items.length >= PAGE_SIZE));
      page.current = pn;
    } catch {
      if (id === requests.current.list) setFailed(true);
    } finally {
      if (id === requests.current.list) {
        pending.current = false;
        setLoading(false);
      }
    }
  };

  const reload = async () => {
    pending.current = false;
    page.current = 0;
    members.current = [];
    setList([]);
    setHasMore(Boolean(user?.mid));
    if (!user?.mid) {
      setLoading(false);
      return;
    }
    const viewport = scrollRef.current?.osInstance()?.elements().viewport;
    if (viewport) viewport.scrollTop = 0;
    await fetchData(1);
  };

  useEffect(() => {
    const current = requests.current;
    void reload();
    return () => {
      current.list++;
    };
    // Only switching accounts, groups or searches invalidates pagination.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.mid, activeTab, searchKeyword]);

  const loadMore = () => {
    if (!loading && hasMore && !failed) void fetchData(page.current + 1);
  };

  // Open Create Modal
  const handleOpenCreate = () => {
    setModalMode("create");
    setCurrentTag(null);
    onOpen();
  };

  // Open Rename Modal
  const handleOpenRename = (tag: RelationTag) => {
    setModalMode("rename");
    setCurrentTag(tag);
    onOpen();
  };

  // Open Delete Modal
  const handleOpenDelete = (tag: RelationTag) => {
    onOpenConfirmModal({
      title: `删除分组${tag.name}`,
      type: "danger",
      confirmText: "删除",
      onConfirm: async () => {
        try {
          const res = await deleteRelationTag({ tagid: tag.tagid });
          if (res.code === 0) {
            addToast({ title: "删除分组成功", color: "success" });
            if (activeTab === String(tag.tagid)) {
              setActiveTab("all");
            }
            fetchTags();
            return true;
          } else {
            addToast({ title: res.message || "删除分组失败", color: "danger" });
            return false;
          }
        } catch {
          addToast({ title: "删除分组失败", color: "danger" });
          return false;
        }
      },
    });
  };

  const handleOpenSetGroup = (u: RelationListItem | RelationTagUser) => {
    setCurrentOperatingUser(u);
    setGroupModalDisclosure.onOpen();
  };

  return (
    <>
      <div className="follow-page h-full w-full min-w-0">
        <div className="follow-layout flex h-full min-h-0 w-full">
          <div className="follow-groups h-full w-50 shrink-0 pb-4">
            <div className="border-divider/40 flex h-full flex-col border-r">
              <div className="mb-2 flex items-center justify-between space-x-1 px-4">
                <h1 className="min-w-0 truncate">{activeTab === "all" ? "全部关注" : activeTag?.name || "我的关注"}</h1>
                <div className="flex items-center">
                  <Tooltip content="创建分组" closeDelay={0}>
                    <Button size="sm" radius="md" onPress={handleOpenCreate} isIconOnly variant="light">
                      <RiAddLine size={20} />
                    </Button>
                  </Tooltip>
                </div>
              </div>
              <ScrollContainer className="follow-group-scroll h-full min-h-0 w-full flex-1 px-2">
                <div className="follow-tabs flex min-h-0 flex-1 flex-col">
                  <Button
                    fullWidth
                    radius="md"
                    variant={activeTab === "all" ? "flat" : "light"}
                    className="justify-between px-3"
                    onPress={() => setActiveTab("all")}
                  >
                    <span className="truncate">{`全部关注${allCount ? `(${allCount})` : ""}`}</span>
                  </Button>
                  {tags.map(tag => {
                    const key = String(tag.tagid);
                    const isActive = activeTab === key;
                    return (
                      <Button
                        key={key}
                        fullWidth
                        radius="md"
                        variant={isActive ? "flat" : "light"}
                        className="justify-between px-3"
                        onPress={() => setActiveTab(key)}
                      >
                        <span className="truncate">{`${tag.name}${tag.count ? `(${tag.count})` : ""}`}</span>
                      </Button>
                    );
                  })}
                </div>
              </ScrollContainer>
            </div>
          </div>

          <div className="follow-results flex min-h-0 min-w-0 flex-1">
            <ScrollContainer ref={scrollRef} enableBackToTop className="h-full w-full px-4">
              <div className="flex min-h-full min-w-0 flex-col">
                <div className="mb-4 flex min-w-0 flex-wrap items-center justify-between">
                  <div className="flex items-center space-x-1">
                    {isCustomTag && activeTag && (
                      <>
                        <Tooltip content="修改分组名称" closeDelay={0}>
                          <Button
                            onPress={() => handleOpenRename(activeTag)}
                            isIconOnly
                            radius="md"
                            size="sm"
                            variant="light"
                          >
                            <RiEditLine size={18} />
                          </Button>
                        </Tooltip>
                        <Tooltip content="删除分组" closeDelay={0}>
                          <Button
                            onPress={() => handleOpenDelete(activeTag)}
                            isIconOnly
                            variant="light"
                            size="sm"
                            radius="md"
                            color="danger"
                          >
                            <RiDeleteBinLine size={18} />
                          </Button>
                        </Tooltip>
                      </>
                    )}
                  </div>
                  {activeTab === "all" && (
                    <div className="flex max-w-full min-w-0 items-center">
                      <Input
                        classNames={{
                          base: "w-64 max-w-full min-w-0",
                          inputWrapper: "h-10",
                        }}
                        placeholder="搜索关注"
                        size="sm"
                        radius="md"
                        startContent={<RiSearchLine size={16} />}
                        value={inputValue}
                        onValueChange={onSearchChange}
                        isClearable
                        onClear={onClear}
                        onKeyDown={e => {
                          if (e.key === "Enter") {
                            onSearchSubmit();
                          }
                        }}
                      />
                    </div>
                  )}
                </div>

                {loading && !list.length ? (
                  <div className="flex h-[40vh] items-center justify-center">
                    <Spinner label="加载中" />
                  </div>
                ) : (
                  <VirtualGridPageList
                    items={list}
                    itemKey="mid"
                    renderItem={item => <UserCard u={item} refresh={reload} onSetGroup={handleOpenSetGroup} />}
                    getScrollElement={() => scrollRef.current?.osInstance()?.elements().viewport || null}
                    onLoadMore={loadMore}
                    rowHeight={248}
                    singleColumnBelow={420}
                    hasMore={hasMore}
                    loading={loading}
                  />
                )}
                {!loading && hasMore && (
                  <div className="flex justify-center py-3">
                    <Button size="sm" variant="flat" onPress={() => void fetchData(page.current + 1)}>
                      {failed ? "加载失败，点击重试" : "加载更多"}
                    </Button>
                  </div>
                )}
              </div>
            </ScrollContainer>
          </div>
        </div>
      </div>
      <GroupModal
        isOpen={isOpen}
        onOpenChange={onOpenChange}
        onClose={onClose}
        mode={modalMode}
        tag={currentTag}
        onSuccess={fetchTags}
      />

      <SetGroupModal
        isOpen={setGroupModalDisclosure.isOpen}
        onOpenChange={setGroupModalDisclosure.onOpenChange}
        onClose={setGroupModalDisclosure.onClose}
        user={currentOperatingUser}
        tags={tags}
        onSuccess={reload}
      />
    </>
  );
};

export default FollowList;
