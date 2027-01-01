// RGB models return a complete picture before the extension's post-processing.
import { readWebSRWeights, websrModels } from './websr.mjs';

const { createComputePipeline } = FSRX.gpu;
const base = new URL('./models/', import.meta.url);

async function asset(name) {
  const response = await fetch(new URL(name, base));
  if (!response.ok) throw new Error(name + ' unavailable: ' + response.status);
  return response;
}

function texture(device, width, height, usage) {
  return device.createTexture({
    size: [width, height], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | usage,
  });
}

function bind(device, pipeline, textures) {
  return device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: textures.map((item, binding) => ({ binding, resource: item.createView() })),
  });
}

// Fuse Anime4K's depth-to-space and bilinear residual into the last pass.
const combine = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var red: texture_2d<f32>;
@group(0) @binding(2) var green: texture_2d<f32>;
@group(0) @binding(3) var blue: texture_2d<f32>;
@group(0) @binding(4) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(dst))) { return; }
  let p = vec2i(id.xy / 2u);
  let d = vec2i(id.xy % 2u);
  let k = d.y * 2 + d.x;
  let diff = vec3f(textureLoad(red,p,0)[k], textureLoad(green,p,0)[k], textureLoad(blue,p,0)[k]);
  let q = clamp(p + d * 2 - 1, vec2i(0), vec2i(textureDimensions(source)) - 1);
  let top = mix(textureLoad(source,p,0), textureLoad(source,vec2i(q.x,p.y),0), 0.25);
  let bottom = mix(textureLoad(source,vec2i(p.x,q.y),0), textureLoad(source,q,0), 0.25);
  textureStore(dst, id.xy, vec4f(saturate(mix(top, bottom, 0.25).rgb + diff), 1.0));
}`;

class Anime4K {
  constructor(device, pipelines) {
    this.device = device;
    this.pipelines = pipelines;
    this.targets = [];
  }

  resize(source) {
    this.release();
    this.source = source;
    const { width, height } = source;
    // The last layer reads blocks 2–6 together. Earlier blocks can share
    // storage with block 2 and the three channel predictions.
    const make = (scale = 1) => texture(this.device, width * scale, height * scale, GPUTextureUsage.STORAGE_BINDING);
    this.targets = Array.from({ length: 18 }, () => make());
    this.output = make(2);
    const blocks = [0, 3, 0, 6, 9, 12, 15, 3].map(i => this.targets.slice(i, i + 3));
    this.groups = this.pipelines.map((pipeline, index) => {
      const block = Math.floor(index / 3);
      if (block === 8) return bind(this.device, pipeline, [source, ...blocks[7], this.output]);
      const inputs = block === 7 ? blocks.slice(2, 7).flat() : block ? blocks[block - 1] : [source];
      return bind(this.device, pipeline, [...inputs, blocks[block][index % 3]]);
    });
  }

  run(source) {
    if (this.source !== source) this.resize(source);
    const encoder = this.device.createCommandEncoder();
    const measuring = this.timer.begin();
    const pass = encoder.beginComputePass({ timestampWrites: this.timer.passWrites(measuring, measuring) });
    for (const [i, pipeline] of this.pipelines.entries()) {
      const size = i === this.pipelines.length - 1 ? this.output : source;
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, this.groups[i]);
      pass.dispatchWorkgroups(Math.ceil(size.width / 8), Math.ceil(size.height / 8));
    }
    pass.end();
    if (measuring) this.timer.resolve(encoder);
    this.device.queue.submit([encoder.finish()]);
    if (measuring) this.timer.submitted();
    return this.output;
  }

  release() {
    this.targets.forEach(item => item.destroy());
    this.output?.destroy();
    this.source = this.groups = null;
  }
}

class WebSRModel {
  needsBitmap = true;

  constructor(device, model, weights) {
    this.device = device;
    this.name = model.name;
    this.scale = model.scale;
    this.weights = weights;
  }

  // WebSR submits its own commands, sometimes in tiles. Bracket the entire
  // sequence on the same queue without changing the vendored runtime.
  mark(start) {
    const encoder = this.device.createCommandEncoder();
    encoder.beginComputePass({ timestampWrites: this.timer.passWrites(start, !start) }).end();
    if (!start) this.timer.resolve(encoder);
    this.device.queue.submit([encoder.finish()]);
  }

  async run(bitmap) {
    const width = bitmap.width * this.scale;
    const height = bitmap.height * this.scale;
    if (this.output?.width !== width || this.output.height !== height) {
      this.release();
      this.network = new WebSR({
        network_name: this.name, weights: this.weights, gpu: this.device, outputFormat: 'rgba16float',
      });
      this.output = texture(this.device, width, height, GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST);
    }
    const measuring = this.timer.begin();
    try {
      if (measuring && this.timer.usesTimestamps) this.mark(true);
      await this.network.render(bitmap, { output: this.output });
      if (measuring && this.timer.usesTimestamps) this.mark(false);
      if (measuring) this.timer.submitted();
    } catch (error) {
      if (measuring) this.timer.abort();
      throw error;
    }
    return this.output;
  }

  release() {
    // WebSR.destroy() destroys the device shared by both preview panels.
    this.network?.context?.cleanup();
    this.output?.destroy();
    this.network = this.output = null;
  }
}

/** Load only the selected experimental network and its local weights. */
export async function loadRGB(device, id) {
  const model = websrModels[id];
  if (model) {
    const weights = await readWebSRWeights(model, await asset(model.file));
    return new WebSRModel(device, model, weights);
  }
  const sources = await (await asset('anime4k.json')).json();
  const pipelines = await Promise.all(sources.map((code, index) => createComputePipeline(device, {
    label: 'Anime4K UL ' + index, code, entryPoint: 'computeMain',
  })));
  pipelines.push(await createComputePipeline(device, { label: 'Anime4K RGB', code: combine }));
  return new Anime4K(device, pipelines);
}
