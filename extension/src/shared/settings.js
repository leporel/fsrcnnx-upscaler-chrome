// Shared constants, presets and settings resolution.
// Loaded as a classic script by the popup, the service worker (importScripts)
// and the content scripts, so everything hangs off a single namespace.
(() => {
  const FSRX = (globalThis.FSRX ??= {});

  FSRX.MESSAGES = Object.freeze({
    PICKER_START: 'fsrx:picker-start',
    PICKER_STOP: 'fsrx:picker-stop',
    PICKER_DONE: 'fsrx:picker-done',
    PICKER_CANCEL: 'fsrx:picker-cancel',
    AUTO_START: 'fsrx:auto-start',
    SHADER_GET: 'fsrx:shader-get',
    SESSION_GET: 'fsrx:session-get',
    SESSION_DETACH: 'fsrx:session-detach',
    SESSION_STATE: 'fsrx:session-state',
    AUTO_CLAIM: 'fsrx:auto-claim',
  });

  // Chrome rejects sendMessage with these when no listener replies, which is
  // expected for broadcasts and for frames without a session.
  const EXPECTED_NO_RECEIVER = ['Receiving end does not exist', 'message port closed'];

  FSRX.isExpectedNoReceiver = (err) =>
    EXPECTED_NO_RECEIVER.some((text) => String(err?.message).includes(text));

  FSRX.errorMessage = (err) => err?.message || String(err);

  FSRX.formatSize = (w, h) => `${w}×${h}`;

  const formatFps = (fps) => String(Math.round(fps * 10) / 10);

  /**
   * Frame generation status shared by the HUD and the popup, e.g.
   * "×2 24 → 48 fps", or the state note; '' when there is nothing to say.
   * @param {{interpolating: boolean, sourceFps: number, model: string|null, dedup: boolean, note: string} | null} status
   */
  FSRX.formatFrameGen = (status) => {
    if (!status) return '';
    if (status.interpolating && status.sourceFps > 0) {
      const fps = `${formatFps(status.sourceFps)} → ${formatFps(status.sourceFps * 2)} fps`;
      const model = status.model === 'fg2s' ? ' · FG2s' : status.model === 'fg2' ? ' · FG2' : '';
      return `×2 ${fps}${model}${status.dedup ? ' · повторы пропускаются' : ''}`;
    }
    return status.note;
  };

  /**
   * Sends a message to the service worker; the worker reports failures as
   * {error}, which is turned back into a rejection here.
   */
  FSRX.sendToWorker = async (message) => {
    const response = await chrome.runtime.sendMessage(message);
    if (response?.error) throw new Error(response.error);
    return response;
  };

  /** Random hex id; crypto.randomUUID is unavailable on insecure (http) pages. */
  FSRX.randomToken = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

  function websrModel(label, cost, weightKB) {
    const [group, name] = label.split('/');
    const file = group === 'anime4k' ? name + '-an.json' : name + '.bin';
    return { [label]: Object.freeze({ label, file, family: 'websr', cost, weightKB }) };
  }

  FSRX.MODELS = Object.freeze({
    'fsrcnnx-8': Object.freeze({
      label: 'FSRCNNX 8',
      file: 'FSRCNNX_x2_8-0-4-1.glsl',
      cost: 'лёгкая',
    }),
    'fsrcnnx-16': Object.freeze({
      label: 'FSRCNNX 16',
      file: 'FSRCNNX_x2_16-0-4-1.glsl',
      cost: 'средняя',
    }),
    'fsrcnnx-16-anime': Object.freeze({
      label: 'FSRCNNX 16 Аниме',
      file: 'FSRCNNX_x2_16-0-4-1_anime_enhance.glsl',
      cost: 'средняя',
    }),
    'liveactionsr-balanced': Object.freeze({
      label: 'LiveActionSR Balanced',
      file: 'balanced.json',
      family: 'liveactionsr',
      cost: 'тяжёлая',
    }),
    'liveactionsr-quality': Object.freeze({
      label: 'LiveActionSR Quality',
      file: 'quality.json',
      family: 'liveactionsr',
      cost: 'очень тяжёлая',
    }),
    ...websrModel('websr/cnn-xs', 'средняя', 6),
    ...websrModel('websr/cnn-s', 'тяжёлая', 35),
    ...websrModel('websr/cnn-m', 'очень тяжёлая', 125),
    ...websrModel('anime4k/cnn-2x-m', 'лёгкая', 35),
    ...websrModel('anime4k/cnn-2x-l', 'средняя', 114),
  });

  const isModelId = (id) => typeof id === 'string' && Object.hasOwn(FSRX.MODELS, id);

  /** Resolve a registered model to its bundled source, never to a caller-supplied path. */
  FSRX.modelPath = (id) => {
    if (!isModelId(id)) throw new Error('Неизвестная модель');
    const model = FSRX.MODELS[id];
    return model.family ? `vendor/${model.family}/${model.file}` : `shaders/${model.file}`;
  };

  FSRX.SCALERS = Object.freeze({
    'catmull-rom': 'Catmull-Rom (чётче)',
    bilinear: 'Билинейное (быстрее)',
  });

  FSRX.PRESETS = Object.freeze({
    default: Object.freeze({
      label: 'Обычный',
      hint: 'Быстрый вариант для любого видео',
      model: 'fsrcnnx-8',
      skipDuplicates: false,
      animationMode: false,
      sharpness: 0,
      antiring: 0.5,
      grainRecovery: 0,
      filmGrain: 0,
      scaler: 'catmull-rom',
    }),
    anime: Object.freeze({
      label: 'Аниме',
      hint: 'Модель для рисованной графики, чёткие контуры',
      model: 'fsrcnnx-16-anime',
      skipDuplicates: false,
      animationMode: true,
      sharpness: 0,
      // The "enhance" model draws dark outlines around line art; strong
      // anti-ringing tames them, short of full clamping, which also flattens
      // some of the line contrast the model adds.
      antiring: 0.6,
      grainRecovery: 0,
      filmGrain: 0,
      scaler: 'catmull-rom',
    }),
    films: Object.freeze({
      label: 'Фильмы',
      hint: 'Тяжелее, естественная картинка, сохраняет зерно',
      model: 'fsrcnnx-16',
      skipDuplicates: false,
      animationMode: false,
      sharpness: 0,
      antiring: 0.3,
      grainRecovery: 0,
      filmGrain: 0,
      scaler: 'catmull-rom',
    }),
  });

  FSRX.CUSTOM_PRESET = 'custom';
  const IMAGE_FIELDS = ['model', 'sharpness', 'antiring', 'grainRecovery', 'filmGrain', 'scaler'];
  const PRESET_FIELDS = [...IMAGE_FIELDS, 'skipDuplicates', 'animationMode'];
  const presetValues = (settings) => Object.fromEntries(PRESET_FIELDS.map((field) => [field, settings[field]]));

  /** Format normalized tuning values consistently in the popup and preview. */
  FSRX.formatTuning = (field, value) => field === 'grainRecovery' || field === 'filmGrain'
    ? Math.round(value * 100) + '%'
    : value.toFixed(2);

  FSRX.DEFAULT_SETTINGS = Object.freeze({
    preset: 'default',
    ...presetValues(FSRX.PRESETS.default),
    compare: false,
    // Keeps the HUD on screen permanently.
    showHud: false,
    // Upscaling is independent of frame generation, so either can run alone.
    upscale: true,
    frameGen: false,
  });

  // Slider granularity (0.05); dividing by an integer keeps values exact
  // (0.15, not 0.15000000000000002) so presets still match after rounding.
  const SLIDER_STEPS_PER_UNIT = 20;

  /** Clamps an untrusted value to a 0..1 slider step, or returns the fallback. */
  function unitSlider(value, fallback) {
    if (typeof value !== 'number' && typeof value !== 'string') return fallback;
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.round(Math.min(1, Math.max(0, num)) * SLIDER_STEPS_PER_UNIT) / SLIDER_STEPS_PER_UNIT;
  }

  /** Checks all preset controls, ignoring the independent feature switches. */
  FSRX.matchesPreset = (settings, preset) => PRESET_FIELDS.every((field) => preset[field] === settings[field]);

  /** Returns the preset id whose values match the settings, or 'custom'. */
  FSRX.matchPreset = (settings) => {
    const found = Object.entries(FSRX.PRESETS).find(([, preset]) => FSRX.matchesPreset(settings, preset));
    return found ? found[0] : FSRX.CUSTOM_PRESET;
  };

  /** Coerces untrusted stored data into a valid settings object. */
  FSRX.sanitizeSettings = (raw) => {
    const src = raw && typeof raw === 'object' ? raw : {};
    const defaults = FSRX.DEFAULT_SETTINGS;
    const settings = {
      model: isModelId(src.model) ? src.model : defaults.model,
      scaler: typeof src.scaler === 'string' && Object.hasOwn(FSRX.SCALERS, src.scaler) ? src.scaler : defaults.scaler,
      sharpness: unitSlider(src.sharpness, defaults.sharpness),
      antiring: unitSlider(src.antiring, defaults.antiring),
      grainRecovery: unitSlider(src.grainRecovery, defaults.grainRecovery),
      filmGrain: unitSlider(src.filmGrain, defaults.filmGrain),
      compare: src.compare === true,
      showHud: src.showHud === true,
      upscale: src.upscale !== false,
      frameGen: src.frameGen === true,
      skipDuplicates: src.skipDuplicates === true,
      animationMode: src.animationMode === true,
    };
    // Older global, site and named snapshots have no animation flag. Match
    // the actual Anime controls instead of trusting a stale stored preset ID.
    if (!Object.hasOwn(src, 'animationMode') && IMAGE_FIELDS.every(key => settings[key] === FSRX.PRESETS.anime[key])) {
      settings.animationMode = FSRX.PRESETS.anime.animationMode;
    }
    settings.preset = FSRX.matchPreset(settings);
    return settings;
  };

  /** Copies only preset controls into the active settings. */
  FSRX.applyPresetValues = (settings, preset) => FSRX.sanitizeSettings({ ...settings, ...presetValues(preset) });

  /** Applies a built-in preset's values on top of existing settings. */
  FSRX.applyPreset = (settings, presetId) => {
    if (!Object.hasOwn(FSRX.PRESETS, presetId)) return settings;
    return FSRX.applyPresetValues(settings, FSRX.PRESETS[presetId]);
  };

  // The popup owns the library. Editing it must not trigger live sessions.
  FSRX.SAVED_PRESETS_KEY = 'savedPresets';
  FSRX.PRESET_NAME_LIMIT = 48;

  /** Returns named snapshots with unique names and validated preset controls. */
  FSRX.sanitizeSavedPresets = (raw) => {
    if (!Array.isArray(raw)) return [];
    const presets = new Map();
    for (const entry of raw) {
      const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
      if (!name || name.length > FSRX.PRESET_NAME_LIMIT || !isModelId(entry.values?.model)) continue;
      const values = presetValues(FSRX.sanitizeSettings(entry.values));
      presets.set(name, { name, values });
    }
    return [...presets.values()];
  };

  /**
   * Site key used to remember per-site state. Only http(s) pages are supported.
   * @param {string | undefined} url
   * @returns {string | null}
   */
  FSRX.siteKeyFromUrl = (url) => {
    if (!url) return null;
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.hostname : null;
    } catch {
      return null;
    }
  };

  const STORE_KEYS = ['globalEnabled', 'settings', 'sites'];
  FSRX.STORE_KEYS = STORE_KEYS;

  /** Reads the whole persisted store with defaults applied. */
  FSRX.loadStore = async () => {
    const raw = await chrome.storage.local.get(STORE_KEYS);
    return {
      globalEnabled: raw.globalEnabled !== false,
      settings: FSRX.sanitizeSettings(raw.settings),
      sites: raw.sites && typeof raw.sites === 'object' ? raw.sites : {},
    };
  };

  /**
   * Resolves the effective configuration for a site.
   * Site profile: { enabled?: boolean, autoStart?: boolean, settings?: object }.
   * Sites are opt-in: only an explicitly enabled site runs. A site without its
   * own settings follows the shared ones live, so editing them affects it too.
   */
  FSRX.resolveConfig = (store, siteKey) => {
    const site = (siteKey && Object.hasOwn(store.sites, siteKey) && store.sites[siteKey]) || {};
    const ownSettings = Boolean(site.settings);
    const siteEnabled = site.enabled === true;
    return {
      globalEnabled: store.globalEnabled,
      siteEnabled,
      enabled: store.globalEnabled && siteEnabled,
      autoStart: site.autoStart === true,
      ownSettings,
      settings: ownSettings ? FSRX.sanitizeSettings(site.settings) : store.settings,
    };
  };
})();
