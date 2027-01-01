import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/src/shared/settings.js';

const { PRESETS, CUSTOM_PRESET, applyPreset, sanitizeSettings } = FSRX;

test('frame options follow presets independently of upscaling and ×2', () => {
  for (const id of Object.keys(PRESETS)) {
    const current = sanitizeSettings({ upscale: false, frameGen: true, skipDuplicates: true });
    const preset = applyPreset(current, id);
    assert.equal(preset.preset, id);
    assert.equal(preset.frameGen, true);
    assert.equal(preset.upscale, false);
    assert.equal(preset.animationMode, id === 'anime');
    assert.equal(preset.skipDuplicates, false);
    for (const key of ['animationMode', 'skipDuplicates']) {
      assert.equal(sanitizeSettings({ ...preset, [key]: !preset[key] }).preset, CUSTOM_PRESET);
    }
  }
});

test('legacy Anime settings migrate across all scopes, preserving explicit overrides', () => {
  const { animationMode, skipDuplicates, ...legacy } = PRESETS.anime;
  assert.equal(sanitizeSettings(legacy).preset, 'anime');
  const site = FSRX.resolveConfig({ sites: { example: { settings: { ...legacy, skipDuplicates: true } } } }, 'example');
  assert.equal(site.settings.animationMode, true);
  assert.equal(site.settings.skipDuplicates, true);
  const [saved] = FSRX.sanitizeSavedPresets([{ name: 'Old', values: legacy }]);
  assert.equal(saved.values.animationMode, true);
  assert.equal(saved.values.skipDuplicates, false);
  assert.equal(sanitizeSettings({ ...legacy, animationMode: false }).animationMode, false);
  assert.equal(sanitizeSettings({ ...legacy, animationMode: 'true' }).animationMode, false);
  assert.equal(sanitizeSettings({ preset: 'anime' }).animationMode, false);
});

test('both grain controls default to zero and reset with every preset', () => {
  for (const [id, preset] of Object.entries(PRESETS)) {
    const { grainRecovery, filmGrain, ...legacy } = preset;
    assert.equal(grainRecovery, 0);
    assert.equal(filmGrain, 0);
    const restored = sanitizeSettings(legacy);
    assert.equal(restored.grainRecovery, 0);
    assert.equal(restored.filmGrain, 0);
    assert.equal(restored.preset, id);
    for (const values of [{ grainRecovery: 0.35 }, { filmGrain: 0.2 }, { grainRecovery: 0.35, filmGrain: 0.2 }]) {
      const custom = sanitizeSettings({ ...restored, ...values, compare: true });
      assert.deepEqual(custom, { ...restored, ...values, compare: true, preset: CUSTOM_PRESET });
      assert.deepEqual(applyPreset(custom, id), { ...restored, compare: true });
    }
  }
});

test('both grain controls use 5% steps and display percentages', () => {
  for (const field of ['grainRecovery', 'filmGrain']) {
    for (const [value, expected] of [[-1, 0], [1.5, 1], [0.31, 0.3], ['invalid', 0]]) {
      assert.equal(sanitizeSettings({ [field]: value })[field], expected);
    }
    assert.equal(FSRX.formatTuning(field, 0.35), '35%');
  }
  assert.equal(FSRX.formatTuning('sharpness', 0.35), '0.35');
});
