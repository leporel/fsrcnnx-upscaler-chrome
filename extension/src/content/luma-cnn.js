(() => {
  const FSRX = (globalThis.FSRX ??= {});
  const { createComputePipeline, createRenderPipeline } = FSRX.gpu;
  const groupSize = 8;
  const kernelsByDevice = new WeakMap();
  const MIN_SCALE = 1.3;

  // A thread accumulates all the output channels for a single source pixel.
  // Four channels share a texel. Keep the sums at full precision on FP16 GPUs.
  function convolution({ inputs, outputs, relu, skip }, half, zeroPad) {
    const sums = [], products = [], stores = [];
    for (let i = 0; i < outputs; ++i) {
      sums.push(`var sum${i} = vec4f(w[${i}]);`);
      products.push(`{
        let j = base + ${4 * i}u;
        sum${i} += vec4f(mat4x4<T>(w[j], w[j+1u], w[j+2u], w[j+3u]) * v);
      }`);
      if (relu) stores.push(`sum${i} = max(sum${i}, vec4f(0));`);
      if (skip) stores.push(`sum${i} += textureLoad(residual, p, ${i}, 0);`);
      stores.push(`textureStore(dst, p, ${i}, sum${i});`);
    }
    return `
      ${half ? 'enable f16;' : ''}
      alias T = ${half ? 'f16' : 'f32'};
      @group(0) @binding(0) var src: texture_2d_array<f32>;
      @group(0) @binding(1) var dst: texture_storage_2d_array<rgba16float, write>;
      @group(0) @binding(2) var<storage, read> w: array<vec4<T>>;
      ${skip ? '@group(0) @binding(3) var residual: texture_2d_array<f32>;' : ''}
      @compute @workgroup_size(${groupSize}, ${groupSize})
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let size = textureDimensions(src);
        if (any(id.xy >= size)) { return; }
        let p = vec2i(id.xy);
        ${sums.join('\n')}
        for (var g = 0u; g < ${inputs}u; g++) {
          for (var k = 0u; k < 9u; k++) {
            let q = p + vec2i(i32(k%3u)-1, i32(k/3u)-1);
            ${zeroPad ? 'if (any(vec2u(q) >= size)) { continue; }' : ''}
            let v = vec4<T>(textureLoad(src, clamp(q, vec2i(0), vec2i(size)-1), g, 0));
            let base = ${outputs}u + (g*9u+k)*${outputs * 4}u;
            ${products.join('\n')}
          }
        }
        ${stores.join('\n')}
      }`;
  }

  function pixelShuffle(residual) {
    // Some models predict absolute luma, others add a residual to a bilinear sample.
    return FSRX.wgslPasses.FULLSCREEN_VS + `
      @group(0) @binding(0) var features: texture_2d_array<f32>;
      @group(0) @binding(1) var source: texture_2d<f32>;
      @group(0) @binding(2) var linearSampler: sampler;
      @fragment fn fs(in: VsOut) -> @location(0) vec4f {
        let p = vec2i(in.position.xy);
        var y = textureLoad(features, p / 2, 0, 0)[(p.y % 2)*2 + p.x % 2];
        ${residual === 'tanh' ? 'y = tanh(y);' : ''}
        ${residual !== 'none' ? 'y += textureSampleLevel(source, linearSampler, in.pos, 0.0).x;' : ''}
        return vec4f(clamp(y, 0.0, 1.0), 0.0, 0.0, 1.0);
      }`;
  }

  async function compileLayer(device, layer, half, zeroPad) {
    const code = convolution(layer, half, zeroPad);
    let kernels = kernelsByDevice.get(device);
    if (!kernels) {
      kernels = new Map();
      kernelsByDevice.set(device, kernels);
    }
    if (!kernels.has(code)) {
      const pending = createComputePipeline(device, { code, label: 'Luma 3×3' });
      pending.catch(() => kernels.delete(code));
      kernels.set(code, pending);
    }
    const pipeline = await kernels.get(code);
    const values = half ? new Float16Array(layer.values) : layer.values;
    const buffer = device.createBuffer({ size: values.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(buffer, 0, values);
    return { pipeline, buffer, skip: layer.skip };
  }

  function bind(device, pipeline, resources) {
    return device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: resources.map((resource, binding) => ({ binding, resource })),
    });
  }

  /** Release planes that the next set of active models will not use. */
  function trimScratch(scratch, models) {
    const depth = Math.max(0, ...models.map(model => model?.depth ?? 0));
    const skip = models.some(model => model?.skip);
    scratch.forEach((plane, index) => {
      if (plane.texture.depthOrArrayLayers > depth || (index === 2 && !skip)) {
        plane.texture.destroy();
        delete scratch[index];
      }
    });
  }

  function features(device, scratch, slot, w, h, depth) {
    let item = scratch[slot];
    if (!item || item.texture.width !== w || item.texture.height !== h || item.texture.depthOrArrayLayers < depth) {
      item?.texture.destroy();
      const texture = device.createTexture({
        size: [w, h, depth], format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
      });
      item = { texture, view: texture.createView({ dimension: '2d-array' }) };
      scratch[slot] = item;
    }
    return item.view;
  }

  function prepare(renderer, network, yuv) {
    const { device, scratch } = renderer;
    const { layers, residual, skip, shuffle, depth } = network;
    let cache = renderer.cnnBindings;
    if (cache?.network !== network && renderer.ownsScratch) trimScratch(scratch, [network]);
    if (cache?.network !== network || cache.width !== yuv.w || cache.height !== yuv.h ||
        cache.planes.some((view, i) => scratch[i]?.view !== view)) {
      const slots = skip ? [0, 1, 2] : [0, 1];
      const planes = slots.map(slot => features(device, scratch, slot, yuv.w, yuv.h, depth));
      cache = { network, planes, width: yuv.w, height: yuv.h, inputs: new WeakMap() };
      renderer.cnnBindings = cache;
    }
    // Frame generation alternates between real and interpolated input textures.
    const { planes, inputs } = cache;
    if (inputs.has(yuv.view)) return inputs.get(yuv.view);
    let input = yuv.texture.createView({ dimension: '2d-array' });
    const groups = layers.map(({ pipeline, buffer, skip: addSkip }, i) => {
      const output = planes[i === 0 && skip ? 2 : i % 2];
      const resources = [input, output, { buffer }];
      if (addSkip) resources.push(planes[2]);
      input = output;
      return bind(device, pipeline, resources);
    });
    const output = bind(device, shuffle, residual === 'none' ? [input] : [input, yuv.view, renderer.sampler]);
    const bindings = { groups, output };
    inputs.set(yuv.view, bindings);
    return bindings;
  }

  /** Compile packed luma layers on this renderer's device. */
  async function compile(device, { layers: data, zeroPad = false, residual = 'bilinear' }) {
    const half = device.features.has('shader-f16') && typeof Float16Array === 'function';
    const shuffle = await createRenderPipeline(device, {
      label: 'Luma pixel shuffle', code: pixelShuffle(residual), format: 'r16float', layout: 'auto',
    });
    const layers = [];
    try {
      for (const layer of data) layers.push(await compileLayer(device, layer, half, zeroPad));
    } catch (error) {
      for (const layer of layers) layer.buffer.destroy();
      throw error;
    }
    return {
      layers, shuffle, residual, depth: data[0].outputs, skip: layers.some(layer => layer.skip),
      run(renderer, encoder, output, yuv) { return run(renderer, this, encoder, output, yuv); },
      destroy() { for (const layer of layers) layer.buffer.destroy(); },
    };
  }

  /** Match the standard film upscaler's activation threshold. */
  function canUpscale(renderer, output, yuv) {
    return output.w > yuv.w * MIN_SCALE && output.h > yuv.h * MIN_SCALE &&
      Math.max(yuv.w, yuv.h) * 2 <= renderer.maxTextureSize;
  }

  function run(renderer, network, encoder, output, yuv) {
    const w = yuv.w * 2, h = yuv.h * 2;
    if (!canUpscale(renderer, output, yuv)) return false;
    const bindings = prepare(renderer, network, yuv);
    const compute = encoder.beginComputePass();
    for (const [i, layer] of network.layers.entries()) {
      compute.setPipeline(layer.pipeline);
      compute.setBindGroup(0, bindings.groups[i]);
      compute.dispatchWorkgroups(Math.ceil(yuv.w / groupSize), Math.ceil(yuv.h / groupSize));
    }
    compute.end();
    const target = renderer.acquireTarget('LUMA', w, h, [yuv]);
    const pass = renderer.renderPass(encoder, target);
    pass.setPipeline(network.shuffle);
    pass.setBindGroup(0, bindings.output);
    pass.draw(3);
    pass.end();
    renderer.bound.set('LUMA', target);
    return true;
  }

  FSRX.lumaCNN = { compile, trimScratch, canUpscale };
})();
