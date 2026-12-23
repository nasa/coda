import { FunctionComponent, RefObject } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faCameraRetro } from "@fortawesome/free-solid-svg-icons";
import { refEqual, useAppSelector } from "utils/useAppSelector";
import { usePlayheadDate } from "store/hooks";
import { captureVideoSnapshot } from "utils/video";
import styles from "./video-snapshot-button.module.css";

/**
 * Camera button shown below a video pane's fullscreen button. Saves the current frame at full
 * resolution as a PNG with the UTC time overlaid.
 */
export const VideoSnapshotButton: FunctionComponent<{
  /** The pane's fullscreen button classes, so both buttons look alike and show on hover together */
  className: string;
  videoElementRef: RefObject<HTMLVideoElement | null>;
  paneStateData: VideoPaneStateData;
  appSeconds: number;
  /** UTC time of the video's first frame, when the player knows it exactly (MTX recordings) */
  videoStartUtc?: string | null;
}> = ({ className, videoElementRef, paneStateData, appSeconds, videoStartUtc }) => {
  const source = useAppSelector((state) => state.framework.source, refEqual);
  const playheadDate = usePlayheadDate();

  return (
    <button
      className={`${className} ${styles.snapshotBtn}`}
      onClick={() =>
        captureVideoSnapshot({
          videoElement: videoElementRef.current,
          source,
          channel: paneStateData.channel,
          activeVideoFileID: paneStateData.activeVideoFileID,
          appSeconds,
          playheadDate,
          videoStartUtc,
        })
      }
      title="Save a full resolution snapshot of the current frame"
    >
      <FontAwesomeIcon icon={faCameraRetro} />
    </button>
  );
};
