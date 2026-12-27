/**
 * TouchlessMed local gesture controller.
 *
 * All measurements use normalized MediaPipe image landmarks. The optional
 * aspectRatio argument converts normalized image coordinates to a consistent
 * geometric space before calculating angles and distances.
 *
 * Pinch zoom is a movement controller: each deliberate change in thumb-index
 * gap produces a small bounded zoom step, then re-anchors. A steady hand stops
 * changing zoom; moving apart zooms in and moving closer zooms out, regardless
 * of the gap at which the pinch began.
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

type Landmark = { x: number; y: number; z?: number };
type GestureName =
  | "NEUTRAL"
  | "NEXT IMAGE"
  | "PREVIOUS IMAGE"
  | "PINCH ZOOM"
  | "RESET"
  | "THUMBS UP"
  | "THUMBS DOWN";
type RotationAction = "ROTATE_LEFT" | "ROTATE_RIGHT";

type FingerStates = {
  indexUp: boolean;
  middleUp: boolean;
  ringUp: boolean;
  pinkyUp: boolean;
  indexAngle: number;
  middleAngle: number;
  ringAngle: number;
  pinkyAngle: number;
  thumbExtended: boolean;
  thumbUp: boolean;
  thumbDown: boolean;
};

export type GestureControllerCallbacks = {
  onAction: (action: LocalGestureAction, gesture: string, zoom?: number) => void;
  onStatus?: (status: string) => void;
};

const ZOOM_MIN = 50;
const ZOOM_MAX = 200;
const ZOOM_GAIN = 240;
const ZOOM_DEADBAND = 0.02;
const ZOOM_MAX_STEP = 4;
const ZOOM_CHANGE_THRESHOLD = 0.8;
const PINCH_START_DISTANCE = 0.58;
const PINCH_RELEASE_FRAMES = 5;
const PINCH_START_FRAMES = 3;
const STABLE_FRAMES = 5;
const FULLSCREEN_ENTER_HOLD_MS = 1800;
const FULLSCREEN_EXIT_HOLD_MS = 1200;
const HOLD_GRACE_MS = 180;
const WRIST_TILT_THRESHOLD_DEG = 28;
const WRIST_TILT_REARM_DEG = 12;
const WRIST_CALIBRATION_FRAMES = 8;
const WRIST_ROTATION_COOLDOWN_MS = 900;
const SUGGESTION_HOLD_MS = 1500;

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

function distance2D(a: Landmark, b: Landmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function normalizedPinchDistance(points: Landmark[]): number {
  const palmLength = Math.max(distance2D(points[0], points[9]), 0.001);
  return distance2D(points[4], points[8]) / palmLength;
}

function angleAtJoint(a: Landmark, b: Landmark, c: Landmark): number {
  const ax = a.x - b.x;
  const ay = a.y - b.y;
  const cx = c.x - b.x;
  const cy = c.y - b.y;
  const aLength = Math.hypot(ax, ay);
  const cLength = Math.hypot(cx, cy);
  if (aLength < 1e-8 || cLength < 1e-8) return 0;
  const cosine = clamp((ax * cx + ay * cy) / (aLength * cLength), -1, 1);
  return Math.acos(cosine) * (180 / Math.PI);
}

function toAspectCorrectedPoints(points: Landmark[], aspectRatio: number): Landmark[] {
  const safeAspect = Number.isFinite(aspectRatio) && aspectRatio > 0.2
    ? aspectRatio
    : 1;
  // MediaPipe image x/y are each normalized by different dimensions. Divide y
  // by the video aspect ratio so a pixel has the same scale in both axes.
  return points.map((point) => ({
    x: point.x,
    y: point.y / safeAspect,
    z: point.z ?? 0,
  }));
}

function getFingerStates(points: Landmark[]): FingerStates {
  const wrist = points[0];
  const fingerDefinitions = [
    { mcp: 5, pip: 6, dip: 7, tip: 8 },
    { mcp: 9, pip: 10, dip: 11, tip: 12 },
    { mcp: 13, pip: 14, dip: 15, tip: 16 },
    { mcp: 17, pip: 18, dip: 19, tip: 20 },
  ] as const;

  const angles = fingerDefinitions.map(({ mcp, pip, dip }) =>
    angleAtJoint(points[mcp], points[pip], points[dip]),
  );

  const extensions = fingerDefinitions.map(({ pip, tip }) =>
    angles[fingerDefinitions.findIndex((finger) => finger.pip === pip)] >= 143 &&
    distance2D(wrist, points[tip]) > distance2D(wrist, points[pip]) * 1.035,
  );

  const thumbBaseLength = distance2D(points[2], points[3]);
  const thumbFullLength = distance2D(points[2], points[4]);
  const thumbExtended = thumbFullLength > Math.max(thumbBaseLength * 1.18, 0.025);
  const thumbUp = thumbExtended &&
    points[4].y < points[3].y - 0.025 &&
    points[4].y < points[2].y - 0.045;
  const thumbDown = thumbExtended &&
    points[4].y > points[3].y + 0.025 &&
    points[4].y > points[2].y + 0.045;

  return {
    indexUp: extensions[0],
    middleUp: extensions[1],
    ringUp: extensions[2],
    pinkyUp: extensions[3],
    indexAngle: angles[0],
    middleAngle: angles[1],
    ringAngle: angles[2],
    pinkyAngle: angles[3],
    thumbExtended,
    thumbUp,
    thumbDown,
  };
}

function isOpenPalm(states: FingerStates): boolean {
  return states.indexUp && states.middleUp && states.ringUp && states.pinkyUp;
}

function classifyGesture(points: Landmark[], states: FingerStates): GestureName {
  const pinchDistance = normalizedPinchDistance(points);
  const longFingersFolded = !(
    states.indexUp || states.middleUp || states.ringUp || states.pinkyUp
  );
  // Pinch only excludes the middle finger because an extended middle finger
  // is the Previous gesture. Ring/pinky may be relaxed or extended naturally.
  // Do not require a fully extended thumb: that rejects real thumb-index pinches.
  if (
    !states.middleUp &&
    states.indexAngle >= 96 &&
    pinchDistance <= PINCH_START_DISTANCE
  ) {
    return "PINCH ZOOM";
  }

  if (longFingersFolded && states.thumbUp) return "THUMBS UP";
  if (longFingersFolded && states.thumbDown) return "THUMBS DOWN";

  // A fist is based on the four long fingers being curled. The thumb may rest
  // across the fingers or alongside the index finger; it is not used as the
  // sole reset criterion.
  if (longFingersFolded && !states.thumbUp && !states.thumbDown) {
    return "RESET";
  }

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

  update(points: Landmark[], states: FingerStates, now: number): RotationAction | null {
    if (!isOpenPalm(states)) {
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

  // Pinch session: one stable start point and one stable zoom level.
  private pinchModeActive = false;
  private pinchReleaseCount = 0;
  private pinchAnchorDistance: number | null = null;
  private pinchAnchorZoom = 100;
  private lastSentZoom = 100;
  private lastRawPinchDistance: number | null = null;
  private lastPinchMovementTime = 0;

  // Timed gestures use a small release grace period to avoid resetting their
  // hold timer because of one noisy camera frame.
  private suggestionStartedAt: number | null = null;
  private suggestionLostAt: number | null = null;
  private suggestionFired = false;
  private thumbsDownStartedAt: number | null = null;
  private thumbsDownLostAt: number | null = null;
  private thumbsDownFired = false;
  private openPalmStartedAt: number | null = null;
  private openPalmLostAt: number | null = null;
  private openPalmClosedSince: number | null = null;
  private openPalmFullscreenFired = false;
  private suppressOpenPalmFullscreenUntilClosed = false;

  private wristTiltDetector = new WristTiltDetector();
  private lastStatus = "";

  reset(): void {
    this.candidateGesture = "NEUTRAL";
    this.stableCount = 0;
    this.lastTriggeredGesture = null;
    this.resetPinch();

    this.suggestionStartedAt = null;
    this.suggestionLostAt = null;
    this.suggestionFired = false;
    this.thumbsDownStartedAt = null;
    this.thumbsDownLostAt = null;
    this.thumbsDownFired = false;
    this.openPalmStartedAt = null;
    this.openPalmLostAt = null;
    this.openPalmClosedSince = null;
    this.openPalmFullscreenFired = false;
    this.suppressOpenPalmFullscreenUntilClosed = false;

    this.wristTiltDetector.reset();
    this.lastStatus = "";
  }

  process(
    landmarks: Landmark[] | null,
    viewerZoom: number,
    callbacks: GestureControllerCallbacks,
    aspectRatio = 1,
  ): void {
    const now = performance.now();

    if (!landmarks || landmarks.length < 21) {
      this.handleLostHand();
      this.setStatus("No hand detected · show one hand", callbacks);
      return;
    }

    const points = toAspectCorrectedPoints(landmarks, aspectRatio);
    const states = getFingerStates(points);
    const rawGesture = classifyGesture(points, states);
    const openPalm = isOpenPalm(states);

    // Open-palm fullscreen entry is a long hold. Brief open palms remain the
    // neutral/re-arm pose. Grace timing tolerates occasional landmark flicker.
    if (openPalm) {
      this.openPalmLostAt = null;
      this.openPalmClosedSince = null;
      if (!this.pinchModeActive && !this.suppressOpenPalmFullscreenUntilClosed) {
        if (this.openPalmStartedAt === null) this.openPalmStartedAt = now;
        const progress = Math.min(1, (now - this.openPalmStartedAt) / FULLSCREEN_ENTER_HOLD_MS);
        if (progress >= 1 && !this.openPalmFullscreenFired) {
          this.openPalmFullscreenFired = true;
          this.suppressOpenPalmFullscreenUntilClosed = true;
          callbacks.onAction("ENTER_FULLSCREEN", "Open palm held · enter full screen");
          this.setStatus("Full screen entered · close hand to re-arm", callbacks);
        } else if (progress > 0.12 && !this.openPalmFullscreenFired) {
          this.setStatus(`Open palm · hold ${Math.round(progress * 100)}% to enter full screen`, callbacks);
        }
      }
    } else {
      if (this.suppressOpenPalmFullscreenUntilClosed) {
        if (this.openPalmClosedSince === null) this.openPalmClosedSince = now;
        if (now - this.openPalmClosedSince > HOLD_GRACE_MS) {
          this.suppressOpenPalmFullscreenUntilClosed = false;
          this.openPalmFullscreenFired = false;
          this.openPalmStartedAt = null;
          this.openPalmLostAt = null;
          this.openPalmClosedSince = null;
        }
      } else if (this.openPalmStartedAt !== null && !this.pinchModeActive) {
        if (this.openPalmLostAt === null) this.openPalmLostAt = now;
        if (now - this.openPalmLostAt > HOLD_GRACE_MS) {
          this.openPalmStartedAt = null;
          this.openPalmLostAt = null;
          this.openPalmFullscreenFired = false;
        }
      }
    }

    // A genuine wrist-tilt event suppresses fullscreen entry for that same
    // uninterrupted open-palm pose, so rotation cannot also enter fullscreen.
    const rotationAction = this.wristTiltDetector.update(points, states, now);
    if (rotationAction) {
      this.suppressOpenPalmFullscreenUntilClosed = true;
      this.openPalmStartedAt = null;
      this.openPalmLostAt = null;
      callbacks.onAction(
        rotationAction,
        rotationAction === "ROTATE_RIGHT" ? "Wrist tilt clockwise" : "Wrist tilt counter-clockwise",
      );
      this.setStatus(
        rotationAction === "ROTATE_RIGHT" ? "Rotated right · return wrist to neutral" : "Rotated left · return wrist to neutral",
        callbacks,
      );
      return;
    }

    // Thumbs-down exits fullscreen. This is deliberately separate from the
    // fist/reset pose and is held long enough to avoid accidental activation.
    if (rawGesture === "THUMBS DOWN" && !this.pinchModeActive) {
      this.thumbsDownLostAt = null;
      if (this.thumbsDownStartedAt === null) this.thumbsDownStartedAt = now;
      const progress = Math.min(1, (now - this.thumbsDownStartedAt) / FULLSCREEN_EXIT_HOLD_MS);
      this.setStatus(`Thumbs down · hold ${Math.round(progress * 100)}% to exit full screen`, callbacks);
      if (progress >= 1 && !this.thumbsDownFired) {
        this.thumbsDownFired = true;
        this.suppressOpenPalmFullscreenUntilClosed = true;
        callbacks.onAction("EXIT_FULLSCREEN", "Thumbs down held · exit full screen");
        this.setStatus("Full screen exit requested", callbacks);
      }
      return;
    } else if (this.thumbsDownStartedAt !== null) {
      if (this.thumbsDownLostAt === null) this.thumbsDownLostAt = now;
      if (now - this.thumbsDownLostAt > HOLD_GRACE_MS) {
        this.thumbsDownStartedAt = null;
        this.thumbsDownLostAt = null;
        this.thumbsDownFired = false;
      }
    }

    // Thumbs-up applies the current intent suggestion once per hold.
    if (rawGesture === "THUMBS UP" && !this.pinchModeActive) {
      this.suggestionLostAt = null;
      if (this.suggestionStartedAt === null) this.suggestionStartedAt = now;
      const progress = Math.min(1, (now - this.suggestionStartedAt) / SUGGESTION_HOLD_MS);
      this.setStatus(`Thumbs up · hold ${Math.round(progress * 100)}% to use suggestion`, callbacks);
      if (progress >= 1 && !this.suggestionFired) {
        this.suggestionFired = true;
        this.suppressOpenPalmFullscreenUntilClosed = true;
        callbacks.onAction("USE_SUGGESTION", "Thumbs up · suggestion approval");
      }
      return;
    } else if (this.suggestionStartedAt !== null) {
      if (this.suggestionLostAt === null) this.suggestionLostAt = now;
      if (now - this.suggestionLostAt > HOLD_GRACE_MS) {
        this.suggestionStartedAt = null;
        this.suggestionLostAt = null;
        this.suggestionFired = false;
      }
    }

    // An open palm is the only pinch-release pose. Navigation, reset, rotation,
    // and suggestion actions are blocked until pinch has been released.
    if (this.pinchModeActive) {
      if (openPalm) {
        this.pinchReleaseCount += 1;
        if (this.pinchReleaseCount >= PINCH_RELEASE_FRAMES) {
          this.resetPinch();
          this.lastTriggeredGesture = null;
          this.candidateGesture = "NEUTRAL";
          this.stableCount = 0;
          this.suppressOpenPalmFullscreenUntilClosed = true;
          this.openPalmStartedAt = null;
          this.setStatus("Pinch released · close hand, then re-open to re-arm", callbacks);
        } else {
          this.setStatus(`Releasing pinch · ${this.pinchReleaseCount}/${PINCH_RELEASE_FRAMES}`, callbacks);
        }
        return;
      }

      this.pinchReleaseCount = 0;
      this.updatePinchZoom(points, now, callbacks);
      return;
    }

    // Pinch entry gets first classification priority, before index navigation.
    if (rawGesture === "PINCH ZOOM") {
      if (this.candidateGesture === "PINCH ZOOM") this.stableCount += 1;
      else {
        this.candidateGesture = "PINCH ZOOM";
        this.stableCount = 1;
      }

      this.setStatus(`Pinch detected · stabilizing ${this.stableCount}/${PINCH_START_FRAMES}`, callbacks);
      if (this.stableCount >= PINCH_START_FRAMES) {
        const gap = normalizedPinchDistance(points);
        this.pinchModeActive = true;
        this.pinchReleaseCount = 0;
        this.pinchAnchorDistance = gap;
        this.pinchAnchorZoom = clamp(viewerZoom, ZOOM_MIN, ZOOM_MAX);
        this.lastRawPinchDistance = gap;
        this.lastSentZoom = this.pinchAnchorZoom;
        this.lastPinchMovementTime = now;
        this.lastTriggeredGesture = "PINCH ZOOM";
        this.candidateGesture = "PINCH ZOOM";
        this.stableCount = PINCH_START_FRAMES;
        this.setStatus(`Pinch active · ${Math.round(this.pinchAnchorZoom)}% · spread to zoom in, close to zoom out`, callbacks);
      }
      return;
    }

    // Frame stability for one-shot discrete gestures.
    if (rawGesture === this.candidateGesture) this.stableCount += 1;
    else {
      this.candidateGesture = rawGesture;
      this.stableCount = 1;
    }

    if (rawGesture === "NEUTRAL") {
      if (this.stableCount >= STABLE_FRAMES) {
        this.lastTriggeredGesture = null;
        this.suppressOpenPalmFullscreenUntilClosed = false;
      }
      this.setStatus(this.getDebugStatus(states, points), callbacks);
      return;
    }

    if (this.stableCount < STABLE_FRAMES || rawGesture === this.lastTriggeredGesture) {
      this.setStatus(`${rawGesture} · stabilizing ${this.stableCount}/${STABLE_FRAMES}`, callbacks);
      return;
    }

    this.lastTriggeredGesture = rawGesture;
    this.emitGestureAction(rawGesture, callbacks);
  }

  private updatePinchZoom(
    points: Landmark[],
    now: number,
    callbacks: GestureControllerCallbacks,
  ): void {
    if (this.pinchAnchorDistance === null) return;

    const rawGap = normalizedPinchDistance(points);
    if (this.lastRawPinchDistance === null || Math.abs(rawGap - this.lastRawPinchDistance) >= 0.0025) {
      this.lastPinchMovementTime = now;
    }
    this.lastRawPinchDistance = rawGap;

    // Movement is measured from the last accepted position. It must cross the
    // deadband before a bounded zoom step is emitted. We immediately re-anchor
    // to the current measured gap after that step: stationary fingers cannot
    // keep generating zoom updates, and reversing direction works at both limits.
    const movement = rawGap - this.pinchAnchorDistance;
    if (Math.abs(movement) >= ZOOM_DEADBAND) {
      const requestedStep = clamp(
        movement * ZOOM_GAIN,
        -ZOOM_MAX_STEP,
        ZOOM_MAX_STEP,
      );
      const nextZoom = Math.round(clamp(
        this.pinchAnchorZoom + requestedStep,
        ZOOM_MIN,
        ZOOM_MAX,
      ));

      this.pinchAnchorDistance = rawGap;
      this.pinchAnchorZoom = nextZoom;

      if (Math.abs(nextZoom - this.lastSentZoom) >= ZOOM_CHANGE_THRESHOLD) {
        this.lastSentZoom = nextZoom;
        callbacks.onAction("SET_ZOOM", "Thumb-index pinch", nextZoom);
      }
      this.lastPinchMovementTime = now;
    }

    const paused = now - this.lastPinchMovementTime >= 380;
    this.setStatus(
      paused
        ? `Pinch paused · ${Math.round(this.lastSentZoom)}% · move fingers to adjust`
        : `Pinch zoom · ${Math.round(this.lastSentZoom)}%`,
      callbacks,
    );
  }

  private emitGestureAction(gesture: GestureName, callbacks: GestureControllerCallbacks): void {
    const actionByGesture: Partial<Record<GestureName, LocalGestureAction>> = {
      "NEXT IMAGE": "NEXT_IMAGE",
      "PREVIOUS IMAGE": "PREVIOUS_IMAGE",
      RESET: "RESET",
    };
    const action = actionByGesture[gesture];
    if (!action) return;
    callbacks.onAction(action, gesture);
    this.setStatus(`${gesture} · action sent`, callbacks);
  }

  private getDebugStatus(states: FingerStates, points: Landmark[]): string {
    return `Hand ready · I:${states.indexUp ? "UP" : "DOWN"} M:${states.middleUp ? "UP" : "DOWN"} R:${states.ringUp ? "UP" : "DOWN"} P:${states.pinkyUp ? "UP" : "DOWN"} · pinch:${normalizedPinchDistance(points).toFixed(2)}`;
  }

  private resetPinch(): void {
    this.pinchModeActive = false;
    this.pinchReleaseCount = 0;
    this.pinchAnchorDistance = null;
    this.pinchAnchorZoom = 100;
    this.lastSentZoom = 100;
    this.lastRawPinchDistance = null;
    this.lastPinchMovementTime = 0;
  }

  private handleLostHand(): void {
    this.candidateGesture = "NEUTRAL";
    this.stableCount = 0;
    this.lastTriggeredGesture = null;
    this.resetPinch();
    this.suggestionStartedAt = null;
    this.suggestionLostAt = null;
    this.suggestionFired = false;
    this.thumbsDownStartedAt = null;
    this.thumbsDownLostAt = null;
    this.thumbsDownFired = false;
    this.openPalmStartedAt = null;
    this.openPalmLostAt = null;
    this.openPalmClosedSince = null;
    this.openPalmFullscreenFired = false;
    this.suppressOpenPalmFullscreenUntilClosed = false;
    this.wristTiltDetector.reset();
  }

  private setStatus(status: string, callbacks: GestureControllerCallbacks): void {
    if (status === this.lastStatus) return;
    this.lastStatus = status;
    callbacks.onStatus?.(status);
  }
}
