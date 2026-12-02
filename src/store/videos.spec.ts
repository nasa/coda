import {
  addVideos,
  clearVideos,
  selectPlaybackVideos,
  setRestrictedManifest,
  setShowRestrictedVideo,
  videoSlice,
} from "./videos";
import { filterVisibleVideos, visibleVideosBySecond } from "utils/video";

const day = new Date("2026-12-02T00:00:00Z");
function manifest(id: string): FetchResponse<VideoFile[]> {
  const start = day.valueOf() / 1000 + 3600;
  return {
    data: [{ id, start, end: start + 10, downlink: 0 } as VideoFile],
    fetchMetadata: { success: true, timestamp: day.toISOString() },
  };
}

test("switches equal-sized manifests at the same playhead and respects the tab preference across updates", () => {
  const publicVideos = manifest("public");
  const restricted = manifest("restricted");
  const reduce = videoSlice.reducer;
  let videos = reduce(undefined, addVideos(publicVideos));
  const selectedIds = () => {
    const { videoFiles } = selectPlaybackVideos({ videos });
    return [
      visibleVideosBySecond(videoFiles, day).get("3600/0")?.[0],
      filterVisibleVideos(videoFiles, day)[0]?.id,
    ];
  };

  videos = reduce(videos, setRestrictedManifest(restricted));
  expect(selectedIds()).toEqual(["restricted", "restricted"]);
  videos = reduce(videos, setShowRestrictedVideo(false));
  expect(selectedIds()).toEqual(["public", "public"]);

  videos = reduce(videos, addVideos(manifest("public update")));
  videos = reduce(videos, setRestrictedManifest(manifest("restricted update")));
  expect(selectedIds()).toEqual(["public update", "public update"]);
  videos = reduce(videos, setShowRestrictedVideo(true));
  expect(selectedIds()).toEqual(["restricted update", "restricted update"]);
  videos = reduce(videos, setRestrictedManifest(null));
  expect(selectedIds()).toEqual(["public update", "public update"]);

  videos = reduce(videos, setShowRestrictedVideo(false));
  videos = reduce(videos, clearVideos());
  expect(videos.showRestrictedVideo).toBe(false);
  expect(videos.restrictedManifest).toBeNull();
  expect(selectPlaybackVideos({ videos }).videoFiles).toEqual([]);
});
