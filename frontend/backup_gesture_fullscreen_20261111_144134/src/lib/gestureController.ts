/**
 * TouchlessMed local gesture controller.
 *
 * Input contract: MediaPipe Tasks `result.landmarks[0]` (normalized image
 * landmarks, 21 points, including the approximate z component). The geometry
 * helpers below intentionally use the same coordinate system and landmark
 * indices as backend/hand_detection.py. Never pass worldLandmarks here.
 */

export type LocalGestureAction =
  | "NEXT_IMAGE"
  | "PREVIOUS_IMAGE"
  | "SET_ZOOM"
  | "RESET"
  | "ROTATE_LEFT"
  | "ROTATE_RIGHT"
  | "USE_SUGGESTION"
  | "ENTER_FULLSCREEN"
  | "EXIT_FULLSCREEN";

type Landmark = { x: number; y: number; z: number };
type GestureName =
  | "NEUTRAL"
  | "NEXT IMAGE"
  | "PREVIOUS IMAGE"
  | "PINCH ZOOM"
  | "RESET"
  | "THUMBS UP";
type FingerStates = {
  indexUp: boolean;
  middleUp: boolean;
  ringUp: boolean;
  pinkyUp: boolean;
  thumbExtended: boolean;
  indexAngle: number;
  middleAngle: number;
  ringAngle: number;
  pinkyAngle: number;
};

type RotationAction = "ROTATE_LEFT" | "ROTATE_RIGHT";

export type GestureControllerCallbacks = {
  onAction: (action: LocalGestureAction, gesture: string, zoom?: number) => void;
  onStatus?: (status: string) => void;
};

const STABLE_FRAMES = 5;
const PINCH_START_DISTANCE = 0.55;
const ZOOM_MIN = 50;
const ZOOM_MAX = 200;
const ZOOM_SEND_INTERVAL_MS = 80;
const ZOOM_SEND_THRESHOLD = 1;
const DISTANCE_SMOOTHING = 0.35;
const SUGGESTION_HOLD_MS = 1500;
const WRIST_TILT_THRESHOLD_DEG = 28;
const WRIST_TILT_REARM_DEG = 12;
const WRIST_CALIBRATION_FRAMES = 8;
const WRIST_ROTATION_COOLDOWN_MS = 900;

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

function distance2D(a: Landmark, b: Landmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function normalizedPinchDistance(points: Landmark[]): number {
  const palmSize = Math.max(distance2D(points[0], points[9]), 0.001);
  return distance2D(points[4], points[8]) / palmSize;
}

function angleAtJoint(a: Landmark, b: Landmark, c: Landmark): number {
  const ba = [a.x - b.x, a.y - b.y, a.z - b.z];
  const bc = [c.x - b.x, c.y - b.y, c.z - b.z];
  const baLength = Math.hypot(...ba);
  const bcLength = Math.hypot(...bc);
  if (baLength < 1e-8 || bcLength < 1e-8) return 0;
  const cosine = clamp(
    (ba[0] * bc[0] + ba[1] * bc[1] + ba[2] * bc[2]) / (baLength * bcLength),
    -1,
    1,
  );
  return Math.acos(cosine) * (180 / Math.PI);
}

function getFingerStates(points: Landmark[]): FingerStates {
  // PIP joint angles. The DIP landmarks (7, 11, 15, 19) are used to
  // preserve the same geometry as the previously working Python detector.
  const indexAngle = angleAtJoint(points[5], points[6], points[7]);
  const middleAngle = angleAtJoint(points[9], points[10], points[11]);
  const ringAngle = angleAtJoint(points[13], points[14], points[15]);
  const pinkyAngle = angleAtJoint(points[17], points[18], points[19]);
  const extensionThreshold = 150;
  const thumbExtended =
    distance2D(points[4], points[5]) > distance2D(points[3], points[5]) * 1.1;

  return {
    indexUp: indexAngle >= extensionThreshold,
    middleUp: middleAngle >= extensionThreshold,
    ringUp: ringAngle >= extensionThreshold,
    pinkyUp: pinkyAngle >= extensionThreshold,
    thumbExtended,
    indexAngle,
    middleAngle,
    ringAngle,
    pinkyAngle,
  };
}

function isThumbsUp(points: Landmark[], states: FingerStates): boolean {
  const longFingersFolded = !(
    states.indexUp || states.middleUp || states.ringUp || states.pinkyUp
  );
  const thumbPointsUp = points[4].y < points[3].y - 0.035;
  const fingersSeparated = normalizedPinchDistance(points) > PINCH_START_DISTANCE;
  return longFingersFolded && states.thumbExtended && thumbPointsUp && fingersSeparated;
}

function classifyGesture(points: Landmark[], states: FingerStates): GestureName {
  const otherThreeFolded = !(states.middleUp || states.ringUp || states.pinkyUp);
  const pinchDistance = normalizedPinchDistance(points);

  // Pinch is deliberately evaluated before navigation. This prevents a
  // partially changing index pose from issuing Next/Previous mid-zoom.
  if (
    states.thumbExtended &&
    states.indexAngle >= 115 &&
    otherThreeFolded &&
    pinchDistance <= PINCH_START_DISTANCE
  ) {
    return "PINCH ZOOM";
  }

  if (isThumbsUp(points, states)) return "THUMBS UP";

  const longFingersFolded = !(
    states.indexUp || states.middleUp || states.ringUp || states.pinkyUp
  );

  if (longFingersFolded && !states.thumbExtended) return "RESET";
  // A thumb-down pose is neutral, never zoom or reset.
  if (longFingersFolded && states.thumbExtended) return "NEUTRAL";

  if (states.indexUp && !states.middleUp && !states.ringUp && !states.pinkyUp) {
    return "NEXT IMAGE";
  }

  if (states.indexUp && states.middleUp && !states.ringUp && !states.pinkyUp) {
    return "PREVIOUS IMAGE";
  }

  return "NEUTRAL";
}

function palmRollAngle(points: Landmark[]): number {
  return Math.atan2(
    points[17].y - points[5].y,
    points[17].x - points[5].x,
  );
}

function wrappedAngleDelta(angle: number, reference: number): number {
  const delta = ((angle - reference + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  return delta * (180 / Math.PI);
}

class WristTiltDetector {
  private referenceAngle: number | null = null;
  private openFrames = 0;
  private armed = true;
  private lastRotationTime = 0;
  private tiltCandidate: RotationAction | null = null;
  private tiltFrames = 0;

  reset(): void {
    this.referenceAngle = null;
    this.openFrames = 0;
    this.armed = true;
    this.lastRotationTime = 0;
    this.tiltCandidate = null;
    this.tiltFrames = 0;
  }

  update(
    points: Landmark[],
    states: FingerStates,
    now: number,
    enabled: boolean,
  ): RotationAction | null {
    const isOpenPalm =
      states.indexUp && states.middleUp && states.ringUp && states.pinkyUp;

    if (!enabled || !isOpenPalm) {
      this.openFrames = 0;
      this.tiltCandidate = null;
      this.tiltFrames = 0;
      return null;
    }

    const angle = palmRollAngle(points);
    this.openFrames += 1;

    if (this.referenceAngle === null) {
      if (this.openFrames >= WRIST_CALIBRATION_FRAMES) {
        this.referenceAngle = angle;
      }
      return null;
    }

    const delta = wrappedAngleDelta(angle, this.referenceAngle);

    if (!this.armed) {
      if (Math.abs(delta) <= WRIST_TILT_REARM_DEG) {
        this.armed = true;
        this.referenceAngle = angle;
        this.tiltCandidate = null;
        this.tiltFrames = 0;
      }
      return null;
    }

    let direction: RotationAction | null = null;
    if (delta >= WRIST_TILT_THRESHOLD_DEG) direction = "ROTATE_RIGHT";
    else if (delta <= -WRIST_TILT_THRESHOLD_DEG) direction = "ROTATE_LEFT";

    if (!direction) {
      this.tiltCandidate = null;
      this.tiltFrames = 0;
      return null;
    }

    if (direction === this.tiltCandidate) this.tiltFrames += 1;
    else {
      this.tiltCandidate = direction;
      this.tiltFrames = 1;
    }

    if (
      this.tiltFrames >= 3 &&
      now - this.lastRotationTime >= WRIST_ROTATION_COOLDOWN_MS
    ) {
      this.armed = false;
      this.lastRotationTime = now;
      this.tiltCandidate = null;
      this.tiltFrames = 0;
      return direction;
    }

    return null;
  }
}

export class GestureController {
  private candidateGesture: GestureName = "NEUTRAL";
  private stableCount = 0;
  private lastTriggeredGesture: GestureName | null = null;

  private pinchModeActive = false;
  private pinchReleaseCount = 0;
  private pinchBaselineDistance: number | null = null;
  private smoothedPinchDistance: number | null = null;
  private currentZoom = 100;
  private pinchStartZoom = 100;
  private lastSentZoom = 100;
  private lastZoomSendTime = 0;

  private suggestionStartedAt: number | null = null;
  private suggestionFired = false;
  private wristTiltDetector = new WristTiltDetector();
  private lastStatus = "";

  reset(): void {
    this.candidateGesture = "NEUTRAL";
    this.stableCount = 0;
    this.lastTriggeredGesture = null;
    this.pinchModeActive = false;
    this.pinchReleaseCount = 0;
    this.pinchBaselineDistance = null;
    this.smoothedPinchDistance = null;
    this.currentZoom = 100;
    this.pinchStartZoom = 100;
    this.lastSentZoom = 100;
    this.lastZoomSendTime = 0;
    this.suggestionStartedAt = null;
    this.suggestionFired = false;
    this.wristTiltDetector.reset();
    this.lastStatus = "";
  }

  process(
    landmarks: Landmark[] | null,
    viewerZoom: number,
    callbacks: GestureControllerCallbacks,
  ): void {
    const now = performance.now();

    if (!landmarks || landmarks.length < 21) {
      this.handleLostHand();
      this.setStatus("No hand detected · show one hand", callbacks);
      return;
    }

    const points = landmarks;
    const states = getFingerStates(points);
    const rawGesture = classifyGesture(points, states);

    const rotationAction = this.wristTiltDetector.update(
      points,
      states,
      now,
      !this.pinchModeActive,
    );

    if (rotationAction) {
      callbacks.onAction(
        rotationAction,
        rotationAction === "ROTATE_RIGHT" ? "Wrist tilt clockwise" : "Wrist tilt counter-clockwise",
      );
    }

    const suggestionPose = rawGesture === "THUMBS UP" && !this.pinchModeActive;
    if (!suggestionPose) {
      this.suggestionStartedAt = null;
      this.suggestionFired = false;
    } else {
      if (this.suggestionStartedAt === null) this.suggestionStartedAt = now;
      const elapsed = now - this.suggestionStartedAt;
      const progress = Math.min(1, elapsed / SUGGESTION_HOLD_MS);
      this.setStatus(`Thumbs up · hold ${Math.round(progress * 100)}%`, callbacks);
      if (progress >= 1 && !this.suggestionFired) {
        this.suggestionFired = true;
        this.lastTriggeredGesture = "THUMBS UP";
        callbacks.onAction("USE_SUGGESTION", "Thumbs up · suggestion approval");
      }
    }

    let detectedGesture = rawGesture;
    let pinchTrackingThisFrame = false;

    if (this.pinchModeActive) {
      // Only a deliberately neutral/open palm releases pinch mode. Transient
      // NEXT/PREVIOUS/RESET classifications stay locked inside pinch mode.
      if (rawGesture === "NEUTRAL") {
        this.pinchReleaseCount += 1;
        this.candidateGesture = "NEUTRAL";
        this.stableCount = Math.min(this.pinchReleaseCount, STABLE_FRAMES);

        if (this.pinchReleaseCount >= STABLE_FRAMES) {
          this.pinchModeActive = false;
          this.pinchReleaseCount = 0;
          this.pinchBaselineDistance = null;
          this.smoothedPinchDistance = null;
          this.lastTriggeredGesture = null;
          detectedGesture = "NEUTRAL";
          this.setStatus("Pinch released · navigation ready", callbacks);
        } else {
          detectedGesture = "PINCH ZOOM";
          pinchTrackingThisFrame = true;
        }
      } else {
        this.pinchReleaseCount = 0;
        detectedGesture = "PINCH ZOOM";
        this.candidateGesture = "PINCH ZOOM";
        this.stableCount = STABLE_FRAMES;
        pinchTrackingThisFrame = true;
      }
    } else {
      if (detectedGesture === this.candidateGesture) this.stableCount += 1;
      else {
        this.candidateGesture = detectedGesture;
        this.stableCount = 1;
      }

      if (this.stableCount >= STABLE_FRAMES) {
        if (detectedGesture === "NEUTRAL") {
          this.lastTriggeredGesture = null;
          this.pinchBaselineDistance = null;
          this.smoothedPinchDistance = null;
        } else if (detectedGesture === "PINCH ZOOM") {
          this.pinchModeActive = true;
          this.pinchReleaseCount = 0;
          pinchTrackingThisFrame = true;
          const rawDistance = normalizedPinchDistance(points);
          this.pinchBaselineDistance = Math.max(rawDistance, 0.001);
          this.smoothedPinchDistance = rawDistance;
          this.pinchStartZoom = clamp(viewerZoom, ZOOM_MIN, ZOOM_MAX);
          this.currentZoom = this.pinchStartZoom;
          this.lastSentZoom = this.currentZoom;
          this.lastZoomSendTime = now;
          this.lastTriggeredGesture = "PINCH ZOOM";
          this.setStatus(`Pinch zoom engaged · ${Math.round(this.currentZoom)}%`, callbacks);
        } else if (detectedGesture === "THUMBS UP") {
          this.lastTriggeredGesture = "THUMBS UP";
        } else if (detectedGesture !== this.lastTriggeredGesture) {
          this.emitGestureAction(detectedGesture, callbacks);
          this.lastTriggeredGesture = detectedGesture;
        }
      }
    }

    if (pinchTrackingThisFrame && this.pinchBaselineDistance !== null) {
      const rawDistance = normalizedPinchDistance(points);
      if (this.smoothedPinchDistance === null) {
        this.smoothedPinchDistance = rawDistance;
      } else {
        this.smoothedPinchDistance =
          DISTANCE_SMOOTHING * rawDistance +
          (1 - DISTANCE_SMOOTHING) * this.smoothedPinchDistance;
      }

      // Relative ratio preserves the current zoom at pinch entry while
      // allowing both directions: spread apart = in, closer = out.
      this.currentZoom = clamp(
        this.pinchStartZoom * (this.smoothedPinchDistance / this.pinchBaselineDistance),
        ZOOM_MIN,
        ZOOM_MAX,
      );

      if (
        Math.abs(this.currentZoom - this.lastSentZoom) >= ZOOM_SEND_THRESHOLD &&
        now - this.lastZoomSendTime >= ZOOM_SEND_INTERVAL_MS
      ) {
        this.lastSentZoom = this.currentZoom;
        this.lastZoomSendTime = now;
        callbacks.onAction("SET_ZOOM", "Thumb-index pinch", Math.round(this.currentZoom));
      }

      this.setStatus(`Pinch zoom · ${Math.round(this.currentZoom)}%`, callbacks);
    } else if (!suggestionPose && detectedGesture !== "NEUTRAL") {
      this.setStatus(`${detectedGesture} · stabilizing ${this.stableCount}/${STABLE_FRAMES}`, callbacks);
    } else if (detectedGesture === "NEUTRAL" && !this.pinchModeActive) {
      this.setStatus(this.getDebugStatus(states, points), callbacks);
    }
  }

  private emitGestureAction(
    gesture: GestureName,
    callbacks: GestureControllerCallbacks,
  ): void {
    const actionByGesture: Partial<Record<GestureName, LocalGestureAction>> = {
      "NEXT IMAGE": "NEXT_IMAGE",
      "PREVIOUS IMAGE": "PREVIOUS_IMAGE",
      RESET: "RESET",
    };
    const action = actionByGesture[gesture];
    if (!action) return;
    callbacks.onAction(action, gesture);
  }

  private getDebugStatus(states: FingerStates, points: Landmark[]): string {
    return `Hand detected · I:${states.indexAngle.toFixed(0)} M:${states.middleAngle.toFixed(0)} R:${states.ringAngle.toFixed(0)} P:${states.pinkyAngle.toFixed(0)} T:${states.thumbExtended ? "OUT" : "IN"} · pinch:${normalizedPinchDistance(points).toFixed(2)}`;
  }

  private handleLostHand(): void {
    this.candidateGesture = "NEUTRAL";
    this.stableCount = 0;
    this.lastTriggeredGesture = null;
    this.pinchModeActive = false;
    this.pinchReleaseCount = 0;
    this.pinchBaselineDistance = null;
    this.smoothedPinchDistance = null;
    this.suggestionStartedAt = null;
    this.suggestionFired = false;
    this.wristTiltDetector.reset();
  }

  private setStatus(status: string, callbacks: GestureControllerCallbacks): void {
    if (status === this.lastStatus) return;
    this.lastStatus = status;
    callbacks.onStatus?.(status);
  }
}
