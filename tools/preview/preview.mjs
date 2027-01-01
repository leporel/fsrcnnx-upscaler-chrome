import { Panel } from './panel.mjs';

const byId = id => document.getElementById(id);
const video = document.querySelector('video');
const file = byId('file');
const status = byId('status');
const stage = byId('stage');
const slider = byId('split');
const timeline = byId('seek');
const target = byId('target');
const a = new Panel('A', 'anime', invalidate, fail);
const b = new Panel('B', 'art32', invalidate, fail);
const still = document.createElement('canvas');
let media;
let url;
let useCanvasUpload = false;
let split = 0.5;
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

function move(event) {
  if (!stage.hasPointerCapture(event.pointerId)) return;
  const rect = stage.getBoundingClientRect();
  if (rect.width) setSplit((event.clientX - rect.left) / rect.width);
}

stage.onpointerdown = event => {
  if (!event.isPrimary || event.button !== 0) return;
  stage.setPointerCapture(event.pointerId);
  slider.focus({ preventScroll: true });
  move(event);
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

async function draw() {
  const { videoWidth: srcW, videoHeight: srcH } = media;
  const output = { w: srcW * 2, h: srcH * 2 };
  if (Math.max(output.w, output.h) > a.renderer.maxTextureSize) throw new Error('Source exceeds the GPU texture limit');
  const gan = activeRGB('gan');
  const texture = uploadFrame(srcW, srcH, gan);
  const current = url;
  const queue = a.renderer.device.queue;
  // Without hardware timestamps, isolate each wall-clock measurement so
  // neither B nor either RGB stage inherits work queued by the other side.
  const wall = !a.renderer.timer.usesTimestamps;
  if (wall) await queue.onSubmittedWorkDone();
  if (gan) {
    const bitmap = await createImageBitmap(still);
    try {
      await gan.run(bitmap);
      if (wall) await queue.onSubmittedWorkDone();
    } finally {
      bitmap.close();
    }
    if (url !== current) return;
  }
  const anime = activeRGB('anime4k');
  if (anime) {
    anime.run(texture);
    if (wall) await queue.onSubmittedWorkDone();
  }
  const frame = { srcW, srcH };
  a.render(a.rgb?.output ?? texture, frame, output);
  if (wall) await queue.onSubmittedWorkDone();
  b.render(b.rgb?.output ?? texture, frame, output);
  if (stage.hidden || stage.style.getPropertyValue('--ratio') !== String(srcW / srcH)) {
    stage.style.setProperty('--ratio', srcW / srcH);
    stage.hidden = false;
  }
  const size = `${srcW} × ${srcH} → ${output.w} × ${output.h}`;
  if (status.textContent !== size) status.textContent = size;
  status.classList.remove('error');
}

function activeRGB(id) {
  if (a.active === id) return a.rgb;
  if (b.active === id) return b.rgb;
  return null;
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
      const previous = new Set([a.rgb, b.rgb]);
      await Promise.all([a.prepare(), b.prepare()]);
      FSRX.lumaCNN.trimScratch(a.renderer.scratch, [a.model, b.model]);
      for (const model of previous) {
        if (model && model !== a.rgb && model !== b.rgb) model.release();
      }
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

function onVideoFrame() {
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
video.onseeked = invalidate;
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
  warmup = true;
  a.resetTime();
  b.resetTime();
  useCanvasUpload = false;
  stage.hidden = true;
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
  image.src = current ?? '../test.png';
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

try {
  await Promise.all([a.renderer.init(), b.renderer.init()]);
  enable(true);
  await openMedia();
} catch (error) {
  fail(error);
}
