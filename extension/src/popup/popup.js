// Popup controller. Storage is the single source of truth: the popup writes
// it, and content sessions react through chrome.storage.onChanged.
(() => {
  const {
    MESSAGES, MODELS, PRESETS, SCALERS, CUSTOM_PRESET,
    SAVED_PRESETS_KEY, PRESET_NAME_LIMIT, sanitizeSavedPresets, matchesPreset, applyPresetValues,
    loadStore, resolveConfig, sanitizeSettings, applyPreset, siteKeyFromUrl, STORE_KEYS,
    isExpectedNoReceiver, sendToWorker, errorMessage, formatSize, formatFrameGen,
  } = globalThis.FSRX;

  const STATUS_POLL_MS = 1000;

  const $ = (id) => document.getElementById(id);
  const ui = {
    app: $('app'),
    globalEnabled: $('globalEnabled'),
    statusCard: $('statusCard'),
    statusTitle: $('statusTitle'),
    statusDetail: $('statusDetail'),
    detach: $('detach'),
    pick: $('pick'),
    siteCard: $('siteCard'),
    siteName: $('siteName'),
    siteEnabled: $('siteEnabled'),
    siteAutoStart: $('siteAutoStart'),
    siteOwnSettings: $('siteOwnSettings'),
    scope: $('scope'),
    presets: $('presets'),
    customPreset: $('customPreset'),
    presetHint: $('presetHint'),
    addPreset: $('addPreset'),
    updatePreset: $('updatePreset'),
    presetActions: $('presetActions'),
    presetForm: $('presetForm'),
    presetName: $('presetName'),
    savePreset: $('savePreset'),
    deletePreset: $('deletePreset'),
    presetPrompt: $('presetPrompt'),
    compare: $('compare'),
    showHud: $('showHud'),
    upscale: $('upscale'),
    frameGen: $('frameGen'),
    skipDuplicates: $('skipDuplicates'),
    skipDuplicatesRow: $('skipDuplicatesRow'),
    model: $('model'),
    sliders: ['sharpness', 'antiring', 'grainRecovery', 'filmGrain'].map(field => ({
      field, input: $(field), output: $(field + 'Value'),
    })),
    scaler: $('scaler'),
    error: $('error'),
    gpu: $('gpu'),
    version: $('version'),
    needsSite: document.querySelectorAll('.needs-site'),
    needsUpscale: document.querySelectorAll('.needs-upscale'),
    // Same selection as the .global-off CSS rule.
    globalParked: document.querySelectorAll('#app > :not(.header):not(.footer)'),
  };

  const state = {
    tabId: null,
    siteKey: null,
    store: null,
    session: null,
    savedPresets: [],
    lastPresetName: null,
  };

  // ---- helpers -------------------------------------------------------------

  function showError(message) {
    ui.error.textContent = message;
    ui.error.hidden = !message;
  }

  /** Sends to the tab; resolves null when no frame owns a session. */
  async function sendToTab(message) {
    if (state.tabId === null) return null;
    try {
      return (await chrome.tabs.sendMessage(state.tabId, { ...message, siteKey: state.siteKey })) ?? null;
    } catch (err) {
      if (isExpectedNoReceiver(err)) return null;
      throw err;
    }
  }

  function fillSelect(select, entries) {
    select.replaceChildren(...entries.map(([value, label]) => new Option(label, value)));
  }

  const sizeText = (s) => formatSize(s.w, s.h);

  // ---- storage writes ------------------------------------------------------

  /**
   * Persists a patch and applies it to the local snapshot immediately, so a
   * quick follow-up edit builds on it instead of on stale data.
   */
  async function persist(patch) {
    await chrome.storage.local.set(patch);
    Object.assign(state.store, patch);
    renderStore();
  }

  function siteProfile() {
    return { ...(state.store.sites[state.siteKey] ?? {}) };
  }

  /** Writes a site profile, dropping it entirely when it holds only defaults. */
  async function saveSiteProfile(profile) {
    const sites = { ...state.store.sites };
    const isDefault = !profile.enabled && !profile.autoStart && !profile.settings;
    if (isDefault) delete sites[state.siteKey];
    else sites[state.siteKey] = profile;
    await persist({ sites });
  }

  async function saveSettings(next) {
    const settings = sanitizeSettings(next);
    const config = resolveConfig(state.store, state.siteKey);
    if (config.ownSettings) {
      await saveSiteProfile({ ...siteProfile(), settings });
    } else {
      await persist({ settings });
    }
  }

  /**
   * Content scripts only arm auto-start on page load, so a switch that just
   * made it effective has to arm it in the open tab right away.
   */
  async function armAutoStartIfActive() {
    const config = resolveConfig(state.store, state.siteKey);
    if (!config.enabled || !config.autoStart) return;
    try {
      await sendToWorker({ type: MESSAGES.AUTO_START, tabId: state.tabId });
    } catch (err) {
      // The switch itself is already saved; only this tab refused injection
      // (e.g. pages Chrome closes to extensions), so say exactly that.
      throw new Error(`Настройка сохранена, но на этой странице автозапуск недоступен: ${errorMessage(err)}`);
    }
  }

  function currentSettings() {
    return resolveConfig(state.store, state.siteKey).settings;
  }

  function presetButton(label) {
    const button = document.createElement('button');
    button.type = 'button';
    button.role = 'radio';
    button.textContent = label;
    return button;
  }

  function setSavedPresets(presets) {
    state.savedPresets = presets;
    if (state.lastPresetName && !presets.some(({ name }) => name === state.lastPresetName)) {
      state.lastPresetName = null;
    }
    const builtIns = Object.entries(PRESETS).map(([id, preset]) => {
      const button = presetButton(preset.label);
      button.dataset.preset = id;
      return button;
    });
    const saved = presets.map(({ name }) => {
      const button = presetButton(name);
      button.dataset.name = name;
      button.setAttribute('aria-label', `Мой пресет «${name}»`);
      return button;
    });
    ui.presets.replaceChildren(...builtIns, ...saved);
    renderSaveAction();
  }

  function renderPresets(settings) {
    // An explicit choice wins when several presets have identical image controls.
    const previous = state.savedPresets.find(({ name }) => name === state.lastPresetName);
    const custom = settings.preset === CUSTOM_PRESET;
    let selected = previous && matchesPreset(settings, previous.values) ? previous : null;
    if (!selected && (custom || state.lastPresetName === null)) {
      selected = state.savedPresets.find(({ values }) => matchesPreset(settings, values));
    }
    if (selected) state.lastPresetName = selected.name;
    let active;
    for (const button of ui.presets.children) {
      const checked = selected ? button.dataset.name === selected.name : button.dataset.preset === settings.preset;
      button.setAttribute('aria-checked', String(checked));
      button.tabIndex = checked ? 0 : -1;
      if (checked) active = button;
    }
    if (!active) ui.presets.firstElementChild.tabIndex = 0;
    else if (active.offsetTop < ui.presets.scrollTop) {
      ui.presets.scrollTop = active.offsetTop;
    } else if (active.offsetTop + active.offsetHeight > ui.presets.scrollTop + ui.presets.clientHeight) {
      ui.presets.scrollTop = active.offsetTop + active.offsetHeight - ui.presets.clientHeight;
    }
    ui.customPreset.hidden = !custom || Boolean(selected);
    ui.deletePreset.hidden = !selected;
    ui.updatePreset.hidden = !previous || Boolean(selected);
    const model = MODELS[settings.model].label;
    if (selected) ui.presetHint.textContent = model;
    else if (previous) ui.presetHint.textContent = `«${previous.name}» · изменён`;
    else ui.presetHint.textContent = custom ? `${model} · свои настройки` : PRESETS[settings.preset].hint;
  }

  function renderSaveAction() {
    const name = ui.presetName.value.trim();
    const exists = state.savedPresets.some((entry) => entry.name === name);
    ui.savePreset.textContent = exists ? 'Обновить' : 'Сохранить';
    ui.savePreset.disabled = !name;
  }

  function showPresetRow(row) {
    for (const element of [ui.presetActions, ui.presetForm, ui.presetPrompt]) {
      element.hidden = element !== row;
    }
    ui.addPreset.setAttribute('aria-expanded', String(row === ui.presetForm));
  }

  function promptPreset(action, name) {
    const label = action === 'delete' ? 'Удалить' : 'Обновить';
    ui.presetPrompt.dataset.action = action;
    ui.presetPrompt.dataset.name = name;
    $('presetQuestion').textContent = `${label} «${name}»?`;
    $('confirmPreset').textContent = label;
    showPresetRow(ui.presetPrompt);
    $('cancelPrompt').focus();
  }

  function saveNamedPreset(name) {
    return writePresets([...state.savedPresets, { name, values: currentSettings() }], name);
  }

  async function writePresets(presets, name) {
    const saved = sanitizeSavedPresets(presets);
    await chrome.storage.local.set({ [SAVED_PRESETS_KEY]: saved });
    state.lastPresetName = name;
    setSavedPresets(saved);
    renderPresets(currentSettings());
    showPresetRow(ui.presetActions);
    (ui.presets.querySelector('[aria-checked="true"]') ?? ui.addPreset).focus();
  }

  // ---- rendering -----------------------------------------------------------

  function renderSettings(config) {
    const { settings } = config;
    renderPresets(settings);
    ui.scope.textContent = config.ownSettings ? state.siteKey : 'Общие';
    ui.scope.classList.toggle('site-scope', config.ownSettings);
    ui.compare.checked = settings.compare;
    ui.showHud.checked = settings.showHud;
    ui.upscale.checked = settings.upscale;
    ui.app.classList.toggle('upscale-off', !settings.upscale);
    setParked(ui.needsUpscale, !settings.upscale);
    ui.frameGen.checked = settings.frameGen;
    ui.skipDuplicates.checked = settings.skipDuplicates;
    // Duplicates are detected on the interpolation path only.
    ui.skipDuplicatesRow.hidden = !settings.frameGen;
    ui.model.value = settings.model;
    ui.scaler.value = settings.scaler;
    for (const slider of ui.sliders) renderSlider(slider, settings[slider.field]);
  }

  function renderSlider({ input, output, field }, value) {
    input.value = String(value);
    output.textContent = FSRX.formatTuning(field, value);
    input.setAttribute('aria-valuetext', output.textContent);
    input.style.setProperty('--fill', `${Math.round(value * 100)}%`);
  }

  /** Live label updates while dragging; storage is written once on release. */
  function bindSlider(slider) {
    const { input, field } = slider;
    input.addEventListener('input', () => renderSlider(slider, input.valueAsNumber));
    input.addEventListener('change', guarded(() =>
      saveSettings({ ...currentSettings(), [field]: Number(input.value) })));
  }

  /**
   * Dimmed blocks only drop pointer events in CSS; inert also takes them out
   * of keyboard focus, so a parked switch can't be flipped with Tab + Space.
   */
  function setParked(elements, parked) {
    for (const element of elements) element.inert = parked;
  }

  function renderStore() {
    const config = resolveConfig(state.store, state.siteKey);
    ui.globalEnabled.checked = config.globalEnabled;
    ui.app.classList.toggle('global-off', !config.globalEnabled);
    setParked(ui.globalParked, !config.globalEnabled);
    ui.siteEnabled.checked = config.siteEnabled;
    ui.siteAutoStart.checked = config.autoStart;
    ui.siteOwnSettings.checked = config.ownSettings;
    ui.siteCard.classList.toggle('site-off', !config.siteEnabled);
    setParked(ui.needsSite, !config.siteEnabled);
    ui.pick.disabled = !state.siteKey || !config.enabled;
    renderSettings(config);
    renderStatus();
  }

  function setStatus(stateName, title, detail) {
    ui.statusCard.dataset.state = stateName;
    ui.statusTitle.textContent = title;
    ui.statusDetail.textContent = detail;
  }

  /** No session yet: explain why "Выбрать плеер" is unavailable, if it is. */
  function renderIdleStatus() {
    const config = resolveConfig(state.store, state.siteKey);
    if (!config.globalEnabled) {
      setStatus('idle', 'Расширение выключено', 'Включите главный выключатель вверху');
    } else if (!config.siteEnabled) {
      setStatus('idle', 'Выключено на этом сайте', 'Включите «Включено на этом сайте» ниже');
    } else {
      setStatus('idle', 'Видео не выбрано', 'Выберите плеер на странице');
    }
  }

  function renderStatus() {
    const s = state.session;
    ui.detach.hidden = !s;
    ui.statusDetail.title = '';
    if (!state.siteKey) {
      setStatus('idle', 'Здесь недоступно', 'Расширениям запрещён доступ к этой странице');
      return;
    }
    if (!s) {
      renderIdleStatus();
      return;
    }
    if (s.gpu) ui.gpu.textContent = `Видеокарта: ${s.gpu}`;
    ui.gpu.title = s.gpu ?? '';
    if (s.error) return setStatus('error', 'Ошибка', s.error);
    if (!s.enabled) return setStatus('paused', 'На паузе', `Подключено к видео ${sizeText(s.source)}`);
    const fgText = formatFrameGen(s.frameGen);
    const fgSuffix = fgText ? ` · ${fgText}` : '';
    if (s.upscale === false) {
      const why = s.upscaleSkippedLarge ? 'увеличение не нужно (1440p+)' : 'без увеличения';
      return setStatus('active', `Работает · ${s.fps} кадр/с`, `${sizeText(s.source)} · ${why}${fgSuffix}`);
    }
    if (s.loadingModel) return setStatus('loading', 'Подготовка модели…', MODELS[s.loadingModel]?.label ?? '');
    const out = s.output ? sizeText(s.output) : '—';
    const fg = s.frameGen;
    ui.statusDetail.title = fg?.state === 'active'
      ? `Удвоение кадров: ${fg.textureMB} МБ видеопамяти под кадры, задержка картинки ${fg.latencyMs} мс`
      : '';
    if (!s.modelApplied) {
      return setStatus('paused', 'Без нейросети', `${sizeText(s.source)} → ${out} · плеер слишком мал для увеличения в 2 раза${fgSuffix}`);
    }
    const statusState = fg?.state === 'blocked' || fg?.state === 'error' ? 'paused' : 'active';
    setStatus(statusState, `Работает · ${s.fps} кадр/с`,
      `${sizeText(s.source)} → ${out} · ${MODELS[s.activeModel]?.label ?? ''}${fgSuffix}`);
  }

  async function refreshStatus() {
    try {
      state.session = await sendToTab({ type: MESSAGES.SESSION_GET });
    } catch (err) {
      state.session = null;
      showError(err.message);
    }
    renderStatus();
  }

  // ---- event wiring --------------------------------------------------------

  function buildControls() {
    fillSelect(ui.model, Object.entries(MODELS).map(([id, m]) => [id, `${m.label} · ${m.cost}`]));
    fillSelect(ui.scaler, Object.entries(SCALERS));
    ui.version.textContent = `v${chrome.runtime.getManifest().version}`;
  }

  /** Wraps async handlers so failures surface in the popup instead of vanishing. */
  const guarded = (fn) => (...args) => {
    showError('');
    Promise.resolve(fn(...args)).catch((err) => showError(errorMessage(err)));
  };

  function bindModelTip() {
    const tip = $('modelTip');
    const hide = () => { tip.hidden = true; };
    const show = ({ currentTarget }) => {
      const rect = currentTarget.getBoundingClientRect();
      const gap = 6;
      tip.hidden = false;
      const above = rect.top - tip.offsetHeight - gap;
      const top = above >= gap ? above : rect.bottom + gap;
      tip.style.top = `${Math.max(gap, Math.min(top, innerHeight - tip.offsetHeight - gap))}px`;
    };
    const trigger = document.querySelector('.model-help');
    trigger.addEventListener('pointerenter', show);
    trigger.addEventListener('pointerleave', hide);
    trigger.addEventListener('focus', show);
    trigger.addEventListener('blur', hide);
    trigger.addEventListener('click', show);
    document.addEventListener('scroll', hide);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !tip.hidden) {
        event.preventDefault();
        hide();
      }
    });
  }

  function navigatePresets(event) {
    const buttons = [...ui.presets.children];
    const index = buttons.indexOf(event.target);
    if (index < 0) return;
    let next;
    switch (event.key) {
      case 'ArrowLeft': case 'ArrowUp': next = (index + buttons.length - 1) % buttons.length; break;
      case 'ArrowRight': case 'ArrowDown': next = (index + 1) % buttons.length; break;
      case 'Home': next = 0; break;
      case 'End': next = buttons.length - 1; break;
      default: return;
    }
    event.preventDefault();
    buttons[next].focus();
    buttons[next].click();
  }

  function cancelPresetEdit() {
    showPresetRow(ui.presetActions);
    ui.addPreset.focus();
  }

  function bindSavedPresets() {
    ui.presets.addEventListener('keydown', navigatePresets);
    ui.presetName.maxLength = PRESET_NAME_LIMIT;
    ui.presetName.addEventListener('input', renderSaveAction);
    ui.addPreset.addEventListener('click', () => {
      if (!ui.presetForm.hidden) return cancelPresetEdit();
      ui.presetName.value = '';
      renderSaveAction();
      showPresetRow(ui.presetForm);
      ui.presetName.focus();
    });
    $('cancelPreset').addEventListener('click', cancelPresetEdit);
    $('cancelPrompt').addEventListener('click', cancelPresetEdit);
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !ui.presetActions.hidden) return;
      event.preventDefault();
      cancelPresetEdit();
    });
    ui.presetForm.addEventListener('submit', guarded(async (event) => {
      event.preventDefault();
      const name = ui.presetName.value.trim();
      if (!name || name.length > PRESET_NAME_LIMIT) return;
      if (state.savedPresets.some((entry) => entry.name === name)) return promptPreset('update', name);
      await saveNamedPreset(name);
    }));
    ui.deletePreset.addEventListener('click', () => promptPreset('delete', state.lastPresetName));
    ui.updatePreset.addEventListener('click', () => promptPreset('update', state.lastPresetName));
    $('confirmPreset').addEventListener('click', guarded(async () => {
      const { name, action } = ui.presetPrompt.dataset;
      if (action === 'delete') {
        await writePresets(state.savedPresets.filter((entry) => entry.name !== name), null);
      } else {
        await saveNamedPreset(name);
      }
    }));
  }

  function bindEvents() {
    bindModelTip();
    bindSavedPresets();
    ui.globalEnabled.addEventListener('change', guarded(async () => {
      await persist({ globalEnabled: ui.globalEnabled.checked });
      await armAutoStartIfActive();
    }));

    ui.siteEnabled.addEventListener('change', guarded(async () => {
      await saveSiteProfile({ ...siteProfile(), enabled: ui.siteEnabled.checked });
      await armAutoStartIfActive();
    }));

    ui.siteOwnSettings.addEventListener('change', guarded(() => {
      state.lastPresetName = null;
      showPresetRow(ui.presetActions);
      const profile = siteProfile();
      // Start the site preset from whatever is in effect right now.
      if (ui.siteOwnSettings.checked) profile.settings = { ...currentSettings() };
      else delete profile.settings;
      return saveSiteProfile(profile);
    }));

    ui.siteAutoStart.addEventListener('change', guarded(async () => {
      await saveSiteProfile({ ...siteProfile(), autoStart: ui.siteAutoStart.checked });
      await armAutoStartIfActive();
    }));

    ui.presets.addEventListener('click', guarded((e) => {
      const button = e.target.closest('button');
      if (!button) return;
      showPresetRow(ui.presetActions);
      const { name, preset } = button.dataset;
      state.lastPresetName = name ?? '';
      if (preset) return saveSettings(applyPreset(currentSettings(), preset));
      const saved = state.savedPresets.find((entry) => entry.name === name);
      if (saved) return saveSettings(applyPresetValues(currentSettings(), saved.values));
    }));

    ui.compare.addEventListener('change', guarded(() =>
      saveSettings({ ...currentSettings(), compare: ui.compare.checked })));
    ui.upscale.addEventListener('change', guarded(() =>
      saveSettings({ ...currentSettings(), upscale: ui.upscale.checked })));
    ui.showHud.addEventListener('change', guarded(() =>
      saveSettings({ ...currentSettings(), showHud: ui.showHud.checked })));
    ui.frameGen.addEventListener('change', guarded(() =>
      saveSettings({ ...currentSettings(), frameGen: ui.frameGen.checked })));
    ui.skipDuplicates.addEventListener('change', guarded(() =>
      saveSettings({ ...currentSettings(), skipDuplicates: ui.skipDuplicates.checked })));

    ui.model.addEventListener('change', guarded(() =>
      saveSettings({ ...currentSettings(), model: ui.model.value })));
    ui.scaler.addEventListener('change', guarded(() =>
      saveSettings({ ...currentSettings(), scaler: ui.scaler.value })));
    ui.sliders.forEach(bindSlider);

    ui.pick.addEventListener('click', guarded(async () => {
      await sendToWorker({ type: MESSAGES.PICKER_START, tabId: state.tabId });
      // Close so the page receives the next click.
      window.close();
    }));

    ui.detach.addEventListener('click', guarded(async () => {
      await sendToTab({ type: MESSAGES.SESSION_DETACH });
      await refreshStatus();
    }));

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (SAVED_PRESETS_KEY in changes) {
        setSavedPresets(sanitizeSavedPresets(changes[SAVED_PRESETS_KEY].newValue));
        renderPresets(currentSettings());
      }
      if (!STORE_KEYS.some((key) => key in changes)) return;
      loadStore().then((store) => {
        state.store = store;
        renderStore();
      }).catch((err) => showError(err.message));
    });
  }

  async function init() {
    buildControls();
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state.tabId = tab?.id ?? null;
    state.siteKey = siteKeyFromUrl(tab?.url);
    state.store = await loadStore();
    const library = await chrome.storage.local.get(SAVED_PRESETS_KEY);
    setSavedPresets(sanitizeSavedPresets(library[SAVED_PRESETS_KEY]));
    ui.siteName.textContent = state.siteKey ?? 'Неподдерживаемая страница';
    ui.siteCard.classList.toggle('unavailable', !state.siteKey);
    setParked(ui.siteCard.querySelectorAll('.row'), !state.siteKey);
    renderStore();
    bindEvents();
    await refreshStatus();
    setInterval(refreshStatus, STATUS_POLL_MS);
  }

  init().catch((err) => showError(errorMessage(err)));
})();
