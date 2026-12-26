# libmpv

BiuBiu uses a dynamically loaded copy of libmpv for audio playback. The libraries
are separate from the application and can be replaced by compatible builds.

- Windows LGPL binaries and sources — https://github.com/mpv-player/mpv/releases/tag/v0.42.0
- macOS audio libraries and build recipes — https://github.com/media-kit/libmpv-darwin-build/tree/v0.7.3
- Android audio libraries and build recipes — https://github.com/media-kit/libmpv-android-audio-build/tree/v1.1.9
- Linux uses the host distribution's libmpv.

See the corresponding upstream build recipes for the exact revisions and licenses
of mpv, FFmpeg and their dependencies. The LGPL text is included in the package.
