import { Panel } from './panel.mjs';

const byId = id => document.getElementById(id);
const video = document.querySelector('video');
const file = byId('file');
const status = byId('status');
const stage = byId('stage');
const slider = byId('split');
const zoom = byId('zoom');
const zoomValue = byId('zoomValue');
const timeline = byId('seek');
const target = byId('target');
const a = new Panel('A', 'anime', invalidate, fail);
const b = new Panel('B', 'art32', invalidate, fail);
const still = document.createElement('canvas');
const activeNetworks = new Set();
const exporting = new URLSearchParams(location.search).has('export');
let media;
let mediaTime = 0;
let url;
let useCanvasUpload = false;
let split = 0.5;
let panX = 0;
let panY = 0;
let drag;
let busy = false;
let dirty = false;
let scheduled = 0;
let callback = 0;
let frames = 0;
let since = 0;
let warmup = true;

function showTimes(force) {
  const fps = Number(target.value);
  a.showTime(fps, force);
  b.showTime(fps, force);
}
target.onchange = () => showTimes(true);

function fail(error) {
  video.pause();
  status.classList.add('error');
  status.textContent = error.message;
  console.error(error);
}

function setSplit(value) {
  split = Math.max(0, Math.min(1, value));
  stage.style.setProperty('--split', split * 100 + '%');
  slider.setAttribute('aria-valuenow', String(Math.round(split * 100)));
  const width = stage.clientWidth;
  a.caption.style.visibility = width * split < a.caption.scrollWidth + 26 ? 'hidden' : '';
  b.caption.style.visibility = width * (1 - split) < b.caption.scrollWidth + 26 ? 'hidden' : '';
}

// Pan in source-relative units to keep the same detail centered on resize.
// The CSS transform reuses both rendered frames, including a paused video.
function setView(x, y) {
  const scale = zoom.valueAsNumber;
  const limit = (1 - 1 / scale) / 2;
  panX = Math.max(-limit, Math.min(limit, x));
  panY = Math.max(-limit, Math.min(limit, y));
  stage.style.setProperty('--view', `scale(${scale}) translate(${panX * 100}%, ${panY * 100}%)`);
}

function updateZoom() {
  const zoomed = zoom.valueAsNumber > 1;
  zoomValue.value = zoom.value + '×';
  zoom.setAttribute('aria-valuetext', zoomValue.value);
  stage.classList.toggle('zoomed', zoomed);
  stage.tabIndex = zoomed ? 0 : -1;
  stage.title = zoomed ? 'Drag the image or use arrow keys to pan. Drag the divider to compare.' : '';
  setView(panX, panY);
}

function fit() {
  zoom.value = zoom.min;
  updateZoom();
}

zoom.oninput = updateZoom;
byId('fit').onclick = fit;
stage.onkeydown = event => {
  if (event.target !== stage || zoom.valueAsNumber === 1) return;
  const step = (event.shiftKey ? 0.25 : 0.05) / zoom.valueAsNumber;
  const offsets = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
  if (!Object.hasOwn(offsets, event.key)) return;
  event.preventDefault();
  const [dx, dy] = offsets[event.key];
  setView(panX + dx, panY + dy);
};

function move(event) {
  if (!stage.hasPointerCapture(event.pointerId)) return;
  const rect = stage.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  if (!drag) {
    setSplit((event.clientX - rect.left) / rect.width);
    return;
  }
  const scale = zoom.valueAsNumber;
  setView(drag.panX + (event.clientX - drag.x) / (rect.width * scale),
    drag.panY + (event.clientY - drag.y) / (rect.height * scale));
}

stage.onpointerdown = event => {
  if (!event.isPrimary || event.button !== 0) return;
  stage.setPointerCapture(event.pointerId);
  if (zoom.valueAsNumber > 1 && event.target !== slider) {
    drag = { x: event.clientX, y: event.clientY, panX, panY };
    stage.classList.add('panning');
    stage.focus({ preventScroll: true });
    return;
  }
  slider.focus({ preventScroll: true });
  move(event);
};
stage.onlostpointercapture = () => {
  drag = null;
  stage.classList.remove('panning');
};
stage.onpointermove = stage.onpointerup = move;
slider.onkeydown = event => {
  const step = event.shiftKey ? 0.1 : 0.01;
  const positions = { ArrowLeft: split - step, ArrowRight: split + step, Home: 0, End: 1 };
  if (!Object.hasOwn(positions, event.key)) return;
  event.preventDefault();
  setSplit(positions[event.key]);
};
new ResizeObserver(() => setSplit(split)).observe(stage);

function enable(enabled) {
  for (const id of ['file', 'anime', 'film', 'swap']) byId(id).disabled = !enabled;
  a.controls.disabled = b.controls.disabled = !enabled;
}

function invalidate() {
  if (exporting) return;
  dirty = true;
  if (!busy && !scheduled) scheduled = requestAnimationFrame(render);
}

function uploadFrame(width, height, snapshot) {
  if (!useCanvasUpload && !(snapshot && media === video)) {
    try {
      return a.renderer.uploadVideo(media);
    } catch (error) {
      // Some software-decoded frames lack a GPU backing resource in Chrome.
      if (media !== video || error.name !== 'OperationError') throw error;
      useCanvasUpload = true;
    }
  }
  if (still.width !== width || still.height !== height) {
    still.width = width;
    still.height = height;
  }
  still.videoWidth = width;
  still.videoHeight = height;
  still.getContext('2d', { alpha: false }).drawImage(video, 0, 0);
  return a.renderer.uploadVideo(still);
}

async function draw(capture) {
  const { videoWidth: srcW, videoHeight: srcH } = media;
  const frame = { srcW, srcH, mediaTime };
  const left = outputSize(a, srcW, srcH);
  const right = outputSize(b, srcW, srcH);
  const needsBitmap = a.rgb?.needsBitmap || b.rgb?.needsBitmap;
  const texture = uploadFrame(srcW, srcH, needsBitmap);
  const current = url;
  const queue = a.renderer.device.queue;
  // Without hardware timestamps, isolate each wall-clock measurement so
  // neither B nor either RGB stage inherits work queued by the other side.
  const wall = !a.renderer.timer.usesTimestamps;
  if (wall) await queue.onSubmittedWorkDone();
  const bitmap = needsBitmap ? await createImageBitmap(still) : null;
  try {
    for (const network of activeNetworks) {
      await network.run(network.needsBitmap ? bitmap : texture);
      if (wall) await queue.onSubmittedWorkDone();
    }
  } finally {
    bitmap?.close();
  }
  if (url !== current) return;
  if (capture) {
    b.render(texture, frame, right);
    // Copy before Chrome presents and clears the WebGPU canvas.
    capture(b.canvas);
    return;
  }
  a.render(texture, frame, left);
  if (wall) await queue.onSubmittedWorkDone();
  b.render(texture, frame, right);
  if (stage.hidden || stage.style.getPropertyValue('--ratio') !== String(srcW / srcH)) {
    stage.style.setProperty('--ratio', srcW / srcH);
    stage.hidden = false;
  }
  const sizes = left.w === right.w ? `${left.w} × ${left.h}` : `A ${left.w} × ${left.h} / B ${right.w} × ${right.h}`;
  const size = `${srcW} × ${srcH} → ${sizes}`;
  if (status.textContent !== size) status.textContent = size;
  status.classList.remove('error');
}

function outputSize(panel, width, height) {
  const scale = panel.rgb?.scale ?? 2;
  if (Math.max(width, height) * scale > panel.renderer.maxTextureSize) {
    throw new Error(`${scale}× output exceeds the GPU texture limit on side ${panel.side}`);
  }
  return { w: width * scale, h: height * scale };
}

async function prepareModels() {
  await Promise.all([a.prepare(), b.prepare()]);
  FSRX.lumaCNN.trimScratch(a.renderer.scratch, [a.model, b.model]);
  for (const model of activeNetworks) {
    if (model !== a.rgb && model !== b.rgb) model.release();
  }
  activeNetworks.clear();
  if (a.rgb) activeNetworks.add(a.rgb);
  if (b.rgb) activeNetworks.add(b.rgb);
}

// One upload and one in-flight pair. Under load we skip stale video frames
// instead of letting the GPU queue drift behind the playback position.
async function render() {
  scheduled = 0;
  dirty = false;
  if (!media || (media === video && video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA)) return;
  busy = true;
  const loading = a.active !== a.settings.model || b.active !== b.settings.model;
  try {
    if (loading) {
      enable(false);
      status.textContent = 'Preparing models…';
      await prepareModels();
    }
    const cold = loading || warmup;
    warmup = false;
    const current = url;
    await draw();
    if (loading) setSplit(split);
    await a.renderer.device.queue.onSubmittedWorkDone();
    if (url !== current) return;
    if (cold) {
      // Discard first-use pipeline compilation and allocation costs. Also
      // take a warm sample for a paused clip or a still image.
      a.resetTime();
      b.resetTime();
      a.rgb?.timer.time.reset();
      b.rgb?.timer.time.reset();
      invalidate();
      return;
    }
    showTimes(video.paused);
    if (media === video && !video.paused) updateRate();
  } catch (error) {
    dirty = false;
    fail(error);
  } finally {
    busy = false;
    if (loading) enable(true);
    if (dirty) invalidate();
  }
}

function updateRate() {
  frames++;
  const now = performance.now();
  if (now - since < 1000) return;
  byId('fps').textContent = (frames * 1000 / (now - since)).toFixed(1) + ' A/B fps';
  frames = 0;
  since = now;
}

function onVideoFrame(now, metadata) {
  mediaTime = metadata.mediaTime;
  invalidate();
  if (!video.paused) callback = video.requestVideoFrameCallback(onVideoFrame);
}

function updateTime() {
  timeline.value = video.currentTime;
  byId('time').textContent = video.currentTime.toFixed(2) + ' / ' + video.duration.toFixed(2) + ' s';
}

video.ondurationchange = () => {
  timeline.max = Number.isFinite(video.duration) ? video.duration : 0;
};
video.onloadeddata = () => {
  updateTime();
  invalidate();
};
video.onseeked = () => {
  mediaTime = video.currentTime;
  invalidate();
};
video.ontimeupdate = updateTime;
video.onplay = () => {
  frames = 0;
  since = performance.now();
  byId('play').textContent = 'Pause';
  callback = video.requestVideoFrameCallback(onVideoFrame);
};
video.onpause = () => {
  video.cancelVideoFrameCallback(callback);
  byId('play').textContent = 'Play';
  byId('fps').textContent = '';
  invalidate();
};
video.onerror = () => fail(new Error(video.error?.message || 'Chrome could not decode this video.'));
byId('play').onclick = () => {
  if (video.paused) video.play().catch(fail);
  else video.pause();
};
timeline.oninput = () => { video.currentTime = timeline.valueAsNumber; };
byId('speed').onchange = event => { video.playbackRate = Number(event.target.value); };
byId('sound').onclick = event => {
  video.muted = !video.muted;
  event.target.textContent = video.muted ? 'Unmute' : 'Mute';
};

async function openMedia(blob) {
  video.pause();
  video.removeAttribute('src');
  video.load();
  media = null;
  mediaTime = 0;
  warmup = true;
  a.resetTime();
  b.resetTime();
  useCanvasUpload = false;
  stage.hidden = true;
  fit();
  if (url) URL.revokeObjectURL(url);
  url = blob ? URL.createObjectURL(blob) : null;
  const isVideo = blob && (blob.type.startsWith('video/') || /\.(mkv|mov|mp4|m4v|webm|ogv)$/i.test(blob.name));
  document.querySelector('footer').hidden = !isVideo;
  status.textContent = 'Opening media…';
  if (isVideo) {
    media = video;
    video.src = url;
    video.playbackRate = Number(byId('speed').value);
    return;
  }
  const image = new Image();
  const current = url;
  image.src = current ?? 'preview/test.png';
  try {
    await image.decode();
  } catch (error) {
    if (url !== current) return;
    if (blob) throw error;
    status.textContent = 'Choose a local video or image to compare.';
    return;
  }
  if (url !== current) return;
  still.videoWidth = still.width = image.naturalWidth;
  still.videoHeight = still.height = image.naturalHeight;
  still.getContext('2d', { alpha: false }).drawImage(image, 0, 0);
  media = still;
  invalidate();
}

file.onchange = () => {
  if (file.files.length) openMedia(file.files[0]).catch(fail);
};
function compare(left, right) {
  a.select(left);
  b.select(right);
  invalidate();
}
byId('anime').onclick = () => compare('anime', 'art32');
byId('film').onclick = () => compare('films', 'liveactionsr-quality');
byId('swap').onclick = () => {
  [a.settings, b.settings] = [b.settings, a.settings];
  [a.base, b.base] = [b.base, a.base];
  a.sync();
  b.sync();
  invalidate();
};
byId('toggle').onclick = event => {
  const panels = byId('panels');
  panels.hidden = !panels.hidden;
  event.target.setAttribute('aria-expanded', String(!panels.hidden));
  event.target.textContent = panels.hidden ? 'Show settings' : 'Hide settings';
};

export function comparisonSource() {
  if (!exporting || media !== still) throw new Error(status.textContent);
  const models = Array.from(b.controls.elements.model.options, option => option.value);
  a.select('original');
  b.select('original');
  return { source: still, models: models.filter(id => id !== 'original') };
}

export async function renderComparison(model, capture) {
  b.settings.model = model;
  await prepareModels();
  await draw(capture);
  await a.renderer.device.queue.onSubmittedWorkDone();
  if (status.classList.contains('error')) throw new Error(status.textContent);
}

try {
  await Promise.all([a.renderer.init(), b.renderer.init()]);
  enable(true);
  await openMedia();
} catch (error) {
  fail(error);
}
