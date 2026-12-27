import { lazy } from "react";
import type { RouteObject } from "react-router";

import Layout from "./layout";
import EmptyPage from "./pages/empty";
import MusicRecommend from "./pages/music-recommend";
import NotFound from "./pages/not-found";

const DownloadList = lazy(() => import("./pages/download-list"));
const DynamicFeed = lazy(() => import("./pages/dynamic-feed"));
const FollowList = lazy(() => import("./pages/follow-list"));
const History = lazy(() => import("./pages/history"));
const Later = lazy(() => import("./pages/later"));
const LocalMusicPage = lazy(() => import("./pages/local-music"));
const DesktopPlaylistsPage = lazy(() => import("./pages/desktop-playlists"));
const RemoteMusicPage = lazy(() => import("./pages/remote-music"));
const Search = lazy(() => import("./pages/search"));
const Settings = lazy(() => import("./pages/settings"));
const StatusLyricsSettings = lazy(() => import("./pages/settings/status-lyrics"));
const UserProfile = lazy(() => import("./pages/user-profile"));
const Folder = lazy(() => import("./pages/video-collection"));

const routes: RouteObject[] = [
  {
    path: "/",
    element: <Layout />,
    children: [
      {
        index: true,
        element: <MusicRecommend />,
      },
      {
        path: "later",
        element: <Later />,
      },
      {
        path: "history",
        element: <History />,
      },
      {
        path: "follow",
        element: <FollowList />,
      },
      {
        path: "collection/:id",
        element: <Folder />,
      },
      {
        path: "user/:id",
        element: <UserProfile />,
      },
      {
        path: "settings",
        element: <Settings />,
      },
      ...(window.electron.getPlatform() === "android"
        ? [{ path: "settings/status-lyrics", element: <StatusLyricsSettings /> }]
        : []),
      {
        path: "download-list",
        element: <DownloadList />,
      },
      {
        path: "dynamic-feed",
        element: <DynamicFeed />,
      },
      {
        path: "local-music",
        element: <LocalMusicPage />,
      },
      {
        path: "desktop-playlists",
        element: <DesktopPlaylistsPage />,
      },
      {
        path: "remote-music",
        element: <RemoteMusicPage />,
      },
      {
        path: "search",
        element: <Search />,
      },
      {
        path: "empty",
        element: <EmptyPage />,
      },
    ],
  },
  {
    path: "*",
    element: <NotFound />,
  },
];

export default routes;
