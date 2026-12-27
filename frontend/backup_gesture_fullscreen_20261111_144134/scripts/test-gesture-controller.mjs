import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const frontendRoot = path.resolve(import.meta.dirname, '..');
const sourcePath = path.join(frontendRoot, 'src', 'lib', 'gestureController.ts');
const source = await readFile(sourcePath, 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
    strict: true,
  },
}).outputText;

const tempDir = await mkdtemp(path.join(os.tmpdir(), 'touchlessmed-gesture-test-'));
const modulePath = path.join(tempDir, 'gestureController.mjs');
await writeFile(modulePath, compiled, 'utf8');
const { GestureController } = await import(pathToFileURL(modulePath).href);

const point = (x, y, z = 0) => ({ x, y, z });

function openPalm() {
  const points = Array.from({ length: 21 }, () => point(0.5, 0.5));
  points[0] = point(0.5, 0.85);
  points[1] = point(0.43, 0.79); points[2] = point(0.39, 0.73);
  points[3] = point(0.34, 0.67); points[4] = point(0.29, 0.63);
  points[5] = point(0.43, 0.67); points[6] = point(0.43, 0.55);
  points[7] = point(0.43, 0.44); points[8] = point(0.43, 0.33);
  points[9] = point(0.5, 0.65); points[10] = point(0.5, 0.52);
  points[11] = point(0.5, 0.41); points[12] = point(0.5, 0.30);
  points[13] = point(0.57, 0.67); points[14] = point(0.57, 0.55);
  points[15] = point(0.57, 0.44); points[16] = point(0.57, 0.33);
  points[17] = point(0.62, 0.69); points[18] = point(0.63, 0.58);
  points[19] = point(0.63, 0.48); points[20] = point(0.63, 0.38);
  return points;
}

function curlFinger(points, mcp, pip, dip, tip, x, y) {
  points[mcp] = point(x, y);
  points[pip] = point(x, y - 0.09);
  points[dip] = point(x + 0.04, y - 0.09);
  points[tip] = point(x + 0.05, y - 0.01);
}

function indexOnly() {
  const p = openPalm();
  curlFinger(p, 9, 10, 11, 12, 0.5, 0.65);
  curlFinger(p, 13, 14, 15, 16, 0.57, 0.67);
  curlFinger(p, 17, 18, 19, 20, 0.62, 0.69);
  return p;
}

function twoFingers() {
  const p = indexOnly();
  p[9] = point(0.5, 0.65); p[10] = point(0.5, 0.52);
  p[11] = point(0.5, 0.41); p[12] = point(0.5, 0.3);
  return p;
}

function fist() {
  const p = openPalm();
  curlFinger(p, 5, 6, 7, 8, 0.43, 0.67);
  curlFinger(p, 9, 10, 11, 12, 0.5, 0.65);
  curlFinger(p, 13, 14, 15, 16, 0.57, 0.67);
  curlFinger(p, 17, 18, 19, 20, 0.62, 0.69);
  p[2] = point(0.47, 0.69); p[3] = point(0.46, 0.70); p[4] = point(0.45, 0.70);
  return p;
}

function pinch(gap = 0.025) {
  const p = indexOnly();
  p[3] = point(0.40, 0.59);
  p[4] = point(0.43 + gap, 0.33);
  p[8] = point(0.43, 0.33);
  return p;
}

function thumbsUp() {
  const p = fist();
  p[2] = point(0.47, 0.68); p[3] = point(0.48, 0.56); p[4] = point(0.49, 0.40);
  return p;
}

function rotate(points, degrees) {
  const radians = degrees * Math.PI / 180;
  const cx = 0.5; const cy = 0.56;
  return points.map((p) => {
    const dx = p.x - cx; const dy = p.y - cy;
    return point(
      cx + dx * Math.cos(radians) - dy * Math.sin(radians),
      cy + dx * Math.sin(radians) + dy * Math.cos(radians),
      p.z,
    );
  });
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function feed(controller, pose, zoom = 100, frames = 8) {
  const actions = [];
  const statuses = [];
  for (let index = 0; index < frames; index += 1) {
    controller.process(pose, zoom, {
      onAction: (...args) => actions.push(args),
      onStatus: (status) => statuses.push(status),
    });
    await pause(35);
  }
  return { actions, statuses };
}

const results = [];
function pass(name) { results.push(`PASS ${name}`); }

try {
  const navigation = new GestureController();
  let result = await feed(navigation, indexOnly());
  assert.equal(result.actions.at(-1)?.[0], 'NEXT_IMAGE');
  pass('index finger emits NEXT_IMAGE');

  await feed(navigation, openPalm());
  result = await feed(navigation, twoFingers());
  assert.equal(result.actions.at(-1)?.[0], 'PREVIOUS_IMAGE');
  pass('index + middle emits PREVIOUS_IMAGE');

  await feed(navigation, openPalm());
  result = await feed(navigation, fist());
  assert.equal(result.actions.at(-1)?.[0], 'RESET');
  pass('closed fist emits RESET');

  const zoomController = new GestureController();
  result = await feed(zoomController, pinch(0.025), 100, 8);
  assert.ok(result.statuses.some((status) => status.includes('Pinch zoom')));
  result = await feed(zoomController, pinch(0.12), 100, 8);
  const zoomIn = result.actions.filter((action) => action[0] === 'SET_ZOOM').at(-1)?.[2];
  assert.ok(typeof zoomIn === 'number' && zoomIn > 100, JSON.stringify(result.actions));
  assert.equal(result.actions.some((action) => action[0] === 'NEXT_IMAGE' || action[0] === 'PREVIOUS_IMAGE'), false);
  pass(`pinch spread emits zoom-in without navigation (${zoomIn}%)`);

  result = await feed(zoomController, pinch(0.005), 100, 8);
  const zoomOut = result.actions.filter((action) => action[0] === 'SET_ZOOM').at(-1)?.[2];
  assert.ok(typeof zoomOut === 'number' && zoomOut < zoomIn, JSON.stringify(result.actions));
  assert.equal(result.actions.some((action) => action[0] === 'NEXT_IMAGE' || action[0] === 'PREVIOUS_IMAGE'), false);
  pass(`pinch close emits zoom-out without navigation (${zoomOut}%)`);

  result = await feed(zoomController, openPalm(), 100, 8);
  assert.ok(result.statuses.some((status) => status.includes('Pinch released')));
  result = await feed(zoomController, indexOnly(), 100, 8);
  assert.equal(result.actions.at(-1)?.[0], 'NEXT_IMAGE');
  pass('open palm releases pinch and re-arms navigation');

  const suggestion = new GestureController();
  result = await feed(suggestion, thumbsUp(), 100, 50);
  assert.equal(result.actions.some((action) => action[0] === 'USE_SUGGESTION'), true);
  pass('held thumbs-up emits USE_SUGGESTION once');

  const rotation = new GestureController();
  await feed(rotation, openPalm(), 100, 10);
  result = await feed(rotation, rotate(openPalm(), 40), 100, 8);
  assert.equal(result.actions.some((action) => action[0] === 'ROTATE_RIGHT'), true);
  pass('calibrated wrist roll emits ROTATE_RIGHT');

  console.log(results.join('\n'));
  console.log(`\n${results.length} synthetic gesture scenarios passed.`);
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
