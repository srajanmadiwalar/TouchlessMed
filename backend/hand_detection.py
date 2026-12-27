import cv2
import mediapipe as mp
import math
import time
import requests
from pathlib import Path
from queue import Queue, Empty, Full
from threading import Event, Thread

# CONFIGURATION
MODEL_PATH = Path(__file__).resolve().parent / "hand_landmarker.task"
API_URL = "http://127.0.0.1:8000/api/gesture"
STATUS_URL = "http://127.0.0.1:8000/api/status"
CAMERA_FRAME_URL = "http://127.0.0.1:8000/api/camera/frame"

# UI camera preview settings. Detection remains on the main thread; frame upload
# runs separately and keeps only the newest frame to avoid slowing recognition.
FRAME_SEND_INTERVAL = 1.0 / 15.0
JPEG_QUALITY = 75

CAMERA_INDEX = 0
STABLE_FRAMES = 5

ZOOM_MIN = 50.0
ZOOM_MAX = 200.0
ZOOM_SEND_INTERVAL = 0.08
ZOOM_SEND_THRESHOLD = 1.0
DISTANCE_SMOOTHING = 0.35

# Wrist-tilt rotation and held thumbs-up suggestion acceptance.
WRIST_TILT_THRESHOLD_DEG = 28.0
WRIST_TILT_REARM_DEG = 12.0
WRIST_CALIBRATION_FRAMES = 8
WRIST_ROTATION_COOLDOWN = 0.90
SUGGESTION_HOLD_SECONDS = 1.5
PINCH_START_DISTANCE = 0.55

# MEDIAPIPE SETUP
BaseOptions = mp.tasks.BaseOptions
VisionRunningMode = mp.tasks.vision.RunningMode
HandLandmarker = mp.tasks.vision.HandLandmarker
HandLandmarkerOptions = mp.tasks.vision.HandLandmarkerOptions
DrawingUtils = mp.tasks.vision.drawing_utils
HandConnections = mp.tasks.vision.HandLandmarksConnections


# HELPER FUNCTIONS
def distance(a, b):
    return math.hypot(a.x - b.x, a.y - b.y)


def normalized_pinch_distance(points):
    palm_size = max(distance(points[0], points[9]), 0.001)
    return distance(points[4], points[8]) / palm_size


def angle_at_joint(a, b, c):
    """Return the 3D angle ABC in degrees using MediaPipe landmarks."""
    ba = (a.x - b.x, a.y - b.y, a.z - b.z)
    bc = (c.x - b.x, c.y - b.y, c.z - b.z)

    ba_length = math.sqrt(sum(value * value for value in ba))
    bc_length = math.sqrt(sum(value * value for value in bc))

    if ba_length < 1e-8 or bc_length < 1e-8:
        return 0.0

    cosine = sum(x * y for x, y in zip(ba, bc)) / (ba_length * bc_length)
    cosine = max(-1.0, min(1.0, cosine))
    return math.degrees(math.acos(cosine))


def finger_extension_states(points):
    """Measure finger extension from joint angles, independent of hand direction.

    A nearly straight finger has an angle close to 180 degrees at its PIP joint.
    This is more tolerant of rotated hands than comparing every fingertip to
    the wrist in image space.
    """
    extension_threshold = 150.0

    index_angle = angle_at_joint(points[5], points[6], points[7])
    middle_angle = angle_at_joint(points[9], points[10], points[11])
    ring_angle = angle_at_joint(points[13], points[14], points[15])
    pinky_angle = angle_at_joint(points[17], points[18], points[19])

    # Keep the original thumb-extension calculation exactly as supplied.
    thumb_extended = (
        distance(points[4], points[5])
        > distance(points[3], points[5]) * 1.10
    )

    return {
        "index_up": index_angle >= extension_threshold,
        "middle_up": middle_angle >= extension_threshold,
        "ring_up": ring_angle >= extension_threshold,
        "pinky_up": pinky_angle >= extension_threshold,
        "thumb_extended": thumb_extended,
        "index_angle": index_angle,
        "middle_angle": middle_angle,
        "ring_angle": ring_angle,
        "pinky_angle": pinky_angle,
    }


def is_open_palm_for_rotation(states):
    """A full open palm is the neutral pose used for wrist-tilt rotation."""
    return all((
        states["index_up"],
        states["middle_up"],
        states["ring_up"],
        states["pinky_up"],
    ))


def palm_roll_angle(points):
    """Angle of the palm's MCP line (index MCP -> pinky MCP) in image space."""
    index_mcp = points[5]
    pinky_mcp = points[17]
    return math.atan2(
        pinky_mcp.y - index_mcp.y,
        pinky_mcp.x - index_mcp.x,
    )


def wrapped_angle_delta(angle, reference):
    """Smallest signed angle delta in degrees."""
    delta = math.degrees(angle - reference)
    return (delta + 180.0) % 360.0 - 180.0


class WristTiltDetector:
    """Calibrate a neutral open-palm angle, then detect one wrist tilt at a time.

    Positive image-space angle change is treated as clockwise/right rotation.
    The user returns the palm near its calibrated orientation to re-arm.
    """

    def __init__(self):
        self.reference_angle = None
        self.open_frames = 0
        self.armed = True
        self.last_rotation_time = 0.0
        self.last_delta = 0.0
        self.tilt_candidate = None
        self.tilt_frames = 0

    def update(self, points, states, now=None, enabled=True):
        if now is None:
            now = time.monotonic()
        if not enabled or not is_open_palm_for_rotation(states):
            self.open_frames = 0
            self.tilt_candidate = None
            self.tilt_frames = 0
            return None

        angle = palm_roll_angle(points)
        self.open_frames += 1

        if self.reference_angle is None:
            if self.open_frames >= WRIST_CALIBRATION_FRAMES:
                self.reference_angle = angle
            return None

        self.last_delta = wrapped_angle_delta(angle, self.reference_angle)

        if not self.armed:
            if abs(self.last_delta) <= WRIST_TILT_REARM_DEG:
                self.armed = True
                # Slowly adapt the baseline while the hand is back in neutral.
                self.reference_angle = angle
                self.tilt_candidate = None
                self.tilt_frames = 0
            return None

        direction = None
        if self.last_delta >= WRIST_TILT_THRESHOLD_DEG:
            direction = "ROTATE_RIGHT"
        elif self.last_delta <= -WRIST_TILT_THRESHOLD_DEG:
            direction = "ROTATE_LEFT"

        if direction is None:
            self.tilt_candidate = None
            self.tilt_frames = 0
            return None

        if direction == self.tilt_candidate:
            self.tilt_frames += 1
        else:
            self.tilt_candidate = direction
            self.tilt_frames = 1

        if (
            self.tilt_frames >= 3
            and now - self.last_rotation_time >= WRIST_ROTATION_COOLDOWN
        ):
            self.armed = False
            self.last_rotation_time = now
            self.tilt_candidate = None
            self.tilt_frames = 0
            return direction

        return None


class SuggestionHoldDetector:
    """Fire USE_SUGGESTION once after a stable thumbs-up is held."""

    def __init__(self):
        self.started_at = None
        self.fired = False

    def update(self, is_thumbs_up, now=None):
        if now is None:
            now = time.monotonic()
        if not is_thumbs_up:
            self.started_at = None
            self.fired = False
            return False, 0.0
        if self.started_at is None:
            self.started_at = now
        elapsed = max(0.0, now - self.started_at)
        progress = min(1.0, elapsed / SUGGESTION_HOLD_SECONDS)
        if progress >= 1.0 and not self.fired:
            self.fired = True
            return True, progress
        return False, progress


def is_thumbs_up(points, states):
    """Thumb-up pose: thumb extended upward, all four long fingers folded.

    A minimum thumb-index separation keeps an actual thumb/index pinch out of
    this branch. Thumb-down deliberately remains NEUTRAL (no zoom/reset action).
    """
    long_fingers_folded = not any((
        states["index_up"],
        states["middle_up"],
        states["ring_up"],
        states["pinky_up"],
    ))
    thumb_points_up = points[4].y < points[3].y - 0.035
    fingers_separated = normalized_pinch_distance(points) > PINCH_START_DISTANCE
    return (
        long_fingers_folded
        and states["thumb_extended"]
        and thumb_points_up
        and fingers_separated
    )

def classify_gesture(points, states=None):
    """Classify navigation, pinch, reset, and thumbs-up suggestion poses."""
    if states is None:
        states = finger_extension_states(points)

    index_up = states["index_up"]
    middle_up = states["middle_up"]
    ring_up = states["ring_up"]
    pinky_up = states["pinky_up"]
    thumb_extended = states["thumb_extended"]

    other_three_folded = not any((middle_up, ring_up, pinky_up))
    pinch_distance = normalized_pinch_distance(points)

    # Pinch entry requires the thumb and index tips to be physically close.
    # This prevents a vertically raised thumb from being mistaken for pinch.
    pinch_index_angle = states["index_angle"] >= 115.0
    if (
        thumb_extended
        and pinch_index_angle
        and other_three_folded
        and pinch_distance <= PINCH_START_DISTANCE
    ):
        return "PINCH ZOOM"

    if is_thumbs_up(points, states):
        return "THUMBS UP"

    long_fingers_folded = not any((index_up, middle_up, ring_up, pinky_up))
    if long_fingers_folded and not thumb_extended:
        return "RESET"

    # An extended thumb pointing down is intentionally ignored. It must never
    # be interpreted as zoom or reset.
    if long_fingers_folded and thumb_extended:
        return "NEUTRAL"

    if index_up and not middle_up and not ring_up and not pinky_up:
        return "NEXT IMAGE"

    if index_up and middle_up and not ring_up and not pinky_up:
        return "PREVIOUS IMAGE"

    return "NEUTRAL"

def finger_debug_text(states):
    """Compact on-frame diagnostics to show what the classifier sees."""
    return (
        f'I:{states["index_angle"]:.0f} '
        f'M:{states["middle_angle"]:.0f} '
        f'R:{states["ring_angle"]:.0f} '
        f'P:{states["pinky_angle"]:.0f} '
        f'T:{"OUT" if states["thumb_extended"] else "IN"}'
    )

# API CONNECTION
def post_event(payload):
    try:
        response = requests.post(
            API_URL,
            json=payload,
            timeout=1.0,
        )
        response.raise_for_status()

        result = response.json()

        if result.get("success"):
            return True

        print(f"API rejected event: {result}")
        return False

    except requests.RequestException as error:
        print(f"API connection error: {error}")
        return False


def send_action(gesture):
    action_map = {
        "NEXT IMAGE": "NEXT_IMAGE",
        "PREVIOUS IMAGE": "PREVIOUS_IMAGE",
        "ROTATE_LEFT": "ROTATE_LEFT",
        "ROTATE_RIGHT": "ROTATE_RIGHT",
        "USE SUGGESTION": "USE_SUGGESTION",
        "RESET": "RESET",
    }

    action = action_map.get(gesture)

    if action is None:
        return False

    sent = post_event({
        "gesture": gesture,
        "action": action,
    })

    if sent:
        print(f"API sent: {gesture} -> {action}")

    return sent


def send_zoom(zoom):
    zoom = round(
        max(ZOOM_MIN, min(ZOOM_MAX, float(zoom))),
        1,
    )

    return post_event({
        "gesture": "PINCH ZOOM",
        "action": "SET_ZOOM",
        "zoom": zoom,
    })


# CAMERA FRAME DELIVERY TO REACT UI
frame_queue = Queue(maxsize=1)
frame_sender_stop = Event()


def camera_frame_sender():
    """Upload annotated frames to FastAPI without blocking hand detection."""
    last_reported_error = None

    with requests.Session() as session:
        while not frame_sender_stop.is_set() or not frame_queue.empty():
            try:
                frame = frame_queue.get(timeout=0.2)
            except Empty:
                continue

            try:
                encoded_ok, encoded_frame = cv2.imencode(
                    ".jpg",
                    frame,
                    [int(cv2.IMWRITE_JPEG_QUALITY), JPEG_QUALITY],
                )

                if not encoded_ok:
                    continue

                response = session.post(
                    CAMERA_FRAME_URL,
                    data=encoded_frame.tobytes(),
                    headers={"Content-Type": "image/jpeg"},
                    timeout=(0.5, 1.0),
                )
                response.raise_for_status()
                last_reported_error = None

            except requests.RequestException as error:
                message = str(error)
                if message != last_reported_error:
                    print(f"Camera preview upload error: {error}")
                    last_reported_error = message
            finally:
                frame_queue.task_done()


def queue_camera_frame(frame):
    """Keep the newest annotated frame; discard an older queued frame."""
    copied_frame = frame.copy()

    try:
        frame_queue.put_nowait(copied_frame)
    except Full:
        try:
            frame_queue.get_nowait()
            frame_queue.task_done()
        except Empty:
            pass

        try:
            frame_queue.put_nowait(copied_frame)
        except Full:
            # The sender took too long; the next frame will be tried shortly.
            pass


# MAIN PROGRAM
def main():
    if not MODEL_PATH.exists():
        print(f"ERROR: Model file not found: {MODEL_PATH}")
        return

    camera = cv2.VideoCapture(CAMERA_INDEX)

    if not camera.isOpened():
        print("ERROR: Could not open webcam.")
        return

    options = HandLandmarkerOptions(
        base_options=BaseOptions(
            model_asset_path=str(MODEL_PATH)
        ),
        running_mode=VisionRunningMode.VIDEO,
        num_hands=1,
        min_hand_detection_confidence=0.6,
        min_hand_presence_confidence=0.6,
        min_tracking_confidence=0.6,
    )

    candidate_gesture = "NEUTRAL"
    stable_count = 0
    last_triggered_gesture = None

    # Once pinch zoom is confirmed, keep it latched. Temporary finger-angle
    # fluctuations must never become NEXT/PREVIOUS image commands mid-zoom.
    pinch_mode_active = False
    pinch_release_count = 0
    wrist_tilt_detector = WristTiltDetector()
    suggestion_hold_detector = SuggestionHoldDetector()
    suggestion_hold_progress = 0.0
    rotation_feedback = None

    start_time = time.monotonic()

    pinch_baseline_distance = None
    smoothed_pinch_distance = None

    last_sent_zoom = 100.0
    last_zoom_send_time = 0.0
    current_zoom = 100.0

    api_status = "API: checking..."
    last_camera_frame_sent = 0.0
    camera_sender_thread = Thread(
        target=camera_frame_sender,
        name="TouchlessMedCameraUploader",
        daemon=True,
    )
    camera_sender_thread.start()

    try:
        requests.get(
            STATUS_URL,
            timeout=2,
        ).raise_for_status()

        api_status = "API: CONNECTED"
        print("TouchlessMed backend connected.")

    except requests.RequestException:
        api_status = "API: OFFLINE"
        print("Backend unavailable. Start FastAPI first.")

    print("\nTouchlessMed gesture control started.")
    print("Index only: next image")
    print("Index + middle: previous image")
    print("Thumb + index pinch: continuous zoom")
    print("Open palm: hold still to calibrate wrist orientation")
    print("Tilt wrist clockwise: rotate right (90 degrees)")
    print("Tilt wrist counter-clockwise: rotate left (90 degrees)")
    print("Thumbs-up held for 1.5 seconds: use intent suggestion")
    print("Fist: reset image view")
    print("Show a neutral open hand for 5 stable frames to exit pinch mode.")
    print("Live camera preview is being sent to the React UI.")
    print("Press CTRL+C in this terminal to quit.\n")

    try:
        with HandLandmarker.create_from_options(options) as landmarker:
            while True:
                success, frame = camera.read()

                if not success:
                    print("Could not read webcam frame.")
                    break

                frame = cv2.flip(frame, 1)
                rgb_frame = cv2.cvtColor(
                    frame,
                    cv2.COLOR_BGR2RGB,
                )

                mp_image = mp.Image(
                    image_format=mp.ImageFormat.SRGB,
                    data=rgb_frame,
                )

                timestamp_ms = int(
                    (time.monotonic() - start_time) * 1000
                )

                result = landmarker.detect_for_video(
                    mp_image,
                    timestamp_ms,
                )

                detected_gesture = "NO HAND"
                debug_text = "Finger angles: --"
                display_color = (180, 180, 180)
                rotation_feedback = None
                suggestion_hold_progress = 0.0

                if result.hand_landmarks:
                    points = result.hand_landmarks[0]
                    finger_states = finger_extension_states(points)
                    detected_gesture = classify_gesture(points, finger_states)
                    debug_text = finger_debug_text(finger_states)

                    DrawingUtils.draw_landmarks(
                        frame,
                        points,
                        HandConnections.HAND_CONNECTIONS,
                    )

                    raw_detected_gesture = detected_gesture
                    pinch_tracking_this_frame = False

                    # Rotation uses palm roll (wrist tilt), not horizontal hand
                    # translation. Hold a neutral open palm briefly to calibrate.
                    rotation_action = wrist_tilt_detector.update(
                        points,
                        finger_states,
                        now=time.monotonic(),
                        enabled=not pinch_mode_active,
                    )
                    if rotation_action:
                        if send_action(rotation_action):
                            rotation_feedback = rotation_action

                    suggestion_triggered, suggestion_hold_progress = (
                        suggestion_hold_detector.update(
                            raw_detected_gesture == "THUMBS UP" and not pinch_mode_active,
                            now=time.monotonic(),
                        )
                    )
                    if suggestion_triggered:
                        send_action("USE SUGGESTION")

                    if pinch_mode_active:
                        # The only normal exit from pinch mode is a deliberate
                        # neutral/open-hand pose held for the full stability window.
                        # All transient NEXT/PREVIOUS/RESET classifications are
                        # ignored while the user is actively adjusting zoom.
                        if raw_detected_gesture == "NEUTRAL":
                            pinch_release_count += 1
                            candidate_gesture = "NEUTRAL"
                            stable_count = min(pinch_release_count, STABLE_FRAMES)

                            if pinch_release_count >= STABLE_FRAMES:
                                pinch_mode_active = False
                                pinch_release_count = 0
                                detected_gesture = "NEUTRAL"
                                stable_count = STABLE_FRAMES
                                pinch_baseline_distance = None
                                smoothed_pinch_distance = None
                                last_triggered_gesture = None
                                print(
                                    "Pinch zoom released. "
                                    "You can now use image navigation gestures."
                                )
                            else:
                                # Keep the overlay showing pinch during the
                                # release debounce; do not fire navigation.
                                detected_gesture = "PINCH ZOOM"
                        else:
                            pinch_release_count = 0
                            detected_gesture = "PINCH ZOOM"
                            candidate_gesture = "PINCH ZOOM"
                            stable_count = STABLE_FRAMES
                            pinch_tracking_this_frame = True

                    else:
                        # Normal gesture stability/debounce while not pinching.
                        if detected_gesture == candidate_gesture:
                            stable_count += 1
                        else:
                            candidate_gesture = detected_gesture
                            stable_count = 1

                        if stable_count >= STABLE_FRAMES:
                            if detected_gesture == "NEUTRAL":
                                last_triggered_gesture = None
                                pinch_baseline_distance = None
                                smoothed_pinch_distance = None

                            elif detected_gesture == "PINCH ZOOM":
                                # Enter the locked pinch state once. Navigation
                                # gestures cannot be emitted until neutral release.
                                pinch_mode_active = True
                                pinch_release_count = 0
                                pinch_tracking_this_frame = True

                                raw_distance = normalized_pinch_distance(points)
                                pinch_baseline_distance = max(raw_distance, 0.001)
                                smoothed_pinch_distance = raw_distance
                                current_zoom = 100.0
                                last_sent_zoom = 100.0
                                last_zoom_send_time = time.monotonic()
                                last_triggered_gesture = "PINCH ZOOM"
                                send_zoom(current_zoom)

                                print(
                                    "Pinch zoom engaged. "
                                    "Move thumb and index apart or closer. "
                                    "Show an open hand to release pinch mode."
                                )

                            elif detected_gesture == "THUMBS UP":
                                # Held thumbs-up is handled by SuggestionHoldDetector.
                                last_triggered_gesture = "THUMBS UP"

                            elif detected_gesture != last_triggered_gesture:
                                sent = send_action(detected_gesture)
                                if sent:
                                    last_triggered_gesture = detected_gesture

                            if detected_gesture not in ("PINCH ZOOM", "NEUTRAL"):
                                pinch_baseline_distance = None
                                smoothed_pinch_distance = None

                    # Update zoom continuously while pinch mode is active. A
                    # transient raw classifier change cannot become navigation.
                    if pinch_tracking_this_frame and pinch_baseline_distance is not None:
                        raw_distance = normalized_pinch_distance(points)

                        if smoothed_pinch_distance is None:
                            smoothed_pinch_distance = raw_distance
                        else:
                            smoothed_pinch_distance = (
                                DISTANCE_SMOOTHING * raw_distance
                                + (1.0 - DISTANCE_SMOOTHING)
                                * smoothed_pinch_distance
                            )

                        current_zoom = max(
                            ZOOM_MIN,
                            min(
                                ZOOM_MAX,
                                100.0
                                * smoothed_pinch_distance
                                / pinch_baseline_distance,
                            ),
                        )

                        now = time.monotonic()
                        should_send = (
                            abs(current_zoom - last_sent_zoom) >= ZOOM_SEND_THRESHOLD
                            and now - last_zoom_send_time >= ZOOM_SEND_INTERVAL
                        )

                        if should_send and send_zoom(current_zoom):
                            last_sent_zoom = current_zoom
                            last_zoom_send_time = now

                    if detected_gesture in (
                        "PINCH ZOOM",
                        "NEXT IMAGE",
                    ):
                        display_color = (60, 220, 60)

                    elif detected_gesture == "PREVIOUS IMAGE":
                        display_color = (60, 180, 255)

                    elif detected_gesture == "RESET":
                        display_color = (255, 200, 60)

                    elif rotation_feedback in ("ROTATE_LEFT", "ROTATE_RIGHT"):
                        display_color = (220, 140, 255)
                    elif detected_gesture == "THUMBS UP":
                        display_color = (60, 220, 220)

                else:
                    candidate_gesture = "NEUTRAL"
                    stable_count = 0
                    last_triggered_gesture = None
                    pinch_mode_active = False
                    pinch_release_count = 0
                    pinch_baseline_distance = None
                    smoothed_pinch_distance = None
                    suggestion_hold_detector.update(False)
                    suggestion_hold_progress = 0.0

                cv2.rectangle(
                    frame,
                    (10, 10),
                    (frame.shape[1] - 10, 250),
                    (25, 30, 40),
                    -1,
                )

                cv2.putText(
                    frame,
                    f"Gesture: {rotation_feedback or detected_gesture}",
                    (25, 40),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.65,
                    display_color,
                    2,
                )

                cv2.putText(
                    frame,
                    f"Stable: {min(stable_count, STABLE_FRAMES)}/{STABLE_FRAMES}",
                    (25, 68),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.52,
                    (220, 220, 220),
                    1,
                )

                cv2.putText(
                    frame,
                    f"Pinch zoom: {current_zoom:.0f}%",
                    (25, 96),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.52,
                    (220, 220, 220),
                    1,
                )

                cv2.putText(
                    frame,
                    api_status,
                    (25, 124),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.52,
                    (60, 220, 60)
                    if "CONNECTED" in api_status
                    else (60, 60, 255),
                    1,
                )

                cv2.putText(
                    frame,
                    debug_text,
                    (25, 153),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.46,
                    (220, 220, 220),
                    1,
                )

                cv2.putText(
                    frame,
                    "PINCH LOCK: ACTIVE - OPEN HAND TO RELEASE"
                    if pinch_mode_active
                    else "PINCH LOCK: OFF",
                    (25, 178),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.42,
                    (60, 220, 60) if pinch_mode_active else (180, 180, 180),
                    1,
                )

                wrist_instruction = (
                    f"WRIST TILT DELTA: {wrist_tilt_detector.last_delta:+.0f} DEG"
                    if wrist_tilt_detector.reference_angle is not None
                    else "HOLD OPEN PALM TO CALIBRATE ROTATION"
                )
                cv2.putText(
                    frame,
                    wrist_instruction,
                    (25, 204),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.40,
                    (220, 190, 255),
                    1,
                )
                if detected_gesture == "THUMBS UP":
                    cv2.putText(
                        frame,
                        f"HOLD TO USE SUGGESTION: {suggestion_hold_progress * 100:.0f}%",
                        (25, 232),
                        cv2.FONT_HERSHEY_SIMPLEX,
                        0.48,
                        (60, 220, 220),
                        1,
                    )

                cv2.putText(
                    frame,
                    "LIVE UI FEED | Ctrl+C to stop",
                    (frame.shape[1] - 280, frame.shape[0] - 20),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.48,
                    (230, 230, 230),
                    1,
                )

                # Send the same annotated frame to the React camera panel.
                # Gesture recognition and pinch-zoom calculations above are
                # unchanged; network upload happens on a separate thread.
                now = time.monotonic()
                if now - last_camera_frame_sent >= FRAME_SEND_INTERVAL:
                    queue_camera_frame(frame)
                    last_camera_frame_sent = now

    except Exception as error:
        print(f"ERROR: {error}")

    finally:
        frame_sender_stop.set()
        camera_sender_thread.join(timeout=1.5)
        camera.release()
        cv2.destroyAllWindows()
        print("TouchlessMed gesture control stopped.")


if __name__ == "__main__":
    main()