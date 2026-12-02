import { createSelector, createSlice } from "@reduxjs/toolkit";

export const restrictedVideoPreferenceKey = "coda.showRestrictedVideo";

function readRestrictedVideoPreference(): boolean {
  try {
    return globalThis.sessionStorage?.getItem(restrictedVideoPreferenceKey) !== "false";
  } catch {
    return true;
  }
}

type VideoStoreState = VideosState & {
  restrictedManifest: FetchResponse<VideoFile[]> | null;
  showRestrictedVideo: boolean;
};

export const initialState: VideoStoreState = {
  restrictedManifest: null,
  showRestrictedVideo: readRestrictedVideoPreference(),
  videoFiles: [],
  mtxPlaybackAvailability: {},
  mtxHlsEndpoints: [],
  metadataIo: null,
  metadataMtx: null,
};

export const videoSlice = createSlice({
  name: "video",
  initialState,
  reducers: {
    /** Add new video files to the store */
    addVideos: (state, action: { payload: FetchResponse<VideoFile[]> }) => {
      state.videoFiles = action.payload.data || []; // null returned when retriever error
      state.metadataIo = action.payload.fetchMetadata;
    },

    setRestrictedManifest: (state, action: { payload: FetchResponse<VideoFile[]> | null }) => {
      state.restrictedManifest = action.payload;
    },

    setShowRestrictedVideo: (state, action: { payload: boolean }) => {
      state.showRestrictedVideo = action.payload;
    },

    /** Clear all videos from the store */
    clearVideos: (state) => {
      state.restrictedManifest = null;
      state.videoFiles = [];
      state.metadataIo = null;
    },

    /** An error occured fetching video metadata */
    fetchErrorIo: (state, action: { payload: string }) => {
      const error = action.payload.replace(/key=.*&/, "key=[key]&");
      state.metadataIo = {
        success: false,
        error,
        timestamp: state.metadataIo?.timestamp || new Date().toISOString(),
      };
    },

    /** An error occured fetching MTX video metadata */
    fetchErrorMtx: (state, action: { payload: string }) => {
      const error = action.payload.replace(/key=.*&/, "key=[key]&");
      state.metadataMtx = {
        success: false,
        error,
        timestamp: state.metadataMtx?.timestamp || new Date().toISOString(),
      };
    },

    setMtxPlayback: (state, action: { payload: FetchResponse<MTXApiResponses> }) => {
      state.mtxPlaybackAvailability = action.payload.data?.mtxPlaybackAvailability || {};
      state.mtxHlsEndpoints = action.payload.data?.mtxHlsEndpoints || [];
      state.metadataMtx = action.payload.fetchMetadata;
    },
  },
});

export const {
  addVideos,
  clearVideos,
  fetchErrorIo,
  fetchErrorMtx,
  setMtxPlayback,
  setRestrictedManifest,
  setShowRestrictedVideo,
} = videoSlice.actions;

/** The same manifest drives playback, channel availability, status and timeline coverage. */
export const selectPlaybackVideos = createSelector(
  [(state: { videos: VideoStoreState }) => state.videos],
  ({
    restrictedManifest,
    showRestrictedVideo,
    videoFiles,
    metadataIo,
    mtxPlaybackAvailability,
    mtxHlsEndpoints,
    metadataMtx,
  }): VideosState => {
    const selected = showRestrictedVideo ? restrictedManifest : null;
    return {
      videoFiles: selected?.data ?? videoFiles,
      metadataIo: selected?.fetchMetadata ?? metadataIo,
      mtxPlaybackAvailability,
      mtxHlsEndpoints,
      metadataMtx,
    };
  }
);
