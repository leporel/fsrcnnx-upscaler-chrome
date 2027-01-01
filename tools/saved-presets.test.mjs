import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/src/shared/settings.js';

const { applyPresetValues, matchesPreset, sanitizeSavedPresets, sanitizeSettings } = FSRX;
const image = {
  model: 'websr/cnn-s', scaler: 'bilinear', antiring: 0.1, sharpness: 0.45,
  grainRecovery: 0.35, filmGrain: 0.25,
  skipDuplicates: true, animationMode: true,
};

test('named presets include both frame options and respect independent feature switches', () => {
  const [saved] = sanitizeSavedPresets([{ name: '  Кино  ', values: sanitizeSettings(image) }]);
  assert.deepEqual(saved, { name: 'Кино', values: image });
  const switches = { compare: true, showHud: true, upscale: false, frameGen: true };
  const current = sanitizeSettings(switches);
  const applied = applyPresetValues(current, saved.values);
  assert.deepEqual(applied, { ...image, ...switches, preset: FSRX.CUSTOM_PRESET });
  assert.ok(matchesPreset(applied, saved.values));
  assert.ok(!matchesPreset({ ...applied, sharpness: 0 }, saved.values));
  assert.ok(!matchesPreset({ ...applied, skipDuplicates: false }, saved.values));
  assert.ok(!matchesPreset({ ...applied, animationMode: false }, saved.values));
  assert.equal(current.preset, 'default');
});

test('updating a trimmed name replaces one snapshot without changing built-ins', () => {
  const presets = sanitizeSavedPresets([
    { name: 'default', values: FSRX.PRESETS.default },
    { name: '__proto__', values: image },
    { name: ' default ', values: image },
  ]);
  assert.deepEqual(presets, [{ name: 'default', values: image }, { name: '__proto__', values: image }]);
  assert.equal(FSRX.PRESETS.default.sharpness, 0);
  assert.ok(!FSRX.STORE_KEYS.includes(FSRX.SAVED_PRESETS_KEY));
});

test('library rejects malformed records and validates stored image values', () => {
  assert.deepEqual(sanitizeSavedPresets(undefined), []);
  const presets = sanitizeSavedPresets([
    null, {}, { name: '  ', values: image }, { name: 7, values: image },
    { name: 'x'.repeat(FSRX.PRESET_NAME_LIMIT + 1), values: image },
    { name: 'unknown', values: { model: 'constructor' } },
    { name: 'valid', values: { ...image, sharpness: { toString: '' }, antiring: 3, scaler: ['bilinear'] } },
  ]);
  assert.deepEqual(presets, [{ name: 'valid', values: { ...image, sharpness: 0, antiring: 1, scaler: 'catmull-rom' } }]);
});
