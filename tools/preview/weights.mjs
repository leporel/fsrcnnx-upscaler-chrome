const { layer, offset } = globalThis.FSRX.lumaWeights;

// Read only the coefficients from the bundled shaders. The two exporters
// use opposite tap orders and CuNNy reuses s0/s1 for each pair of groups.
function shaderLayer(text, data, cunny) {
  const seen = new Set();
  let base = 0;
  const terms = /s0_0_0 = G\[(\d+)\]|(?:result|r)(\d+) (?:\+?=) [MV]4\(([^)]+)\)(?: \* (?:inp_|s)(\d+)_(\d)_(\d))?;/g;
  for (const [, group, output, numbers, input, a, b] of text.matchAll(terms)) {
    if (group !== undefined) {
      base = Number(group);
      continue;
    }
    const values = numbers.split(',').map(Number);
    if (values.length === 1 && values[0] === 0) continue;
    const tap = cunny ? Number(a) * 3 + Number(b) : Number(b) * 3 + Number(a);
    const start = input === undefined ? Number(output) * 4
      : offset(data, base + Number(input), tap, Number(output));
    const expected = input === undefined || data.inputs === 1 ? 4 : 16;
    if (seen.has(start) || values.length !== expected || !values.every(Number.isFinite)) {
      throw new Error('Unexpected shader coefficient at ' + start);
    }
    data.values.set(values, start);
    seen.add(start);
  }
  if (seen.size !== data.outputs * (1 + 9 * data.inputs)) throw new Error('Missing shader weights');
  return data;
}

/** Decode the pinned model assets into the preview's convolution layout. */
export function decodeWeights(family, text) {
  const cunny = family === 'cunny';
  const layers = text.split('//!DESC').slice(1).filter(part => !part.includes('Depth-To-Space'));
  const groups = text.includes('C4F16') ? 4 : 8;
  if (layers.length !== (cunny ? 6 : 7)) throw new Error('Unexpected shader architecture');
  return layers.map((part, i) => {
    const last = i === layers.length - 1;
    const relu = cunny ? !last : part.includes('ReLU');
    const data = layer(i === 0 ? 1 : groups, last ? 1 : groups, relu, !cunny && i === 5);
    return shaderLayer(part, data, cunny);
  });
}
