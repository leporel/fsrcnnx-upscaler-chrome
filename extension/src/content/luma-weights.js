(() => {
  const FSRX = (globalThis.FSRX ??= {});
  // GPU layout: one bias vector per output group, then column-major 4×4
  // matrices ordered by input group, 3×3 tap and output group.
  function layer(inputs, outputs, relu, skip = false) {
    const values = new Float32Array(outputs * (4 + 9 * inputs * 16));
    return { inputs, outputs, relu, skip, values };
  }

  function offset({ outputs }, input, tap, output) {
    return 4 * outputs + ((input * 9 + tap) * outputs + output) * 16;
  }

  /** Decode the bundled LiveActionSR 2× graph. Only the channel count varies. */
  function liveAction(text) {
    const { arch, scale, residual, layers, channels } = JSON.parse(text);
    if (arch !== 'artcnn-like' || scale !== 2 || residual !== 'bilinear' || ![16, 32].includes(channels)
      || layers?.length !== 8 || layers[7].type !== 'depth_to_space' || layers[7].scale !== 2) {
      throw new Error('Invalid LiveActionSR graph');
    }
    return layers.slice(0, -1).map((item, index) => {
      const { weights, bias, relu, out } = item;
      const last = index === layers.length - 2;
      if (item.type !== 'conv3x3' || item.in !== (index === 0 ? 1 : channels)
        || out !== (last ? 4 : channels) || relu !== !last
        || weights.length !== item.in * out * 9 || bias.length !== out
        || !weights.every(Number.isFinite) || !bias.every(Number.isFinite)) {
        throw new Error('Invalid LiveActionSR layer ' + index);
      }
      const data = layer(Math.ceil(item.in / 4), out / 4, relu);
      data.values.set(bias);
      let weightIndex = 0;
      for (let o = 0; o < out; ++o) {
        for (let i = 0; i < item.in; ++i) {
          for (let k = 0; k < 9; ++k) {
            const start = offset(data, i >> 2, k, o >> 2);
            data.values[start + (i % 4) * 4 + o % 4] = weights[weightIndex++];
          }
        }
      }
      return data;
    });
  }

  FSRX.lumaWeights = { layer, offset, liveAction };
})();
