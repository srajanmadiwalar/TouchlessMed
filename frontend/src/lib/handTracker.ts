import {
  FilesetResolver,
  HandLandmarker,
  type HandLandmarkerResult,
} from "@mediapipe/tasks-vision";

export type HandTrackerCallbacks = {
  onResults: (result: HandLandmarkerResult) => void;
  onError?: (error: Error) => void;
};

export type HandTrackerSession = {
  ready: Promise<void>;
  stop: () => void;
};

/**
 * Starts local camera capture and MediaPipe hand-landmark detection.
 * The camera stream and inference both run on the current device.
 */
export function startHandTracker(
  video: HTMLVideoElement,
  callbacks: HandTrackerCallbacks,
): HandTrackerSession {
  let stream: MediaStream | null = null;
  let landmarker: HandLandmarker | null = null;
  let animationFrameId: number | null = null;
  let stopped = false;
  let lastVideoTime = -1;

  const baseUrl = import.meta.env.BASE_URL.endsWith("/")
    ? import.meta.env.BASE_URL
    : `${import.meta.env.BASE_URL}/`;

  function stop() {
    stopped = true;

    if (animationFrameId !== null) {
      cancelAnimationFrame(animationFrameId);
      animationFrameId = null;
    }

    stream?.getTracks().forEach((track) => track.stop());
    stream = null;

    landmarker?.close();
    landmarker = null;

    video.pause();
    video.srcObject = null;
  }

  const ready = (async () => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error(
          "Camera access is unavailable. Open TouchlessMed on localhost or a secure HTTPS connection.",
        );
      }

      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: "user" },
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
      });

      if (stopped) {
        stream.getTracks().forEach((track) => track.stop());
        stream = null;
        return;
      }

      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      await video.play();

      const vision = await FilesetResolver.forVisionTasks(
        `${baseUrl}mediapipe/wasm`,
      );

      if (stopped) return;

      landmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: `${baseUrl}models/hand_landmarker.task`,
          // CPU is the safest compatibility choice across laptop browsers
          // and Android WebView. We can benchmark GPU acceleration later.
          delegate: "CPU",
        },
        runningMode: "VIDEO",
        numHands: 1,
        minHandDetectionConfidence: 0.6,
        minHandPresenceConfidence: 0.6,
        minTrackingConfidence: 0.6,
      });

      if (stopped) {
        landmarker.close();
        landmarker = null;
        return;
      }

      const detectFrame = () => {
        if (stopped || !landmarker) return;

        if (
          video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          video.currentTime !== lastVideoTime
        ) {
          lastVideoTime = video.currentTime;

          try {
            const result = landmarker.detectForVideo(video, performance.now());
            callbacks.onResults(result);
          } catch (error) {
            const normalizedError = error instanceof Error
              ? error
              : new Error(String(error));
            callbacks.onError?.(normalizedError);
          }
        }

        animationFrameId = requestAnimationFrame(detectFrame);
      };

      animationFrameId = requestAnimationFrame(detectFrame);
    } catch (error) {
      stop();
      const normalizedError = error instanceof Error
        ? error
        : new Error(String(error));
      callbacks.onError?.(normalizedError);
      throw normalizedError;
    }
  })();

  return { ready, stop };
}
