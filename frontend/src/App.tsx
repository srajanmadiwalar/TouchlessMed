import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import {

  Activity, Brain, Camera, CheckCircle2, ChevronRight,

  Circle, CircleHelp, Clock3, Command, FileImage, Hand,

  History, LayoutDashboard, Maximize2, Mic, Moon, MoreHorizontal,

  RotateCcw, Scan, Settings, ShieldCheck, SlidersHorizontal,

  Stethoscope, ZoomIn, ZoomOut, X, Upload, FolderOpen,

  Trash2, ImagePlus, FileImage as ImageIcon, Minimize2, Sparkles

} from "lucide-react";

import { startHandTracker, type HandTrackerSession } from "./lib/handTracker";
import { GestureController, type LocalGestureAction } from "./lib/gestureController";
import { Capacitor } from "@capacitor/core";
import { SpeechRecognition } from "@capgo/capacitor-speech-recognition";
import { appendAction, getActionHistory, predictNextAction } from "./lib/intentPredictor";
import "./index.css";

type BackendStatus = {

  application: string;

  backend: string;

  camera: string;

  gesture_engine: string;

  voice_engine: string;

  prediction_engine: string;

  interaction_history_size?: number;

  timestamp: string;

};

type IntentPrediction = {

  status: "learning" | "ready";

  action: string | null;

  action_label: string | null;

  confidence: number;

  support: number;

  observations: number;

  based_on: string | null;

  message: string;

};

type SpeechAlternativeLike = { transcript: string; confidence: number };

type SpeechResultLike = ArrayLike<SpeechAlternativeLike> & { isFinal: boolean };

type SpeechResultEventLike = { resultIndex: number; results: ArrayLike<SpeechResultLike> };

type SpeechErrorEventLike = { error: string; message?: string };

interface BrowserSpeechRecognition {

  lang: string;

  continuous: boolean;

  interimResults: boolean;

  maxAlternatives: number;

  onresult: ((event: SpeechResultEventLike) => void) | null;

  onerror: ((event: SpeechErrorEventLike) => void) | null;

  onend: (() => void) | null;

  start(): void;

  stop(): void;

  abort(): void;

}

type BrowserWindow = Window & {

  SpeechRecognition?: new () => BrowserSpeechRecognition;

  webkitSpeechRecognition?: new () => BrowserSpeechRecognition;

};

type ActivityItem = {

  id: number;

  action: string;

  time: string;

};

type ImportedImage = {

  id: string;

  name: string;

  url: string;

  file: File;

};

// FastAPI is optional. The app defaults to fully local operation on laptop and Android.
// Set VITE_API_BASE in .env.local only when you want optional backend mirroring.
const API_BASE = (import.meta.env.VITE_API_BASE || "").replace(/\/+$/, "");

const navigation = [

  { label: "Dashboard", icon: LayoutDashboard },

  { label: "Medical Viewer", icon: FileImage },

  { label: "Gesture Control", icon: Hand },

  { label: "Voice Control", icon: Mic },

  { label: "Activity History", icon: History },

];

const supportedTypes = [

  "image/png",

  "image/jpeg",

  "image/webp",

];

function App() {

  const [activeNav, setActiveNav] = useState("Dashboard");

  const [images, setImages] = useState<ImportedImage[]>([]);

  const [scanIndex, setScanIndex] = useState(0);

  const [zoom, setZoom] = useState(100);

  const [rotation, setRotation] = useState(0);

  const [isListening, setIsListening] = useState(false);

  const [voiceSupported, setVoiceSupported] = useState<boolean | null>(null);

  const [voiceMessage, setVoiceMessage] = useState("Voice commands are ready. Select the microphone to begin.");

  const [lastTranscript, setLastTranscript] = useState("");

  const [prediction, setPrediction] = useState<IntentPrediction>(() => predictNextAction(getActionHistory()));

  const [predictionMessage, setPredictionMessage] = useState(() => predictNextAction(getActionHistory()).message);

  const [interactionCount, setInteractionCount] = useState(() => getActionHistory().length);

  const [isFullscreen, setIsFullscreen] = useState(false);

  const [isVoiceFullscreen, setIsVoiceFullscreen] = useState(false);

  const [showHelp, setShowHelp] = useState(false);

  const [backendStatus, setBackendStatus] =

    useState<BackendStatus | null>(null);

  const [connection, setConnection] =

    useState<"checking" | "online" | "offline">("checking");

  const [latestGesture, setLatestGesture] = useState("Waiting for gestures");

  const [cameraStreaming, setCameraStreaming] = useState(false);
  const [cameraError, setCameraError] = useState("");
  const [handDetected, setHandDetected] = useState(false);

  const [activity, setActivity] = useState<ActivityItem[]>([]);

  const [importMessage, setImportMessage] = useState("");

  const fileInputRef = useRef<HTMLInputElement>(null);

  const viewerStageRef = useRef<HTMLDivElement>(null);
  const cameraVideoRef = useRef<HTMLVideoElement>(null);
  const handTrackerRef = useRef<HandTrackerSession | null>(null);
  const handDetectedRef = useRef(false);
  const gestureControllerRef = useRef<GestureController | null>(null);
  const zoomRef = useRef(zoom);
  const lastBackendZoomSyncRef = useRef(0);

  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);

  const shouldListenRef = useRef(false);

  const imagesRef = useRef<ImportedImage[]>([]);

  const scanIndexRef = useRef(0);

  const scan = images[scanIndex] ?? null;

  function setViewerZoom(value: number) {
    const nextZoom = Math.max(50, Math.min(200, Math.round(value)));
    zoomRef.current = nextZoom;
    setZoom(nextZoom);

    // Keep the backend's zoom snapshot aligned for voice/prediction actions.
    // Pinch frames are rate-limited to avoid flooding the API.
    const now = Date.now();
    if (API_BASE && now - lastBackendZoomSyncRef.current >= 350) {
      lastBackendZoomSyncRef.current = now;
      void fetch(`${API_BASE}/api/gesture`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gesture: "LOCAL ZOOM", action: "SET_ZOOM", zoom: nextZoom, source: "gesture" }),
      }).catch(() => undefined);
    }
  }

  function recordLocalInteraction(action: string) {
    const history = appendAction(action);
    const nextPrediction = predictNextAction(history);
    setInteractionCount(history.length);
    setPrediction(nextPrediction);
    setPredictionMessage(nextPrediction.message);
  }

  function parseSpokenZoomAmount(normalized: string, fallback: number): number {
    const remainder = normalized
      .replace(/^.*?\b(?:zoom\s+(?:in|out)|increase\s+zoom|decrease\s+zoom)\b/, "")
      .replace(/^\s*by\s+/, "")
      .replace(/\bpercent\b/g, " ")
      .trim();
    const digitMatch = remainder.match(/\b(\d{1,3})\b/);
    if (digitMatch) return Math.max(1, Math.min(200, Number(digitMatch[1])));

    const ones: Record<string, number> = {
      zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
      six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
      eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
      fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
      nineteen: 19,
    };
    const tens: Record<string, number> = {
      twenty: 20, thirty: 30, forty: 40, fifty: 50,
      sixty: 60, seventy: 70, eighty: 80, ninety: 90,
    };
    const tokens = remainder.split(/\s+/).filter(Boolean);
    let value = 0;
    let consumed = false;
    for (const token of tokens) {
      if (token === "and") continue;
      if (token in ones) {
        value += ones[token];
        consumed = true;
      } else if (token in tens) {
        value += tens[token];
        consumed = true;
      } else if (token === "hundred" && consumed) {
        value = Math.max(1, value) * 100;
      } else {
        break;
      }
    }
    return consumed ? Math.max(1, Math.min(200, value)) : fallback;
  }

  function handleLocalGestureAction(
    action: LocalGestureAction,
    gesture: string,
    gestureZoom?: number,
    recordHistory = true,
  ) {
    const actionLabels: Record<LocalGestureAction, string> = {
      NEXT_IMAGE: "Next image",
      PREVIOUS_IMAGE: "Previous image",
      SET_ZOOM: "Pinch zoom",
      RESET: "Reset image view",
      ROTATE_LEFT: "Rotate left",
      ROTATE_RIGHT: "Rotate right",
      USE_SUGGESTION: "Use prediction suggestion",
      ENTER_FULLSCREEN: "Enter full screen",
      EXIT_FULLSCREEN: "Exit full screen",
    };

    setLatestGesture(`${gesture} · ${actionLabels[action]}`);

    switch (action) {
      case "SET_ZOOM":
        if (imagesRef.current.length === 0) {
          setImportMessage("Import an image before using pinch zoom.");
          break;
        }
        if (typeof gestureZoom === "number" && Number.isFinite(gestureZoom)) {
          setViewerZoom(gestureZoom);
        }
        break;
      case "NEXT_IMAGE":
        if (imagesRef.current.length > 0) {
          setScanIndex((current) => (current + 1) % imagesRef.current.length);
          zoomRef.current = 100;
          setZoom(100);
          setRotation(0);
        } else {
          setImportMessage("Import images before using image navigation.");
        }
        break;
      case "PREVIOUS_IMAGE":
        if (imagesRef.current.length > 0) {
          setScanIndex((current) => (current - 1 + imagesRef.current.length) % imagesRef.current.length);
          zoomRef.current = 100;
          setZoom(100);
          setRotation(0);
        } else {
          setImportMessage("Import images before using image navigation.");
        }
        break;
      case "RESET":
        zoomRef.current = 100;
        setZoom(100);
        setRotation(0);
        break;
      case "ROTATE_LEFT":
        setRotation((value) => (value + 270) % 360);
        break;
      case "ROTATE_RIGHT":
        setRotation((value) => (value + 90) % 360);
        break;
      case "USE_SUGGESTION":
        void applyPrediction();
        break;
      case "ENTER_FULLSCREEN":
        // Gesture-triggered fullscreen uses the app's immersive CSS mode.
        // Unlike the browser Fullscreen API, this does not require a click event.
        setActiveNav("Medical Viewer");
        setIsVoiceFullscreen(true);
        break;
      case "EXIT_FULLSCREEN":
        if (document.fullscreenElement) {
          void exitViewerFullscreen();
        } else {
          setIsVoiceFullscreen(false);
        }
        break;
    }

    if (action !== "SET_ZOOM" && action !== "USE_SUGGESTION") {
      setActivity((current) => [
        {
          id: Date.now(),
          action: `${gesture} → ${actionLabels[action]}`,
          time: new Date().toLocaleTimeString(),
        },
        ...current,
      ].slice(0, 8));

      // Local intent prediction is the source of truth on both laptop and Android.
      // FastAPI receives an optional mirror when a desktop backend is configured.
      if (recordHistory) {
        recordLocalInteraction(action);
        if (API_BASE) {
          void fetch(`${API_BASE}/api/gesture`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ gesture, action, source: "gesture" }),
          }).catch(() => undefined);
        }
      }
    }
  }

  async function startLocalCamera() {
    const video = cameraVideoRef.current;

    if (!video) {
      setCameraError("The camera preview is not ready. Refresh the application and try again.");
      return;
    }

    if (handTrackerRef.current) return;

    setCameraError("");
    setHandDetected(false);
    handDetectedRef.current = false;
    gestureControllerRef.current = new GestureController();
    setLatestGesture("Requesting camera permission...");

    const session = startHandTracker(video, {
      onResults: (result) => {
        // Use normalized image landmarks consistently for every gesture measurement.
        // Mixing world-space and image-space coordinates makes palm-relative thresholds invalid.
        const screenLandmarks = result.landmarks[0] ?? null;
        const detected = Boolean(screenLandmarks);
        if (detected !== handDetectedRef.current) {
          handDetectedRef.current = detected;
          setHandDetected(detected);
        }
        gestureControllerRef.current?.process(
          screenLandmarks,
          zoomRef.current,
          {
            onAction: handleLocalGestureAction,
            onStatus: setLatestGesture,
          },
          video.videoWidth && video.videoHeight
            ? video.videoWidth / video.videoHeight
            : 4 / 3,
        );
      },
      onError: (error) => {
        setCameraError(error.message);
        setCameraStreaming(false);
      },
    });

    handTrackerRef.current = session;

    try {
      await session.ready;
      if (handTrackerRef.current !== session) return;
      setCameraStreaming(true);
      setLatestGesture("Camera active · show one hand");
    } catch (error) {
      if (handTrackerRef.current === session) {
        handTrackerRef.current = null;
      }
      gestureControllerRef.current?.reset();
      gestureControllerRef.current = null;
      setCameraStreaming(false);
      setHandDetected(false);
      setLatestGesture("Camera unavailable");
      setCameraError(
        error instanceof Error ? error.message : "Could not start the local camera.",
      );
    }
  }

  function stopLocalCamera() {
    handTrackerRef.current?.stop();
    handTrackerRef.current = null;
    gestureControllerRef.current?.reset();
    gestureControllerRef.current = null;
    handDetectedRef.current = false;
    setCameraStreaming(false);
    setHandDetected(false);
    setCameraError("");
    setLatestGesture("Camera stopped");
  }

  async function enterViewerFullscreen() {

    const stage = viewerStageRef.current;

    if (!stage || document.fullscreenElement === stage) return;

    try {

      await stage.requestFullscreen();

    } catch {

      setVoiceMessage("The browser blocked full-screen mode. Use the full-screen button in the viewer.");

    }

  }

  async function exitViewerFullscreen() {

    setIsVoiceFullscreen(false);

    if (!document.fullscreenElement) return;

    try {

      await document.exitFullscreen();

    } catch {

      setVoiceMessage("Could not exit browser full screen. Press Escape to leave it.");

    }

  }

  async function toggleViewerFullscreen() {

    if (document.fullscreenElement === viewerStageRef.current || isVoiceFullscreen) {

      await exitViewerFullscreen();

    } else {

      await enterViewerFullscreen();

    }

  }

  async function submitVoiceCommand(transcript: string) {
    const cleanTranscript = transcript.trim();
    if (!cleanTranscript) return;
    setLastTranscript(cleanTranscript);

    const normalized = cleanTranscript
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (/\bstop listening\b/.test(normalized)) {
      shouldListenRef.current = false;
      recognitionRef.current?.stop();
      if (Capacitor.isNativePlatform()) void SpeechRecognition.stop().catch(() => undefined);
      setIsListening(false);
      setVoiceMessage("Voice listening stopped.");
      return;
    }

    // Apply the command to the local viewer first. This keeps voice control
    // functional even if the development API is unavailable.
    let actionLabel = "";
    const exitFullscreenIntent = /\b(exit|leave|close)\s+full\s*screen\b/.test(normalized);
    const enterFullscreenIntent = !exitFullscreenIntent && /\bfull\s*screen\b|\bfullscreen\b/.test(normalized);

    if (exitFullscreenIntent) {
      await exitViewerFullscreen();
      actionLabel = "Exit full screen";
    } else if (enterFullscreenIntent) {
      setActiveNav("Medical Viewer");
      setIsVoiceFullscreen(true);
      actionLabel = "Enter full screen";
    } else if (/\buse (the )?suggestion\b|\bapply (the )?suggestion\b|\baccept (the )?suggestion\b/.test(normalized)) {
      await applyPrediction();
      return;
    } else if (/\bprevious( scan| image| scans| images)?\b|\bgo back\b/.test(normalized)) {
      handleLocalGestureAction("PREVIOUS_IMAGE", "Voice command", undefined, true);
      actionLabel = "Previous image";
    } else if (/\bnext( scan| image| scans| images)?\b/.test(normalized)) {
      handleLocalGestureAction("NEXT_IMAGE", "Voice command", undefined, true);
      actionLabel = "Next image";
    } else if (/\bzoom\s+in\b|\bincrease\s+zoom\b/.test(normalized)) {
      const amount = parseSpokenZoomAmount(normalized, 20);
      setViewerZoom(zoomRef.current + amount);
      actionLabel = `Zoom in ${amount}%`;
    } else if (/\bzoom\s+out\b|\bdecrease\s+zoom\b/.test(normalized)) {
      const amount = parseSpokenZoomAmount(normalized, 10);
      setViewerZoom(zoomRef.current - amount);
      actionLabel = `Zoom out ${amount}%`;
    } else if (/\brotate\s+right\b/.test(normalized)) {
      handleLocalGestureAction("ROTATE_RIGHT", "Voice command", undefined, true);
      actionLabel = "Rotate right";
    } else if (/\brotate\s+left\b/.test(normalized)) {
      handleLocalGestureAction("ROTATE_LEFT", "Voice command", undefined, true);
      actionLabel = "Rotate left";
    } else if (/\breset( view| image view)?\b/.test(normalized)) {
      handleLocalGestureAction("RESET", "Voice command", undefined, true);
      actionLabel = "Reset image view";
    } else {
      setVoiceMessage("Command not recognised. Try next scan, previous scan, zoom in 20 percent, zoom out 10 percent, rotate right, rotate left, reset, full screen, or use suggestion.");
      return;
    }

    setVoiceMessage(`Applied locally: ${actionLabel}.`);
    if (API_BASE) {
      void fetch(`${API_BASE}/api/voice/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript: cleanTranscript }),
      }).catch(() => undefined);
    }
  }

  async function runNativeRecognitionLoop() {
    while (shouldListenRef.current) {
      try {
        const result = await SpeechRecognition.start({
          language: "en-IN",
          maxResults: 1,
          partialResults: false,
          popup: false,
        });
        const transcript = result.matches?.[0]?.trim();
        if (transcript && shouldListenRef.current) {
          await submitVoiceCommand(transcript);
        }
      } catch (error) {
        if (shouldListenRef.current) {
          const message = error instanceof Error ? error.message : String(error);
          setVoiceMessage(`Native speech recognition stopped: ${message}`);
          shouldListenRef.current = false;
        }
        break;
      }
    }
    setIsListening(false);
  }

  async function toggleVoiceListening() {
    if (shouldListenRef.current) {
      shouldListenRef.current = false;
      recognitionRef.current?.stop();
      if (Capacitor.isNativePlatform()) await SpeechRecognition.stop().catch(() => undefined);
      setIsListening(false);
      setVoiceMessage("Voice listening stopped.");
      return;
    }

    if (Capacitor.isNativePlatform()) {
      try {
        const availability = await SpeechRecognition.available();
        if (!availability.available) {
          setVoiceSupported(false);
          setVoiceMessage("Speech recognition is not available on this Android device.");
          return;
        }
        const permission = await SpeechRecognition.requestPermissions();
        if (permission.speechRecognition !== "granted") {
          setVoiceSupported(false);
          setVoiceMessage("Microphone/speech permission was not granted. Enable it in Android settings.");
          return;
        }
        setVoiceSupported(true);
        shouldListenRef.current = true;
        setIsListening(true);
        setVoiceMessage("Listening in English (India). Say a command clearly.");
        void runNativeRecognitionLoop();
      } catch (error) {
        setVoiceSupported(false);
        setVoiceMessage(error instanceof Error ? error.message : "Could not start Android speech recognition.");
      }
      return;
    }

    const browserWindow = window as BrowserWindow;
    const RecognitionConstructor = browserWindow.SpeechRecognition ?? browserWindow.webkitSpeechRecognition;
    if (!RecognitionConstructor) {
      setVoiceSupported(false);
      setVoiceMessage("Speech recognition is not available in this browser. Use Chrome or Edge, or use gesture controls.");
      return;
    }

    setVoiceSupported(true);
    if (!recognitionRef.current) {
      const recognition = new RecognitionConstructor();
      recognition.lang = "en-IN";
      recognition.continuous = true;
      recognition.interimResults = false;
      recognition.maxAlternatives = 1;
      recognition.onresult = (event) => {
        for (let index = event.resultIndex; index < event.results.length; index += 1) {
          const result = event.results[index];
          if (!result.isFinal) continue;
          const transcript = result[0]?.transcript?.trim();
          if (transcript) void submitVoiceCommand(transcript);
        }
      };
      recognition.onerror = (event) => {
        if (event.error === "not-allowed" || event.error === "service-not-allowed") {
          shouldListenRef.current = false;
          setIsListening(false);
          setVoiceMessage("Microphone permission was denied. Allow microphone access in browser settings.");
        } else if (event.error !== "no-speech" && event.error !== "aborted") {
          shouldListenRef.current = false;
          setIsListening(false);
          setVoiceMessage(`Voice recognition issue: ${event.error}. Check your microphone and try again.`);
        }
      };
      recognition.onend = () => {
        if (shouldListenRef.current) {
          try { recognition.start(); } catch { /* Browser may already be restarting. */ }
        } else {
          setIsListening(false);
        }
      };
      recognitionRef.current = recognition;
    }

    const activeRecognition = recognitionRef.current;
    if (!activeRecognition) {
      setVoiceMessage("Speech recognition could not be initialized.");
      return;
    }
    shouldListenRef.current = true;
    try {
      activeRecognition.start();
      setIsListening(true);
      setVoiceMessage("Listening in English (India). Say a command clearly.");
    } catch {
      shouldListenRef.current = false;
      setIsListening(false);
      setVoiceMessage("Could not start speech recognition. Check microphone permission and try again.");
    }
  }

  async function applyPrediction() {
    const current = predictNextAction(getActionHistory());
    setPrediction(current);
    setPredictionMessage(current.message);

    if (current.status !== "ready" || !current.action) {
      return;
    }

    const supported: Record<string, LocalGestureAction> = {
      NEXT_IMAGE: "NEXT_IMAGE",
      PREVIOUS_IMAGE: "PREVIOUS_IMAGE",
      RESET: "RESET",
      ROTATE_LEFT: "ROTATE_LEFT",
      ROTATE_RIGHT: "ROTATE_RIGHT",
    };
    const action = supported[current.action];
    if (!action) {
      setPredictionMessage("The suggested action is not supported by the current viewer.");
      return;
    }

    handleLocalGestureAction(action, "Accepted intent prediction", undefined, true);
    setPredictionMessage(`Applied suggestion: ${current.action_label ?? current.action}`);
  }

  useEffect(() => {

    imagesRef.current = images;

    scanIndexRef.current = scanIndex;

  }, [images, scanIndex]);

  useEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);

  useEffect(() => {
    if (Capacitor.isNativePlatform()) {
      void SpeechRecognition.available()
        .then((result) => setVoiceSupported(result.available))
        .catch(() => setVoiceSupported(false));
    } else {
      const browserWindow = window as BrowserWindow;
      setVoiceSupported(Boolean(browserWindow.SpeechRecognition ?? browserWindow.webkitSpeechRecognition));
    }
  }, []);

  useEffect(() => {
    if (!isVoiceFullscreen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [isVoiceFullscreen]);

  useEffect(() => {

    const handleFullscreenChange = () => {

      setIsFullscreen(document.fullscreenElement === viewerStageRef.current);

    };

    const handleKeyDown = (event: KeyboardEvent) => {

      if (event.key === "Escape" && isVoiceFullscreen && !document.fullscreenElement) {

        setIsVoiceFullscreen(false);

      }

    };

    document.addEventListener("fullscreenchange", handleFullscreenChange);

    document.addEventListener("keydown", handleKeyDown);

    return () => {

      document.removeEventListener("fullscreenchange", handleFullscreenChange);

      document.removeEventListener("keydown", handleKeyDown);

    };

  }, [isVoiceFullscreen]);

  useEffect(() => {

    return () => {

      shouldListenRef.current = false;

      recognitionRef.current?.abort();
      if (Capacitor.isNativePlatform()) void SpeechRecognition.stop().catch(() => undefined);

    };

  }, []);

  useEffect(() => {
    return () => {
      handTrackerRef.current?.stop();
      handTrackerRef.current = null;
      gestureControllerRef.current?.reset();
      gestureControllerRef.current = null;
    };
  }, []);

  // Intent prediction is computed locally and stored only as action codes.
  // This keeps suggestions available when the Android app has no laptop backend.

  // Backend connection status.

  useEffect(() => {

    let active = true;

    async function checkBackend() {
      if (!API_BASE) {
        if (active) {
          setConnection("offline");
          setBackendStatus(null);
        }
        return;
      }

      try {

        const response = await fetch(`${API_BASE}/api/status`);

        if (!response.ok) throw new Error("Backend request failed");

        const data: BackendStatus = await response.json();

        if (active) {

          setBackendStatus(data);

          setConnection(data.backend === "online" ? "online" : "offline");

        }

      } catch {

        if (active) {

          setConnection("offline");

          setBackendStatus(null);

        }

      }

    }

    void checkBackend();

    const interval = window.setInterval(() => void checkBackend(), 5000);

    return () => {

      active = false;

      window.clearInterval(interval);

    };

  }, []);

  // Local MediaPipe landmarks are classified by GestureController above.

  // Release temporary browser URLs when imported images are removed

  // or when the application is closed.

  useEffect(() => {

    return () => {

      imagesRef.current.forEach((image) => URL.revokeObjectURL(image.url));

    };

  }, []);

  function importImages(fileList: FileList | null) {

    if (!fileList || fileList.length === 0) return;

    const selectedFiles = Array.from(fileList);

    const validFiles = selectedFiles.filter((file) => {

      const valid = supportedTypes.includes(file.type) ||

        /\.(png|jpe?g|webp)$/i.test(file.name);

      return valid && file.size > 0;

    });

    const rejectedCount = selectedFiles.length - validFiles.length;

    if (validFiles.length === 0) {

      setImportMessage(

        "No supported images found. Choose PNG, JPG, JPEG, or WebP files."

      );

      if (fileInputRef.current) fileInputRef.current.value = "";

      return;

    }

    const newImages: ImportedImage[] = validFiles.map((file) => ({

      id: `${file.name}-${file.size}-${file.lastModified}-${Math.random()}`,

      name: file.name,

      url: URL.createObjectURL(file),

      file,

    }));

    setImages((current) => {

      const combined = [...current, ...newImages];

      imagesRef.current = combined;

      return combined;

    });

    if (imagesRef.current.length === newImages.length) {

      setScanIndex(0);

      scanIndexRef.current = 0;

    }

    zoomRef.current = 100;

    setZoom(100);

    setRotation(0);

    setImportMessage(

      `${newImages.length} image${newImages.length === 1 ? "" : "s"} imported` +

      (rejectedCount ? `; ${rejectedCount} unsupported file(s) skipped.` : ".")

    );

    if (fileInputRef.current) fileInputRef.current.value = "";

  }

  function changeScan(direction: number) {

    if (images.length === 0) {

      setImportMessage("Import images from your computer to get started.");

      return;

    }

    setScanIndex((current) =>

      (current + direction + images.length) % images.length

    );

    zoomRef.current = 100;

    setZoom(100);

    setRotation(0);

  }

  function removeCurrentImage() {

    if (!scan) return;

    URL.revokeObjectURL(scan.url);

    setImages((current) => {

      const remaining = current.filter((image) => image.id !== scan.id);

      imagesRef.current = remaining;

      const nextIndex = remaining.length === 0

        ? 0

        : Math.min(scanIndexRef.current, remaining.length - 1);

      setScanIndex(nextIndex);

      scanIndexRef.current = nextIndex;

      return remaining;

    });

    zoomRef.current = 100;

    setZoom(100);

    setRotation(0);

    setImportMessage("Image removed from the current session.");

  }

  const connectionLabel = {

    checking: "BACKEND CHECKING",

    online: "BACKEND ONLINE",

    offline: "BACKEND OFFLINE",

  }[connection];

  const displayConnectionLabel = API_BASE ? connectionLabel : "LOCAL MODE";

  // Portal the immersive viewer to document.body so dashboard panels with
  // overflow:hidden cannot clip gesture-triggered fullscreen mode.
  const medicalImageStage = (
<div className={`medical-image-stage ${isVoiceFullscreen ? "voice-fullscreen" : ""}`} ref={viewerStageRef}>

                  <div className="image-overlay image-overlay-top">

                    <span>TOUCHLESSMED / VIEWER</span>

                    <span>ZOOM {zoom}%</span>

                    <button

                      className="fullscreen-stage-button"

                      aria-label={(isFullscreen || isVoiceFullscreen) ? "Exit full screen" : "View scan in full screen"}

                      title={(isFullscreen || isVoiceFullscreen) ? "Exit full screen" : "View scan in full screen"}

                      onClick={() => void toggleViewerFullscreen()}

                    >

                      {(isFullscreen || isVoiceFullscreen) ? <Minimize2 size={16} /> : <Maximize2 size={16} />}

                    </button>

                  </div>

                  {scan ? (

                    <div

                      className="anatomy-frame"

                      style={{ transform: `scale(${zoom / 100}) rotate(${rotation}deg)` }}

                    >

                      <img

                        src={scan.url}

                        alt={scan.name}

                        onError={() => setImportMessage("This image could not be displayed. Try another supported image file.")}

                      />

                    </div>

                  ) : (

                    <div className="camera-placeholder">

                      <div className="camera-graphic"><ImagePlus size={32} /></div>

                      <strong>No images imported</strong>

                      <span>Select image files from your computer to begin.</span>

                      <button className="primary-button" onClick={() => fileInputRef.current?.click()}>

                        <FolderOpen size={16} /> Browse images

                      </button>

                      <span>Supported formats: PNG, JPG, JPEG, WebP</span>

                    </div>

                  )}

                  <div className="image-overlay image-overlay-bottom">

                    <span>LOCAL PREVIEW · NOT FOR CLINICAL DIAGNOSIS</span>

                    <span>{scan ? `${scanIndex + 1} / ${images.length}` : "0 / 0"}</span>

                  </div>

                </div>
  );

  return (

    <main className="app-shell">

      <aside className="sidebar">

        <div className="brand">

          <div className="brand-mark"><Stethoscope size={23} /></div>

          <div>

            <div className="brand-name">Touchless<span>Med</span></div>

            <div className="brand-caption">INTELLIGENT WORKSTATION</div>

          </div>

        </div>

        <div className="workspace-label">WORKSPACE</div>

        <nav className="navigation">

          {navigation.map(({ label, icon: Icon }) => (

            <button

              key={label}

              className={`nav-item ${activeNav === label ? "active" : ""}`}

              onClick={() => setActiveNav(label)}

            >

              <Icon size={18} />

              <span>{label}</span>

              {label === "Gesture Control" && <span className="nav-dot" />}

            </button>

          ))}

        </nav>

        <div className="sidebar-divider" />

        <div className="workspace-label">SYSTEM</div>

        <button className="nav-item" onClick={() => setShowHelp(true)}>

          <Settings size={18} /><span>Settings</span>

        </button>

        <button className="nav-item" onClick={() => setShowHelp(true)}>

          <CircleHelp size={18} /><span>Help & Support</span>

        </button>

        <div className="sidebar-bottom">

          <div className="secure-badge">

            <ShieldCheck size={19} />

            <div><strong>Secure workspace</strong><span>Local session</span></div>

            <CheckCircle2 size={15} className="secure-check" />

          </div>

          <div className="user-profile">

            <div className="avatar">TM</div>

            <div className="user-info">

              <strong>Medical Operator</strong>

              <span>Clinical workstation</span>

            </div>

            <MoreHorizontal size={19} />

          </div>

        </div>

      </aside>

      <section className="main-area">

        <header className="topbar">

          <div className="breadcrumbs">

            <span>Workspace</span><ChevronRight size={14} />

            <strong>{activeNav}</strong>

          </div>

          <div className="topbar-right">

            <div className="system-pill">

              <span

                className="status-dot"

                style={{

                  background:

                    !API_BASE ? "#43d9a0" :

                    connection === "online" ? "#43d9a0" :

                    connection === "offline" ? "#ff6b78" : "#eab308",

                }}

              />

              {displayConnectionLabel}

            </div>

            <button className="icon-button" aria-label="Help" onClick={() => setShowHelp(true)}>

              <CircleHelp size={18} />

            </button>

            <button className="icon-button" aria-label="Theme">

              <Moon size={18} />

            </button>

            <div className="operator-avatar">MO</div>

          </div>

        </header>

        <div className="page-content">

          <section className="page-heading">

            <div>

              <div className="eyebrow"><Activity size={14} /> TOUCHLESS INTERACTION SYSTEM</div>

              <h1>{activeNav === "Dashboard" ? "Good evening, Operator" : activeNav}</h1>

              <p>Intelligent, contact-free control for sterile medical environments.</p>

            </div>

            <button className="secondary-button" onClick={() => setShowHelp(true)}>

              <Clock3 size={16} /> Session details

            </button>

          </section>

          <section className="stats-grid">

            <article className="stat-card">

              <div className="stat-top"><span>GESTURE ENGINE</span><Hand size={17} /></div>

              <div className="stat-value"><span className="small-status status-muted" /> {cameraStreaming ? "MediaPipe running locally" : "Local MediaPipe tracker"}</div>

              <div className="stat-foot">On-device camera and hand-landmark detection</div>

            </article>

            <article className="stat-card">

              <div className="stat-top"><span>VOICE ENGINE</span><Mic size={17} /></div>

              <div className="stat-value"><span className="small-status status-muted" /> {backendStatus?.voice_engine ?? "Browser / native speech recognition"}</div>

              <div className="stat-foot">Browser/native microphone and local voice command routing</div>

            </article>

            <article className="stat-card">

              <div className="stat-top"><span>INTENT PREDICTION</span><Brain size={17} /></div>

              <div className="stat-value"><span className="small-status status-blue" /> {backendStatus?.prediction_engine ?? "Local transition predictor"}</div>

              <div className="stat-foot">Learns from recorded viewer actions · suggestions require approval</div>

            </article>

            <article className="stat-card">

              <div className="stat-top"><span>SESSION STATUS</span><ShieldCheck size={17} /></div>

              <div className="stat-value">

                <span className={`small-status ${connection === "online" ? "status-green" : "status-muted"}`} />

                {!API_BASE ? "Local app ready" : connection === "online" ? "Backend connected" : connection === "offline" ? "Backend unavailable" : "Checking"}

              </div>

              <div className="stat-foot">{!API_BASE ? "Camera, gestures, voice and prediction run locally" : "Optional FastAPI sync connection"}</div>

            </article>

          </section>

          <section className="dashboard-grid">

            <div className="left-column">

              <article className="panel camera-panel">

                <div className="panel-header">

                  <div className="panel-title">

                    <div className="panel-icon"><Camera size={17} /></div>

                    <div><h2>Gesture Recognition</h2><p>Real-time hand tracking</p></div>

                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className={`badge ${cameraStreaming ? "badge-green" : "badge-muted"}`}>
                      <Circle size={7} /> {cameraStreaming ? "LOCAL CAMERA LIVE" : "LOCAL CAMERA"}
                    </span>
                    {cameraStreaming && (
                      <button className="secondary-button" onClick={stopLocalCamera}>
                        Stop camera
                      </button>
                    )}
                  </div>

                </div>

                <div

                  className="camera-feed-container"

                  style={{

                    position: "relative",

                    width: "100%",

                    minHeight: 260,

                    overflow: "hidden",

                    borderRadius: 12,

                    background: "#101923",

                    display: "block",

                  }}

                >

                  <video
                    ref={cameraVideoRef}
                    autoPlay
                    muted
                    playsInline
                    aria-label="Local hand-tracking camera preview"
                    style={{
                      display: "block",
                      width: "100%",
                      height: "auto",
                      minHeight: 260,
                      maxHeight: 420,
                      objectFit: "contain",
                      transform: "scaleX(-1)",
                    }}
                  />

                  {!cameraStreaming && (
                    <div className="camera-placeholder">
                      <div className="camera-graphic"><Camera size={32} /></div>
                      <strong>{cameraError ? "Camera could not start" : "Start local hand tracking"}</strong>
                      <span>{cameraError || "Allow camera access to run MediaPipe directly on this device."}</span>
                      <span>{latestGesture}</span>
                      <button className="primary-button" onClick={() => void startLocalCamera()}>
                        <Camera size={16} /> {cameraError ? "Try again" : "Start camera"}
                      </button>
                    </div>
                  )}

                  {cameraStreaming && (

                    <div

                      style={{

                        position: "absolute",

                        left: 12,

                        bottom: 12,

                        padding: "6px 10px",

                        borderRadius: 6,

                        background: "rgba(10, 20, 30, 0.8)",

                        color: "#43d9a0",

                        fontSize: 11,

                      }}

                    >

                      LOCAL CAMERA · {handDetected ? latestGesture.toUpperCase() : "SHOW ONE HAND"}

                    </div>

                  )}

                </div>

                <div className="camera-footer">
                  <span>
                    <span className={`small-status ${cameraStreaming ? "status-green" : "status-muted"}`} />
                    {cameraStreaming ? "Camera streaming on this device" : "Local camera not started"}
                  </span>
                  <span>{cameraError || (cameraStreaming ? "MediaPipe hand tracking active" : "Press Start camera to request access")}</span>
                </div>

              </article>

              <article className="panel gesture-panel">

                <div className="panel-header">

                  <div className="panel-title">

                    <div className="panel-icon"><Hand size={17} /></div>

                    <div><h2>Gesture Controls</h2><p>Available interaction commands</p></div>

                  </div>

                  <button className="text-button" onClick={() => setActiveNav("Gesture Control")}>

                    View all <ChevronRight size={15} />

                  </button>

                </div>

                <div className="gesture-list">

                  <div className="gesture-row"><div className="gesture-symbol">☝</div><div className="gesture-copy"><strong>Index finger</strong><span>Next imported image</span></div><span className="gesture-key">NEXT</span></div>

                  <div className="gesture-row"><div className="gesture-symbol">✌</div><div className="gesture-copy"><strong>Two fingers</strong><span>Previous imported image</span></div><span className="gesture-key">PREVIOUS</span></div>

                  <div className="gesture-row"><div className="gesture-symbol">↔</div><div className="gesture-copy"><strong>Thumb + index pinch</strong><span>Move apart to zoom in; move closer to zoom out. Hold still to pause.</span></div><span className="gesture-key">PINCH ZOOM</span></div>

                  <div className="gesture-row"><div className="gesture-symbol">↻</div><div className="gesture-copy"><strong>Wrist tilt clockwise</strong><span>Hold an open palm still to calibrate, then tilt your wrist clockwise to rotate 90°</span></div><span className="gesture-key">ROTATE RIGHT</span></div>

                  <div className="gesture-row"><div className="gesture-symbol">↺</div><div className="gesture-copy"><strong>Wrist tilt counter-clockwise</strong><span>Return to neutral, then tilt your wrist in the opposite direction to rotate 90°</span></div><span className="gesture-key">ROTATE LEFT</span></div>

                  <div className="gesture-row"><div className="gesture-symbol">🖐</div><div className="gesture-copy"><strong>Open palm · hold 1.8 seconds</strong><span>Enter the immersive medical viewer</span></div><span className="gesture-key">FULL SCREEN</span></div>

                  <div className="gesture-row"><div className="gesture-symbol">👇</div><div className="gesture-copy"><strong>Thumbs down · hold 1.2 seconds</strong><span>Exit the immersive medical viewer</span></div><span className="gesture-key">EXIT FULL SCREEN</span></div>

                  <div className="gesture-row"><div className="gesture-symbol">👍</div><div className="gesture-copy"><strong>Thumbs up · hold 1.5 seconds</strong><span>Apply the current intent-prediction suggestion</span></div><span className="gesture-key">USE SUGGESTION</span></div>

                  <div className="gesture-row"><div className="gesture-symbol">✊</div><div className="gesture-copy"><strong>Fist</strong><span>Reset image view</span></div><span className="gesture-key">RESET</span></div>

                </div>

              </article>

            </div>

            <div className="center-column">

              <article className="panel viewer-panel">

                <div className="panel-header viewer-header">

                  <div className="panel-title">

                    <div className="panel-icon"><Scan size={17} /></div>

                    <div><h2>Medical Image Viewer</h2><p>Import and view images from your computer</p></div>

                  </div>

                  <button

                    className="icon-button"

                    aria-label={(isFullscreen || isVoiceFullscreen) ? "Exit full screen" : "View scan in full screen"}

                    title={(isFullscreen || isVoiceFullscreen) ? "Exit full screen" : "View scan in full screen"}

                    disabled={!scan}

                    onClick={() => void toggleViewerFullscreen()}

                  >

                    {(isFullscreen || isVoiceFullscreen) ? <Minimize2 size={18} /> : <Maximize2 size={18} />}

                  </button>

                  <button className="icon-button" aria-label="Import images" onClick={() => fileInputRef.current?.click()}>

                    <Upload size={18} />

                  </button>

                </div>

                <input

                  ref={fileInputRef}

                  type="file"

                  accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"

                  multiple

                  hidden

                  onChange={(event) => importImages(event.currentTarget.files)}

                />

                <div className="image-meta">

                  <div>

                    <span className="image-type">

                      {scan ? `IMAGE ${scanIndex + 1} OF ${images.length}` : "NO IMAGE LOADED"}

                    </span>

                    <h3>{scan?.name ?? "Your scan workspace"}</h3>

                  </div>

                  {scan && <span className="badge badge-green">LOCAL FILE</span>}

                </div>

                {isVoiceFullscreen
                  ? createPortal(medicalImageStage, document.body)
                  : medicalImageStage}

                {importMessage && (

                  <p role="status" style={{ padding: "8px 12px", fontSize: 12 }}>

                    {importMessage}

                  </p>

                )}

                <div className="viewer-toolbar">

                  <button className="tool-button" disabled={!scan} onClick={() => setZoom((z) => { const next = Math.max(50, z - 10); zoomRef.current = next; return next; })}>

                    <ZoomOut size={16} /><span>Zoom out</span>

                  </button>

                  <span className="zoom-value">{zoom}%</span>

                  <button className="tool-button" disabled={!scan} onClick={() => setZoom((z) => { const next = Math.min(200, z + 10); zoomRef.current = next; return next; })}>

                    <ZoomIn size={16} /><span>Zoom in</span>

                  </button>

                  <span className="toolbar-divider" />

                  <button className="tool-button" disabled={!scan} onClick={() => setRotation((r) => (r + 90) % 360)}>

                    <RotateCcw size={16} /><span>Rotate</span>

                  </button>

                  <button className="tool-button" onClick={() => { zoomRef.current = 100; setZoom(100); setRotation(0); }}>

                    <Maximize2 size={16} /><span>Reset</span>

                  </button>

                </div>

                <div className="image-navigation">

                  <button className="secondary-button" disabled={!scan} onClick={() => changeScan(-1)}>

                    Previous

                  </button>

                  <span>{scan ? `${scanIndex + 1} of ${images.length} images` : "Import images to begin"}</span>

                  <button className="secondary-button" disabled={!scan} onClick={() => changeScan(1)}>

                    Next <ChevronRight size={15} />

                  </button>

                </div>

                <div style={{ display: "flex", gap: 8, padding: "12px 16px", flexWrap: "wrap" }}>

                  <button className="primary-button" onClick={() => fileInputRef.current?.click()}>

                    <Upload size={16} /> Import images

                  </button>

                  {scan && (

                    <button className="secondary-button" onClick={removeCurrentImage}>

                      <Trash2 size={16} /> Remove current

                    </button>

                  )}

                </div>

                {images.length > 0 && (

                  <div style={{ padding: "0 16px 16px" }}>

                    <div style={{ fontSize: 12, marginBottom: 8, opacity: 0.75 }}>

                      IMPORTED IMAGES ({images.length})

                    </div>

                    <div style={{ display: "grid", gap: 6 }}>

                      {images.map((image, index) => (

                        <button

                          key={image.id}

                          className="secondary-button"

                          style={{

                            width: "100%",

                            justifyContent: "flex-start",

                            outline: index === scanIndex ? "1px solid #43d9a0" : "none",

                            overflow: "hidden",

                          }}

                          onClick={() => {

                            setScanIndex(index);

                            setZoom(100);

                            setRotation(0);

                          }}

                          title={image.name}

                        >

                          <ImageIcon size={15} />

                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>

                            {image.name}

                          </span>

                        </button>

                      ))}

                    </div>

                  </div>

                )}

              </article>

              <article className="panel voice-panel">

                <div className="panel-header">

                  <div className="panel-title">

                    <div className="panel-icon"><Mic size={17} /></div>

                    <div><h2>Voice Command</h2><p>Hands-free interaction · English (India)</p></div>

                  </div>

                  <span className={`badge ${isListening ? "badge-green" : voiceSupported === false ? "badge-muted" : "badge-blue"}`}>

                    {isListening ? "LISTENING" : voiceSupported === false ? "UNAVAILABLE" : "READY"}

                  </span>

                </div>

                <div className="voice-content">

                  <button className={`mic-button ${isListening ? "listening" : ""}`} onClick={toggleVoiceListening} aria-label={isListening ? "Stop voice recognition" : "Start voice recognition"}>

                    <Mic size={21} />

                  </button>

                  <div className="voice-copy">

                    <strong>{isListening ? "Listening for a command" : "Voice recognition"}</strong>

                    <span>{voiceMessage}</span>

                    {lastTranscript && <span className="voice-transcript">Last heard: “{lastTranscript}”</span>}

                  </div>

                  <button className="secondary-button" onClick={toggleVoiceListening}>

                    {isListening ? "Stop listening" : "Start listening"}

                  </button>

                </div>

                <div className="voice-examples">

                  <span>Try saying:</span> “Next scan” · “Previous scan” · “Zoom in 20 percent” · “Zoom out 30 percent” · “Rotate right” · “Rotate left” · “Full screen” · “Exit full screen” · “Reset” · “Use suggestion” · “Stop listening”

                </div>

              </article>

            </div>

            <div className="right-column">

              <article className="panel prediction-panel">

                <div className="panel-header">

                  <div className="panel-title">

                    <div className="panel-icon"><Brain size={17} /></div>

                    <div><h2>Intent Prediction</h2><p>Next-action suggestions</p></div>

                  </div>

                  <span className={`badge ${prediction?.status === "ready" ? "badge-green" : "badge-muted"}`}>

                    {prediction?.status === "ready" ? "SUGGESTION READY" : "LEARNING"}

                  </span>

                </div>

                <div className="prediction-empty">

                  <div className="prediction-orb"><Brain size={22} /></div>

                  {prediction?.status === "ready" && prediction.action ? (

                    <>

                      <strong>Suggested: {prediction.action_label}</strong>

                      <span>{Math.round(prediction.confidence * 100)}% pattern match · {prediction.support} matching transitions from {prediction.observations} observations.</span>

                      <button className="secondary-button prediction-apply" onClick={() => void applyPrediction()}>

                        <Sparkles size={14} /> Use suggestion

                      </button>

                    </>

                  ) : (

                    <>

                      <strong>Learning interaction patterns</strong>

                      <span>{predictionMessage}</span>

                      <span className="prediction-count">{interactionCount} actions observed</span>

                    </>

                  )}

                </div>

              </article>

              <article className="panel activity-panel">

                <div className="panel-header">

                  <div className="panel-title">

                    <div className="panel-icon"><History size={17} /></div>

                    <div><h2>Recent Activity</h2><p>Current session events</p></div>

                  </div>

                  <button className="icon-button" aria-label="Activity options" onClick={() => setShowHelp(true)}>

                    <MoreHorizontal size={18} />

                  </button>

                </div>

                {activity.length === 0 ? (

                  <div className="activity-empty">

                    <Clock3 size={21} />

                    <span>Activity will appear here when gestures are received.</span>

                  </div>

                ) : (

                  <div className="log-list">

                    {activity.map((item) => (

                      <div className="log-row" key={item.id}>

                        <span className="log-time">{item.time}</span>

                        <span className="log-dot" />

                        <span>{item.action}</span>

                      </div>

                    ))}

                  </div>

                )}

              </article>

              <article className="panel logs-panel">

                <div className="panel-header">

                  <div className="panel-title">

                    <div className="panel-icon"><Command size={17} /></div>

                    <div><h2>System Logs</h2><p>Application diagnostics</p></div>

                  </div>

                  <span className={`badge ${connection === "online" ? "badge-green" : "badge-muted"}`}>

                    {connection.toUpperCase()}

                  </span>

                </div>

                <div className="log-list">

                  <div className="log-row"><span className="log-time">API</span><span className="log-dot" /><span>{!API_BASE ? "Standalone local mode; FastAPI is optional" : connection === "online" ? "Backend connection successful" : connection === "offline" ? "Backend connection unavailable" : "Checking backend connection"}</span></div>

                  <div className="log-row"><span className="log-time">GESTURE</span><span className="log-dot muted" /><span>{latestGesture}</span></div>

                  <div className="log-row"><span className="log-time">VOICE</span><span className="log-dot muted" /><span>{backendStatus?.voice_engine ?? "Local browser/native speech recognition"}</span></div>

                </div>

              </article>

              <article className="privacy-card">

                <ShieldCheck size={18} />

                <div><strong>Privacy by design</strong><span>Selected image files are previewed locally in this browser session. This does not upload them to the backend.</span></div>

              </article>

            </div>

          </section>

          <footer className="app-footer">

            <span><span className={`small-status ${!API_BASE || connection === "online" ? "status-green" : "status-muted"}`} /> TouchlessMed · {displayConnectionLabel}</span>

            <span>Development build · Not a clinical diagnostic system</span>

            <span>v0.6.0</span>

          </footer>

        </div>

      </section>

      {showHelp && (

        <div className="modal-backdrop" onClick={() => setShowHelp(false)}>

          <section className="modal" onClick={(event) => event.stopPropagation()}>

            <button className="icon-button modal-close" onClick={() => setShowHelp(false)} aria-label="Close">

              <X size={19} />

            </button>

            <div className="panel-icon modal-icon"><SlidersHorizontal size={21} /></div>

            <h2>TouchlessMed workspace</h2>

            <p>Import image files and use the local MediaPipe camera tracker. Voice command routing and intent prediction are still connected to the development backend during this migration. DICOM medical datasets are not supported by this image importer yet.</p>

            <div className="modal-note"><CheckCircle2 size={17} /><span>Backend: {connection}</span></div>

            <button className="primary-button modal-action" onClick={() => setShowHelp(false)}>Got it</button>

          </section>

        </div>

      )}

    </main>

  );

}

export default App;
