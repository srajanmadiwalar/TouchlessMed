# TouchlessMed frontend

React + TypeScript + Vite + Capacitor. The local camera tracker uses `@mediapipe/tasks-vision`; the install `postinstall` script copies its WASM runtime to `public/mediapipe/wasm`. The hand-landmarker model is bundled in `public/models/hand_landmarker.task`.

## Windows laptop

```powershell
npm install
npm run build
npm run test:gestures
npm run dev
```

Open the Vite URL (normally `http://localhost:5173`) in Chrome or Edge, allow camera permission, import image files, and start the local camera. Browser speech recognition availability depends on the browser and its speech service.

## Android

Install Android Studio, the Android SDK and JDK 21. Then run this PowerShell script from the frontend folder:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\setup-android.ps1
npx cap open android
```

The script installs dependencies, builds the web assets, generates the Capacitor Android project if it is missing, adds camera/microphone permissions, and syncs native plugins/assets. Connect the phone with USB debugging enabled, open the project in Android Studio, and run it on the device.

Android speech recognition uses `@capgo/capacitor-speech-recognition` (Capacitor 8 compatible); the native service must be available on the device.

## Optional FastAPI sync

Local camera, gestures, viewer, voice command parsing and prediction work without FastAPI. To mirror actions to a backend, copy `.env.example` to `.env.local`, set `VITE_API_BASE`, and restart Vite.
