# TouchlessMed — Complete Cross-Platform Project

**Project:** AI-Powered Touchless Interaction System for Sterile Medical Environment  
**Project year:** 2026–2027  
**Status:** Development prototype; not a clinically validated medical device.

This archive consolidates the React interface, local camera/MediaPipe pipeline, gesture controller, local voice control, on-device interaction-history predictor, optional FastAPI backend, and Capacitor Android setup.

## What is included

- The existing TouchlessMed dashboard and medical image viewer UI.
- Local camera capture and on-device MediaPipe hand-landmark detection.
- Gesture actions: next image, previous image, pinch zoom, fist reset, wrist-tilt rotation, and held thumbs-up suggestion approval.
- Voice commands on desktop browsers using Web Speech recognition; Android uses the native Capacitor speech-recognition plugin.
- Spoken zoom deltas such as `zoom in 20 percent`, `zoom out 30 percent`, `zoom in forty`, and `zoom out fifty`. Default steps are +20 and -10 when no amount is provided. Zoom is clamped to 50%–200%.
- Local interaction-history prediction. Only action codes are stored in browser/app local storage; images, audio, transcripts, and patient information are not stored by the predictor.
- FastAPI backend for optional desktop/API status and interaction-history mirroring. The local camera, viewer controls, voice command parser, and prediction do not require the backend to run.
- Capacitor Android configuration and a PowerShell script to generate/sync the native Android project on the target Windows machine.

## Important architecture note

The app is **local-first**. MediaPipe camera processing, viewer actions, voice command parsing, and interaction-history prediction run in the React app. The Python FastAPI service is optional and mirrors actions/persists server-side history when configured. Do not launch `backend/hand_detection.py` while the React local camera is active; both would compete for the same webcam. That Python detector is retained as a legacy/reference implementation.

The ZIP contains the Capacitor configuration and an Android setup script, but not a generated `frontend/android` Gradle project. The original source files provided for this consolidation did not include the previously generated Android folder, and a Gradle project must be generated and synced against the installed Capacitor plugins on the target machine. Run `frontend/setup-android.ps1` once on Windows after installing Android Studio/SDK; it creates the native Android project, adds camera/microphone permissions, and runs `npx cap sync android`.

## Requirements

### Windows laptop

- Node.js 22.12+ (Node 24 is also suitable)
- npm
- Python 3.12 (only needed for the optional FastAPI backend)
- Chrome or Edge for browser speech recognition and secure camera access

### Android

- Android Studio
- Android SDK / Build Tools installed through Android Studio
- JDK 21 (the setup previously used JBR 21)
- Android device with camera and microphone permissions

## First-time setup — laptop

1. Extract the ZIP to a normal writable folder, for example `C:\Users\<you>\Projects\TouchlessMed_Complete_Project`.
2. Open a terminal in `frontend` and run:

   ```powershell
   npm install
   npm run build
   npm run test:gestures
   ```

   The install script copies MediaPipe's WASM runtime from `node_modules` into `frontend/public/mediapipe/wasm`. The hand-landmarker model is already in `frontend/public/models/`.
3. Start the app:

   ```powershell
   npm run dev
   ```

4. Open the Vite URL shown (normally `http://localhost:5173`), click **Start camera**, allow camera permission, and import two or more PNG/JPG/WebP sample images.
5. Enable voice recognition from the microphone control. Chrome/Edge may require internet access or an available speech service for the browser's Web Speech API.

### Optional FastAPI backend

Run `SETUP_BACKEND.bat` once, or from `backend` (the API server installs only FastAPI/Uvicorn):

```powershell
py -3.12 -m venv .venv
.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
```

Then launch `START_BACKEND.bat` or run:

```powershell
python -m uvicorn main:app --host 127.0.0.1 --port 8000
```

The frontend defaults to local-only operation. To enable optional FastAPI mirroring, copy `frontend/.env.example` to `frontend/.env.local`, uncomment/set `VITE_API_BASE=http://127.0.0.1:8000`, then restart Vite. The local camera, gestures, voice command parser, and predictor do not require the backend. The legacy Python webcam detector has extra packages in `backend/requirements-legacy-gesture.txt`; it is retained for reference and should not be launched while the React local camera is using the same webcam.

## First-time setup — Android APK

1. Open a PowerShell terminal in `frontend`.
2. Run the Android setup script:

   ```powershell
   Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
   .\setup-android.ps1
   ```

3. Open Android Studio:

   ```powershell
   npx cap open android
   ```

4. Wait for Gradle sync, connect the Samsung phone with USB debugging enabled, select it as the run device, and press **Run**.
5. Grant camera and microphone permissions when Android asks.

For future source changes, rebuild and sync:

```powershell
npm run build
npx cap sync android
```

The Android app is standalone for local camera/gesture/viewer/local prediction operation. The native speech plugin uses the Android speech-recognition service installed on the device; recognition availability and offline language-pack support depend on that device's Android speech service.

## Gestures

| Input | Viewer action |
|---|---|
| Index finger | Next image |
| Index + middle fingers | Previous image |
| Thumb-index pinch | Continuous zoom; move apart to zoom in, closer to zoom out |
| Closed fist | Reset zoom and rotation |
| Wrist tilt clockwise / counter-clockwise | Rotate right / left by 90 degrees; open-palm hold calibrates neutral wrist position |
| Thumbs up held for 1.5 seconds | Approve the currently available intent suggestion |

One-shot gestures use stability filtering and a re-arm pose. After a one-shot gesture or pinch release, briefly show an open palm before performing another action. The classifier uses normalized image landmarks consistently; do not mix MediaPipe world landmarks with normalized image landmarks.

## Voice commands

- `Next scan`
- `Previous scan` / `Previous image` / `Go back`
- `Zoom in 20 percent` / `Zoom in forty`
- `Zoom out 30 percent` / `Zoom out fifty`
- `Rotate right`
- `Rotate left`
- `Reset`
- `Full screen`
- `Exit full screen`
- `Use suggestion` / `Apply suggestion` / `Accept suggestion`
- `Stop listening`

## Intent prediction

The predictor stores a bounded sequence of action codes in local storage. It only displays a suggestion after repeated next-action transitions meet its support/confidence threshold. A prediction is never applied automatically; the user must click **Use suggestion**, say `Use suggestion`, or hold thumbs-up for 1.5 seconds.

The optional FastAPI backend also stores action-code history in `backend/interaction_history.json` when connected. Do not put medical images or patient data into this prototype.

## Supported image formats / limitations

- PNG, JPG/JPEG, WebP files are supported by the current viewer.
- DICOM/PACS datasets are **not** implemented in this file importer.
- This is a development prototype, not a clinical diagnostic system and not validated for real sterile-room/clinical deployment.
- Gesture performance depends on hand visibility, camera angle, distance, lighting, and the device's camera frame rate. Test and tune thresholds with the actual device before any demonstration; no heuristic landmark classifier can guarantee perfect recognition in every environment.

## Project layout

```text
TouchlessMed_Complete_Project/
  backend/
    main.py
    hand_detection.py              # legacy/reference Python camera detector
    hand_landmarker.task
    requirements.txt
  frontend/
    src/
      App.tsx
      index.css
      lib/
        handTracker.ts
        gestureController.ts
        intentPredictor.ts
    public/
      models/hand_landmarker.task
    scripts/copy-mediapipe-assets.mjs
    setup-android.ps1
    capacitor.config.ts
    package.json
  START_FRONTEND.bat
  START_BACKEND.bat
  SETUP_BACKEND.bat
```

## Recovery

The installer script from the earlier release created a timestamped backup inside `frontend/backup_before_stable_gesture_*`. Keep that folder until you have verified this new project on both laptop and Android.

## Validation performed for this archive

- TypeScript project check (`tsc -b`): passed in the packaging environment.
- Gesture-controller synthetic scenarios: 8 passed (index, two-finger navigation, fist reset, pinch zoom in/out without navigation, pinch release/re-arm, held thumbs-up, and wrist rotation). Run them with `npm run test:gestures`.
- FastAPI smoke checks: `/`, `/api/status`, `/api/prediction/next`, and the voice-command endpoint returned successful responses for next/previous, zoom amounts, rotation, reset, and fullscreen commands.
- Python source syntax compilation: passed.
- A full Vite bundle and Android Gradle build were not verified in this packaging environment. Install dependencies and run the build on the target Windows PC; the Android Gradle project is generated by the setup script.
- Synthetic gesture tests do not certify accuracy on a physical webcam. Camera angle, distance, lighting, hand visibility and device frame rate still require live testing and, if needed, threshold calibration.
