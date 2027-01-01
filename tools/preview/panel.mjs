import { decodeWeights } from './weights.mjs';
import { loadRGB } from './rgb.mjs';
import { websrModels } from './websr.mjs';

const networks = {
  art16: { label: 'ArtCNN C4F16', family: 'art', file: 'art16.glsl' },
  art32: { label: 'ArtCNN C4F32', family: 'art', file: 'art.glsl' },
  artDS: { label: 'ArtCNN C4F32 DS', family: 'art', file: 'artDS.glsl' },
  cunny: { label: 'CuNNy 4×32 B', family: 'cunny', file: 'cunny.glsl' },
  anime4k: { label: 'Anime4K CNN UL · RGB', family: 'rgb' },
  ...websrModels,
};
const models = { original: { label: 'Original' }, ...FSRX.MODELS, ...networks };
for (const [id, model] of Object.entries(FSRX.MODELS)) {
  if (model.family === 'websr') models[id] = { ...model, label: `${model.label} (2×, ${model.weightKB} KB)` };
}
const neutral = { sharpness: 0, antiring: 0, grainRecovery: 0, filmGrain: 0, scaler: 'catmull-rom' };
const presets = {
  original: { ...neutral, model: 'original', label: 'Original' },
  ...FSRX.PRESETS,
  ...Object.fromEntries(Object.entries(models).filter(([, entry]) => entry.family).map(([model, entry]) =>
    [model, { ...neutral, model, label: entry.label }])),
};
const cache = new Map();
const scratch = [];
const layout = { crop: { x: 0, y: 0, w: 1, h: 1 } };

async function compile(renderer, id) {
  const { family, file } = models[id];
  if (family === 'rgb') {
    const model = await loadRGB(renderer.device, id);
    model.timer = new FSRX.gpu.GpuTimer(renderer.gpu);
    return model;
  }
  const bundled = Object.hasOwn(FSRX.MODELS, id);
  const response = await fetch(bundled ? '../extension/' + FSRX.modelPath(id) : 'preview/models/' + file);
  if (!response.ok) throw new Error(file + ' unavailable: ' + response.status);
  const source = file.endsWith('.bin') ? await response.arrayBuffer() : await response.text();
  const data = bundled ? FSRX.Renderer.parseModel(id, source) : {
    layers: decodeWeights(family, source),
    zeroPad: family === 'art',
    residual: family === 'art' ? 'none' : 'tanh',
  };
  return renderer.loadModel(id, data);
}

function load(renderer, id) {
  if (id === 'original') return null;
  if (!cache.has(id)) {
    const pending = compile(renderer, id);
    pending.catch(() => cache.delete(id));
    cache.set(id, pending);
  }
  return cache.get(id);
}

function options(select, choices) {
  for (const [id, choice] of Object.entries(choices)) select.add(new Option(choice.label ?? choice, id));
}

/** Each side keeps its own settings, render targets and post-processing state. */
export class Panel {
  constructor(side, initial, changed, fail) {
    this.side = side;
    this.canvas = document.getElementById(side.toLowerCase());
    this.renderer = new FSRX.Renderer(this.canvas, { onFatal: fail, scratch });
    this.caption = document.getElementById(side === 'A' ? 'left' : 'right');
    this.controls = document.querySelector('#panel').content.firstElementChild.cloneNode(true);
    document.querySelector('#panels').append(this.controls);
    this.controls.setAttribute('aria-label', 'Side ' + side);
    this.timing = this.controls.querySelector('.timing');
    this.duration = this.timing.querySelector('.duration');
    this.budget = this.timing.querySelector('.budget');
    this.meter = this.timing.querySelector('meter');
    this.timing.title = 'Smoothed time per frame including upscaling and post-processing. Excludes shared input, decoding and browser presentation.';
    this.controls.querySelector('.badge').textContent = side;
    const fields = this.controls.elements;
    options(fields.preset, presets);
    const custom = new Option('Custom', 'custom');
    custom.disabled = true;
    fields.preset.add(custom);
    options(fields.model, models);
    options(fields.scaler, FSRX.SCALERS);
    this.select(initial);
    fields.preset.onchange = () => { this.select(fields.preset.value); changed(); };
    this.controls.querySelector('button').onclick = () => { this.select(this.base); changed(); };
    this.controls.oninput = ({ target }) => {
      if (target === fields.preset) return;
      const value = target.type === 'range' ? target.valueAsNumber : target.value;
      this.settings = { ...this.settings, [target.name]: value };
      this.sync();
      changed();
    };
  }

  select(id) {
    this.base = id;
    const preset = presets[id];
    this.settings = { model: preset.model };
    for (const key of Object.keys(neutral)) this.settings[key] = preset[key];
    this.sync();
  }

  sync() {
    this.resetTime();
    const fields = this.controls.elements;
    const entries = Object.entries(this.settings);
    fields.preset.value = Object.keys(presets).find(id =>
      entries.every(([key, value]) => presets[id][key] === value)) ?? 'custom';
    for (const [key, value] of entries) {
      const field = fields[key];
      field.value = value;
      if (field.type !== 'range') continue;
      const text = FSRX.formatTuning(key, value);
      field.nextElementSibling.value = text;
      field.setAttribute('aria-valuetext', text);
    }
  }

  resetTime() {
    this.renderer.timer?.time.reset();
    this.duration.textContent = 'Measuring…';
    this.budget.textContent = '';
    this.meter.value = 0;
    this.timing.classList.remove('over');
    this.nextUpdate = 0;
  }

  showTime(fps, force) {
    const timer = this.renderer.timer;
    const now = performance.now();
    if (!timer || (!force && now < this.nextUpdate)) return;
    this.nextUpdate = now + 250;
    // Equal timestamps are discarded by GpuTimer. Never report a missing
    // network measurement as zero, or just its inexpensive final pass.
    const network = this.rgb?.timer ?? timer;
    if (!network.samples) {
      this.duration.textContent = 'No timing sample';
      this.budget.textContent = '';
      this.meter.value = 0;
      this.timing.classList.remove('over');
      return;
    }
    // Both sides may reuse the same RGB prediction. Each would need that
    // full pass when playing alone, so count it once in each side's cost.
    const ms = timer.ms + (this.rgb?.timer.ms ?? 0);
    const limit = 1000 / fps;
    const over = ms > limit;
    const prefix = timer.usesTimestamps ? 'GPU' : 'Wall';
    this.duration.textContent = `${prefix} · ${timer.samples ? '' : '≈'}${ms.toFixed(2)} ms/frame`;
    this.meter.max = limit;
    this.meter.value = Math.min(limit, ms);
    this.timing.classList.toggle('over', over);
    this.budget.textContent = `${Math.abs(limit - ms).toFixed(2)} ms ${over ? 'over' : 'left'} of ${limit.toFixed(2)} ms`;
  }

  async prepare() {
    const id = this.settings.model;
    if (this.active === id) return;
    const model = await load(this.renderer, id);
    this.rgb = models[id].family === 'rgb' ? model : null;
    this.model = this.rgb ? null : model;
    this.active = id;
    this.caption.textContent = this.side + '  ·  ' + models[id].label;
  }

  render(texture, frame, output) {
    if (this.canvas.width !== output.w || this.canvas.height !== output.h) {
      this.canvas.width = output.w;
      this.canvas.height = output.h;
    }
    const input = this.rgb ? { ...frame, enhanced: this.rgb.output } : frame;
    const result = this.renderer.process(texture, output, this.model, this.settings.sharpness, input);
    this.renderer.composite(layout, { ...this.settings, split: -1 });
    if (this.model && (!result.modelApplied || result.lumaW !== output.w || result.lumaH !== output.h)) {
      throw new Error('Expected 2× output on side ' + this.side);
    }
  }
}
