"""TouchlessMed FastAPI backend.

This is a local development prototype. It receives MediaPipe gesture events,
voice commands recognized by the browser, and annotated camera frames. It also
keeps a privacy-minimal interaction history (action codes only) to suggest the
next likely action. Predictions are suggestions and are never auto-executed.
"""
from __future__ import annotations

import asyncio
import json
import re
import time
from collections import Counter, deque
from datetime import datetime, timezone
from pathlib import Path
from threading import Lock
from typing import Literal, Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

APP_VERSION = "0.6.0"
CAMERA_FRAME_TIMEOUT_SECONDS = 3.0
MAX_FRAME_BYTES = 5 * 1024 * 1024
HISTORY_LIMIT = 1000
HISTORY_PATH = Path(__file__).resolve().parent / "interaction_history.json"

app = FastAPI(
    title="TouchlessMed API",
    description="Multimodal touchless interaction API for a medical-image viewer",
    version=APP_VERSION,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost",
        "https://localhost",
        "capacitor://localhost",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

state_lock = Lock()
latest_action = {
    "gesture": "NONE",
    "action": None,
    "zoom": 100.0,
    "timestamp": None,
    "event_id": 0,
    "source": "system",
}

latest_frame: Optional[bytes] = None
latest_frame_id = 0
latest_frame_received_at = 0.0

ALLOWED_ACTIONS = {
    "ZOOM_IN",
    "ZOOM_OUT",
    "SET_ZOOM",
    "NEXT_IMAGE",
    "PREVIOUS_IMAGE",
    "RESET",
    "ROTATE_LEFT",
    "ROTATE_RIGHT",
    "RESET_ROTATION",
    "ENTER_FULLSCREEN",
    "EXIT_FULLSCREEN",
    "OPEN_VIEWER",
    "OPEN_DASHBOARD",
}

ACTION_LABELS = {
    "ZOOM_IN": "Zoom in",
    "ZOOM_OUT": "Zoom out",
    "SET_ZOOM": "Pinch zoom",
    "NEXT_IMAGE": "Next image",
    "PREVIOUS_IMAGE": "Previous image",
    "RESET": "Reset image view",
    "ROTATE_LEFT": "Rotate left",
    "ROTATE_RIGHT": "Rotate right",
    "RESET_ROTATION": "Reset rotation",
    "ENTER_FULLSCREEN": "Enter full screen",
    "EXIT_FULLSCREEN": "Exit full screen",
    "OPEN_VIEWER": "Open medical viewer",
    "OPEN_DASHBOARD": "Open dashboard",
}

# This sequence stores action codes only. No transcript, audio, image, or patient
# information is written to disk.
def _load_interaction_history() -> deque[str]:
    try:
        raw = json.loads(HISTORY_PATH.read_text(encoding="utf-8"))
        actions = raw.get("actions", []) if isinstance(raw, dict) else []
        valid = [item for item in actions if isinstance(item, str) and item in ALLOWED_ACTIONS]
        return deque(valid[-HISTORY_LIMIT:], maxlen=HISTORY_LIMIT)
    except (OSError, json.JSONDecodeError, TypeError):
        return deque(maxlen=HISTORY_LIMIT)


interaction_history = _load_interaction_history()


def _save_interaction_history() -> None:
    """Persist only action labels, using an atomic replace."""
    try:
        temporary = HISTORY_PATH.with_suffix(".tmp")
        temporary.write_text(
            json.dumps({"actions": list(interaction_history)}, indent=2),
            encoding="utf-8",
        )
        temporary.replace(HISTORY_PATH)
    except OSError as error:
        # Persistence failure must not interrupt real-time interaction.
        print(f"Intent history could not be saved: {error}")


def _record_interaction(action: str) -> None:
    # SET_ZOOM arrives continuously during a pinch; excluding it prevents a
    # flood of nearly identical events from dominating intent prediction.
    if action == "SET_ZOOM":
        return
    with state_lock:
        interaction_history.append(action)
        _save_interaction_history()


def _predict_next_action() -> dict:
    """Predict the next action from historical transitions after the last action.

    A prediction is surfaced only after at least two observed transitions and
    a 55% majority. It remains advisory and requires an explicit user click.
    """
    with state_lock:
        actions = list(interaction_history)

    if len(actions) < 3:
        return {
            "status": "learning",
            "action": None,
            "action_label": None,
            "confidence": 0.0,
            "support": 0,
            "observations": 0,
            "based_on": actions[-1] if actions else None,
            "message": "Learning interaction patterns. Use the viewer and voice or gesture controls to build a history.",
        }

    previous_action = actions[-1]
    following_actions = [
        actions[index + 1]
        for index in range(len(actions) - 1)
        if actions[index] == previous_action
    ]

    if not following_actions:
        return {
            "status": "learning",
            "action": None,
            "action_label": None,
            "confidence": 0.0,
            "support": 0,
            "observations": 0,
            "based_on": previous_action,
            "message": f"Collecting examples of what usually follows {ACTION_LABELS.get(previous_action, previous_action)}.",
        }

    counts = Counter(following_actions)
    predicted_action, support = counts.most_common(1)[0]
    observations = len(following_actions)
    confidence = support / observations

    if observations < 2 or support < 2 or confidence < 0.55:
        return {
            "status": "learning",
            "action": None,
            "action_label": None,
            "confidence": round(confidence, 3),
            "support": support,
            "observations": observations,
            "based_on": previous_action,
            "message": "Not enough repeated patterns yet. The system will keep learning from your interactions.",
        }

    return {
        "status": "ready",
        "action": predicted_action,
        "action_label": ACTION_LABELS.get(predicted_action, predicted_action),
        "confidence": round(confidence, 3),
        "support": support,
        "observations": observations,
        "based_on": previous_action,
        "message": "Suggested from repeated interaction patterns. Review before applying.",
    }


def _publish_action(
    action: str,
    *,
    source: str,
    gesture: Optional[str] = None,
    zoom: Optional[float] = None,
    zoom_delta: Optional[float] = None,
) -> dict:
    if action not in ALLOWED_ACTIONS:
        raise HTTPException(status_code=400, detail=f"Unsupported action: {action}")
    if action == "SET_ZOOM" and zoom is None:
        raise HTTPException(status_code=422, detail="SET_ZOOM requires a zoom value")

    with state_lock:
        latest_action["gesture"] = gesture or ACTION_LABELS.get(action, action)
        latest_action["action"] = action
        latest_action["source"] = source

        if action == "SET_ZOOM":
            latest_action["zoom"] = float(max(50.0, min(200.0, zoom or 100.0)))
        elif action == "ZOOM_IN":
            # Voice can specify an exact amount, e.g. "zoom in 35 percent".
            # Keep the existing default for commands without a number.
            step = 20.0 if zoom_delta is None else float(zoom_delta)
            latest_action["zoom"] = min(200.0, latest_action["zoom"] + step)
        elif action == "ZOOM_OUT":
            # Voice can specify an exact amount, e.g. "zoom out 40 percent".
            # Keep the existing default for commands without a number.
            step = 10.0 if zoom_delta is None else float(zoom_delta)
            latest_action["zoom"] = max(50.0, latest_action["zoom"] - step)
        elif action == "RESET":
            latest_action["zoom"] = 100.0

        latest_action["timestamp"] = datetime.now(timezone.utc).isoformat()
        latest_action["event_id"] += 1
        event_copy = dict(latest_action)

    _record_interaction(action)
    return event_copy


def _normalize_transcript(transcript: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\s]", " ", transcript.lower())).strip()


def _parse_number_words(tokens: list[str]) -> Optional[int]:
    """Parse a leading English number such as twenty, forty five or one hundred."""
    small_numbers = {
        "zero": 0, "one": 1, "two": 2, "three": 3, "four": 4,
        "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9,
        "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13,
        "fourteen": 14, "fifteen": 15, "sixteen": 16,
        "seventeen": 17, "eighteen": 18, "nineteen": 19,
    }
    tens = {
        "twenty": 20, "thirty": 30, "forty": 40, "fifty": 50,
        "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90,
    }

    total = 0
    current = 0
    consumed = False
    for token in tokens:
        if token == "and" and consumed:
            continue
        if token in small_numbers:
            current += small_numbers[token]
            consumed = True
        elif token in tens:
            current += tens[token]
            consumed = True
        elif token == "hundred" and consumed:
            current = max(current, 1) * 100
        else:
            break
    if not consumed:
        return None
    return total + current


def _extract_voice_zoom_amount(transcript: str) -> Optional[float]:
    """Extract the requested zoom delta from voice, accepting digits or words.

    Examples: "zoom in 20 percent", "zoom out by 40", "zoom in thirty five".
    A missing amount returns None so callers can use the legacy default step.
    """
    text = _normalize_transcript(transcript)
    match = re.search(
        r"\b(?:zoom\s+(?:in|out)|increase\s+zoom|decrease\s+zoom)\b\s+(?:by\s+)?(.+)$",
        text,
    )
    if not match:
        return None

    remainder = match.group(1).strip()
    digit_match = re.match(r"(\d{1,3})(?:\s+percent)?\b", remainder)
    if digit_match:
        return float(digit_match.group(1))

    words = remainder.split()
    parsed = _parse_number_words(words)
    return float(parsed) if parsed is not None else None


def _parse_voice_intent(transcript: str) -> Optional[str]:
    """Map common speech-recognition variants to the viewer action set."""
    text = _normalize_transcript(transcript)
    if not text:
        return None

    # Exit is checked before entry so "exit full screen" can never be treated
    # as a request to enter full screen merely because it contains that phrase.
    rules: list[tuple[tuple[str, ...], str]] = [
        (("exit full screen", "exit fullscreen", "leave full screen", "close full screen", "close fullscreen"), "EXIT_FULLSCREEN"),
        (("use suggestion", "apply suggestion", "accept suggestion", "use the suggestion", "apply the suggestion"), "USE_SUGGESTION"),
        (("previous scan", "previous scans", "previous image", "previous images", "go to previous scan", "go to previous image", "go back", "previous"), "PREVIOUS_IMAGE"),
        (("next scan", "next scans", "next image", "next images", "go to next scan", "go to next image", "next"), "NEXT_IMAGE"),
        (("zoom in", "increase zoom"), "ZOOM_IN"),
        (("zoom out", "decrease zoom"), "ZOOM_OUT"),
        (("rotate right",), "ROTATE_RIGHT"),
        (("rotate left",), "ROTATE_LEFT"),
        (("full screen", "fullscreen", "enter full screen", "open full screen"), "ENTER_FULLSCREEN"),
        (("reset", "reset view", "reset image view"), "RESET"),
    ]

    padded = f" {text} "
    for phrases, action in rules:
        for phrase in phrases:
            if f" {phrase} " in padded:
                return action
    return None


class GestureEvent(BaseModel):
    gesture: Optional[str] = "UNKNOWN"
    action: str
    zoom: Optional[float] = Field(default=None, ge=50, le=200)
    source: Literal["gesture", "voice", "manual", "prediction"] = "gesture"


class VoiceCommand(BaseModel):
    transcript: str = Field(min_length=1, max_length=400)


class ControlAction(BaseModel):
    action: str
    source: Literal["manual", "prediction", "voice"] = "manual"




@app.get("/")
def root():
    return {
        "application": "TouchlessMed",
        "message": "Backend is running",
        "version": APP_VERSION,
    }


@app.get("/api/status")
def get_status():
    with state_lock:
        camera_connected = (
            latest_frame is not None
            and time.monotonic() - latest_frame_received_at <= CAMERA_FRAME_TIMEOUT_SECONDS
        )
        history_size = len(interaction_history)

    return {
        "application": "TouchlessMed",
        "backend": "online",
        "camera": "connected" if camera_connected else "waiting",
        "gesture_engine": "MediaPipe hand tracking with stability filtering",
        "voice_engine": "Browser Web Speech API",
        "prediction_engine": "Interaction-history transition predictor",
        "interaction_history_size": history_size,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


def _apply_prediction_action(source: str, gesture: str):
    prediction = _predict_next_action()
    action = prediction.get("action")
    if prediction.get("status") != "ready" or not action:
        return None, prediction
    event_copy = _publish_action(
        action,
        source=source,
        gesture=gesture,
    )
    return event_copy, prediction


@app.post("/api/gesture")
def receive_gesture(event: GestureEvent):
    if event.action == "USE_SUGGESTION":
        event_copy, prediction = _apply_prediction_action(
            source="gesture",
            gesture="THUMBS UP · SUGGESTION ACCEPTED",
        )
        if event_copy is None:
            return {
                "success": False,
                "message": prediction.get("message", "No reliable suggestion is ready yet."),
                "prediction": prediction,
            }
        return {"success": True, "event": event_copy, "prediction": prediction}
    if event.action not in ALLOWED_ACTIONS:
        raise HTTPException(status_code=400, detail=f"Invalid gesture action: {event.action}")
    event_copy = _publish_action(
        event.action,
        source=event.source,
        gesture=event.gesture,
        zoom=event.zoom,
    )
    return {"success": True, "event": event_copy}


@app.post("/api/voice/command")
def receive_voice_command(command: VoiceCommand):
    action = _parse_voice_intent(command.transcript)
    if action is None:
        return {
            "success": False,
            "recognized": False,
            "message": "Command not recognised. Try: next scan, previous scan, zoom in, zoom out, rotate right, rotate left, full screen, exit full screen, reset, or use suggestion. Say stop listening to turn off the microphone.",
        }

    zoom_delta = None
    if action in {"ZOOM_IN", "ZOOM_OUT"}:
        zoom_delta = _extract_voice_zoom_amount(command.transcript)
        if zoom_delta is not None and not 1.0 <= zoom_delta <= 200.0:
            return {
                "success": False,
                "recognized": True,
                "transcript": command.transcript,
                "message": "Please specify a zoom amount between 1 and 200 percent.",
            }

    if action == "USE_SUGGESTION":
        event_copy, prediction = _apply_prediction_action(
            source="voice",
            gesture="VOICE · SUGGESTION ACCEPTED",
        )
        if event_copy is None:
            return {
                "success": False,
                "recognized": True,
                "transcript": command.transcript,
                "message": prediction.get("message", "No reliable suggestion is ready yet."),
            }
    else:
        event_copy = _publish_action(
            action,
            source="voice",
            gesture="VOICE COMMAND",
            zoom_delta=zoom_delta,
        )

    if action == "USE_SUGGESTION":
        message = "Intent prediction suggestion applied."
    elif action in {"ZOOM_IN", "ZOOM_OUT"}:
        if zoom_delta is None:
            default_amount = 20 if action == "ZOOM_IN" else 10
            message = f"Command recognized: {ACTION_LABELS[action]} by {default_amount} percent (default)."
        else:
            message = f"Command recognized: {ACTION_LABELS[action]} by {zoom_delta:g} percent."
    else:
        message = f"Command recognized: {ACTION_LABELS.get(action, action)}"

    return {
        "success": True,
        "recognized": True,
        "transcript": command.transcript,
        "message": message,
        "event": event_copy,
    }


@app.post("/api/control/action")
def receive_control_action(request: ControlAction):
    if request.action not in ALLOWED_ACTIONS:
        raise HTTPException(status_code=400, detail=f"Invalid action: {request.action}")
    event_copy = _publish_action(
        request.action,
        source=request.source,
        gesture=request.source.upper(),
    )
    return {"success": True, "event": event_copy}


@app.get("/api/prediction/next")
def get_next_action_prediction():
    return _predict_next_action()


@app.post("/api/prediction/apply")
def apply_predicted_action():
    event_copy, prediction = _apply_prediction_action(
        source="prediction",
        gesture="SUGGESTED ACTION ACCEPTED",
    )
    if event_copy is None:
        raise HTTPException(status_code=409, detail="No reliable prediction is ready to apply")
    return {"success": True, "event": event_copy, "prediction": prediction}


@app.get("/api/gesture/latest")
def get_latest_gesture():
    with state_lock:
        return dict(latest_action)


@app.post("/api/camera/frame")
async def receive_camera_frame(request: Request):
    """Receive an annotated JPEG frame from the Python camera process."""
    global latest_frame, latest_frame_id, latest_frame_received_at

    frame = await request.body()
    if not frame:
        raise HTTPException(status_code=400, detail="Empty camera frame")
    if len(frame) > MAX_FRAME_BYTES:
        raise HTTPException(status_code=413, detail="Camera frame is too large")

    with state_lock:
        latest_frame = frame
        latest_frame_id += 1
        latest_frame_received_at = time.monotonic()
        frame_id = latest_frame_id

    return {"success": True, "frame_id": frame_id}


async def camera_stream():
    """Stream the latest JPEG frames to the React camera panel using MJPEG."""
    last_sent_frame_id = -1
    while True:
        with state_lock:
            frame = latest_frame
            frame_id = latest_frame_id

        if frame is not None and frame_id != last_sent_frame_id:
            last_sent_frame_id = frame_id
            yield (
                b"--frame\r\n"
                b"Content-Type: image/jpeg\r\n"
                + f"Content-Length: {len(frame)}\r\n\r\n".encode("ascii")
                + frame
                + b"\r\n"
            )
        else:
            await asyncio.sleep(0.02)


@app.get("/api/camera/stream")
def stream_camera():
    return StreamingResponse(
        camera_stream(),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0",
            "X-Accel-Buffering": "no",
        },
    )
