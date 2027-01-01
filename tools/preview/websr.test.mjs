import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { readWebSRWeights, websrModels } from './websr.mjs';
import '../../extension/src/shared/settings.js';
import '../../extension/src/content/websr.js';

// The browser bundle also exports CommonJS, but expects a worker global.
globalThis.self = globalThis;
globalThis.WebSR = createRequire(import.meta.url)('../../extension/vendor/websr/websr.js');
delete globalThis.self;

const bundled = Object.entries(FSRX.MODELS)
  .filter(([, model]) => model.family === 'websr')
  .map(([name, model]) => ({ name, scale: 2, file: model.file, path: '../../extension/' + FSRX.modelPath(name) }));

test('Anime4K rejects weights from a different architecture', async () => {
  const file = FSRX.modelPath('anime4k/cnn-2x-m');
  const source = await readFile(new URL('../../extension/' + file, import.meta.url), 'utf8');
  assert.throws(() => FSRX.WebSRCNN.parseWeights('anime4k/cnn-2x-l', source), /Invalid WebSR weights/);
});

for (const model of [...bundled, ...Object.values(websrModels)]) {
  test(`${model.name} loads local weights and matches the runtime scale`, async () => {
    const data = await readFile(new URL(model.path ?? './models/' + model.file, import.meta.url));
    if (model.path) assert.equal(Math.round(data.byteLength / 1000), FSRX.MODELS[model.name].weightKB);
    const weights = await readWebSRWeights(model, new Response(data));
    const network = new WebSR({ network_name: model.name, weights, canvas: {} });
    assert.equal(network.scale, model.scale);
    const suffix = model.name.startsWith('anime4k/') ? '-an.json' : '.bin';
    assert.equal(model.file, model.name.split('/')[1] + suffix);
  });
}
