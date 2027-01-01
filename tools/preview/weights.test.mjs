import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import '../../extension/src/content/luma-weights.js';
import '../../extension/src/shared/settings.js';
import { decodeWeights } from './weights.mjs';

const read = file => readFile(new URL('./models/' + file, import.meta.url), 'utf8');
const readBundled = id => readFile(new URL('../../extension/' + FSRX.modelPath(id), import.meta.url), 'utf8');
const liveActionModels = ['liveactionsr-balanced', 'liveactionsr-quality'];

test('LiveActionSR, WebSR and Anime4K are custom choices for global and site settings', () => {
  for (const model of [...liveActionModels, 'websr/cnn-xs', 'websr/cnn-s', 'websr/cnn-m', 'anime4k/cnn-2x-m', 'anime4k/cnn-2x-l']) {
    const settings = FSRX.sanitizeSettings({ model, sharpness: 0.35, compare: true });
    assert.equal(settings.model, model);
    assert.equal(settings.preset, FSRX.CUSTOM_PRESET);
    assert.equal(settings.sharpness, 0.35);
    const films = FSRX.applyPreset(settings, 'films');
    assert.equal(films.preset, 'films');
    assert.equal(films.compare, true);
    const store = { settings: films, sites: { 'example.org': { settings } } };
    assert.deepEqual(FSRX.resolveConfig(store, 'example.org').settings, settings);
    assert.deepEqual(FSRX.resolveConfig(store, 'example.net').settings, films);
  }
});

test('only registered model IDs can resolve a bundled file', () => {
  for (const id of ['../balanced.json', 'constructor', 'gan', ['liveactionsr-quality']]) {
    assert.throws(() => FSRX.modelPath(id));
    assert.equal(FSRX.sanitizeSettings({ model: id }).model, FSRX.DEFAULT_SETTINGS.model);
  }
});

test('shader exporters use opposite coordinate orders for horizontal and vertical taps', async () => {
  for (const [family, file, horizontal, vertical] of [
    ['art', 'art.glsl', 0.018986901, 0.0689497],
    ['cunny', 'cunny.glsl', 0.06610, 0.09865],
  ]) {
    const layers = decodeWeights(family, await read(file));
    const { values, outputs } = layers[0];
    const bias = outputs * 4;
    const stride = outputs * 16;
    assert.equal(values[bias + stride], Math.fround(horizontal));
    assert.equal(values[bias + stride * 3], Math.fround(vertical));
    assert.equal(layers.at(-1).outputs, 1);
    assert.equal(layers.at(-1).relu, false);
  }
});

test('each ArtCNN variant adds the skip connection before the final layer', async () => {
  for (const file of ['art16.glsl', 'art.glsl', 'artDS.glsl']) {
    const layers = decodeWeights('art', await read(file));
    assert.deepEqual(layers.map(l => l.relu), [false, true, true, true, true, false, false]);
    assert.deepEqual(layers.filter(l => l.skip), [layers[5]]);
    assert.equal(layers[0].outputs, file === 'art16.glsl' ? 4 : 8);
  }
});

test('LiveActionSR channel packing preserves all convolution coefficients', async () => {
  for (const id of liveActionModels) {
    const source = await readBundled(id);
    const layers = FSRX.lumaWeights.liveAction(source);
    const original = JSON.parse(source).layers;
    assert.equal(layers.length, 7);
    assert.equal(layers[0].outputs, id === 'liveactionsr-balanced' ? 4 : 8);
    for (const [index, layer] of layers.entries()) {
      const item = original[index];
      const { values, outputs } = layer;
      const unpacked = new Float32Array(item.weights.length);
      for (let k = 0; k < unpacked.length; k++) {
        const channel = Math.floor(k / 9);
        const input = channel % item.in;
        const output = Math.floor(channel / item.in);
        const group = (Math.floor(input / 4) * 9 + k % 9) * outputs + Math.floor(output / 4);
        unpacked[k] = values[item.out + group * 16 + (input % 4) * 4 + output % 4];
      }
      assert.deepEqual(unpacked, new Float32Array(item.weights));
      assert.deepEqual(values.slice(0, item.out), new Float32Array(item.bias));
    }
  }
});

test('invalid LiveActionSR graphs and missing weights are rejected', async () => {
  const graph = JSON.parse(await readBundled('liveactionsr-balanced'));
  assert.throws(() => FSRX.lumaWeights.liveAction(JSON.stringify({ ...graph, scale: 4 })), /graph/);
  graph.layers[0].weights.pop();
  assert.throws(() => FSRX.lumaWeights.liveAction(JSON.stringify(graph)), /layer 0/);
});

test('incomplete shader coefficients are rejected', async () => {
  const damaged = (await read('art16.glsl')).replace(/result0 \+= V4.*;/, '');
  assert.throws(() => decodeWeights('art', damaged), /Missing shader weights/);
});
