import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as api from '../extension/vendor/framegen/src/engine.js';
import init, { version } from '../extension/vendor/framegen/engine/flyhigh_web.js';
import '../extension/src/shared/settings.js';
import '../extension/src/content/gpu.js';
import '../extension/src/content/framegen.js';
import '../extension/src/content/frame-scheduler.js';
import '../extension/src/content/budget-guard.js';
import '../extension/src/content/interp-controller.js';

const Backend = FSRX.framegen.backendClass(api);

function backend(name) {
  const engine = { device: () => ({}), info: () => ({}) };
  const host = new Backend({}, { ReadbackNudge: class {} }, engine, {}, name);
  host.precompile = async () => {};
  host.loaded = [];
  host.loadModel = async id => host.loaded.push(id);
  return host;
}

test('the bundled FlyHigh bindings and WASM agree on the engine version', async () => {
  const path = new URL('../extension/vendor/framegen/engine/flyhigh_web_bg.wasm', import.meta.url);
  await init({ module_or_path: await readFile(path) });
  assert.equal(version(), '0.25.0');
});

test('integrated graphics load only FG2s, including portrait footage', async () => {
  const host = backend('Intel Iris Xe');
  const spec = await host.specFor(1080, 1920, false);
  assert.deepEqual(host.loaded, ['fg2s']);
  assert.deepEqual(host.sessionOptions(spec).internal, [480, 848]);
  assert.equal(host.sessionOptions(spec).staticProtection, true);
  assert.equal(host.streamOptions(spec).outputs, 1);
});

test('a discrete GPU can settle on FG2s and reuse that choice for one day', async () => {
  const host = backend('Intel Arc A770');
  const spec = await host.specFor(1920, 1080, false);
  assert.deepEqual(host.loaded, ['fg2', 'fg2s']);
  assert.equal(host.sessionOptions(spec).preciseMotion, 'auto');
  assert.equal(host.sessionOptions(spec).crosswind, true);
  assert.equal(host.sessionOptions(spec).vernier, true);
  host.remember(spec, { model_index: 1, internal_height: 480, precise_motion: false });
  assert.equal(spec.model, 'fg2s');
  const next = await host.specFor(1920, 1080, false);
  assert.deepEqual(next.models, ['fg2s']);
  assert.equal(host.sessionOptions(next).preciseMotion, false);
  assert.deepEqual((await host.specFor(1280, 720, false)).models, ['fg2', 'fg2s']);
  api.stageStore.cache[host.stageKey(spec)].at = 0;
  assert.deepEqual((await host.specFor(1920, 1080, false)).models, ['fg2', 'fg2s']);
});

test('small frames skip the ladder but can still switch models under load', async () => {
  const host = backend('NVIDIA');
  assert.deepEqual((await host.specFor(640, 360, false)).models, ['fg2']);
  assert.deepEqual((await host.specFor(640, 360, true)).models, ['fg2s']);
});

function schedulerFor(interval, animationMode = true, skipDuplicates = false) {
  const scheduler = new FSRX.FrameScheduler({ release() {} });
  scheduler.animationMode = animationMode;
  scheduler.skipDuplicates = skipDuplicates;
  for (let i = 0; i <= 12; i++) {
    const now = 100 + i * interval;
    scheduler.noteTick(now);
    scheduler.noteTick(now + interval / 4);
    scheduler.noteTick(now + interval / 2);
    scheduler.noteTick(now + 3 * interval / 4);
    scheduler.pushFrame({ media: i * interval / 1000, arrival: now, presented: i, cls: 'motion' }, 1);
    scheduler.tick(now);
  }
  scheduler.reset();
  scheduler.frames.push({ media: 0, arrival: 0, presented: 1, cls: 'hold' },
    { media: interval / 1000, arrival: interval, presented: 2, cls: 'motion' });
  scheduler.nextX = scheduler.periodS / 2;
  return scheduler;
}

test('animation protects the transition after a held drawing only for slow sources', () => {
  for (const [ms, animationMode, expectMid] of [[40, true, false], [40, false, true], [1000 / 60, true, true]]) {
    const s = schedulerFor(ms, animationMode);
    const action = s.tick(s.dueTime(s.nextX));
    assert.equal(action?.kind === 'mid', expectMid);
  }
});

test('switching from 60 to 24 fps updates pacing and confirms held drawings after eight intervals', () => {
  const s = schedulerFor(1000 / 60);
  s.reset();
  for (let i = 0; i <= 8; i++) {
    s.pushFrame({ media: i / 24, arrival: i * 1000 / 24, presented: i, cls: 'motion' }, 1);
    assert.equal(s.slowSource, i === 8);
  }
  assert.equal(Math.round(s.sourceFps), 24);
  assert.equal(s.canInterpolate, true);
});

test('duplicate suppression alone saves a whole run and still interpolates the next change', () => {
  const s = schedulerFor(40, false, true);
  s.frames[0].cls = 'dup';
  assert.equal(s.tick(s.dueTime(s.nextX)).kind, 'mid');
  s.reset();
  s.frames.push(...[0, 1, 2, 3].map(i => ({
    media: i * 0.04, arrival: i * 40, presented: i, cls: i ? 'dup' : 'motion',
  })));
  s.nextX = 0;
  assert.equal(s.tick(s.dueTime(0)).kind, 'real');
  const held = s.heldSlots;
  for (let i = 0; i < 6; i++) assert.equal(s.tick(s.dueTime(s.nextX)), null);
  assert.equal(s.heldSlots - held, 6);
});

test('a cut always suppresses the mid, even with both switches off', () => {
  const s = schedulerFor(40, false);
  s.frames[1].cls = 'cut';
  assert.equal(s.tick(s.dueTime(s.nextX)), null);
});

test('a sustained overload retries FG2s with a fresh budget before blocking ×2', () => {
  const controller = Object.create(FSRX.InterpolationController.prototype);
  const gpu = { hasTimestamps: true };
  const interpolator = {
    srcW: 1280, srcH: 720, model: 'fg2',
    setSourceSize(w, h, light) {
      assert.deepEqual([w, h, light], [1280, 720, true]);
      this.model = 'fg2s';
    },
    destroy() { this.destroyed = true; },
  };
  Object.assign(controller, { gpu, interpolator, state: 'active', guard: new FSRX.BudgetGuard(gpu),
    scheduler: schedulerFor(40), onStateChange() {} });
  const upscale = { samples: 20, ms: 14 };
  function overload(start) {
    for (let i = 0; i < 12; i++) {
      controller.guard.addInterp('prep', 12);
      controller.guard.addInterp('run', 3);
    }
    assert.equal(controller.checkBudget(start, upscale), false);
    return controller.checkBudget(start + 2100, upscale);
  }
  assert.equal(overload(100), false);
  assert.equal(controller.state, 'loading');
  assert.equal(controller.guard.prep.samples, 0);
  controller.scheduler = schedulerFor(40);
  controller.state = 'active';
  assert.equal(overload(3000), true);
  assert.equal(controller.state, 'blocked');
  assert.equal(interpolator.destroyed, true);
});
