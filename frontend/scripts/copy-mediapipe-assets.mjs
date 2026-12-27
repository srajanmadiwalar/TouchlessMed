import { cp, mkdir, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const frontend = path.resolve(here, '..');
const source = path.join(frontend, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm');
const target = path.join(frontend, 'public', 'mediapipe', 'wasm');

try {
  await access(source);
  await mkdir(target, { recursive: true });
  await cp(source, target, { recursive: true, force: true });
  console.log('TouchlessMed: copied MediaPipe WASM runtime into public/mediapipe/wasm.');
} catch (error) {
  console.error('TouchlessMed: could not copy MediaPipe WASM assets. Check that @mediapipe/tasks-vision installed correctly.');
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
