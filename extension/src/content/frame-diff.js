// FlyHigh detects held drawings on a sparse grid. Skipping a real frame
// needs a stricter check so a small change (a blink, for example) survives.
(() => {
  const FSRX = (globalThis.FSRX ??= {});
  const { createComputePipeline } = FSRX.gpu;

  // Each grid point covers an 8x8 block, read completely with 16 bilinear
  // taps, each averaging one 2x2 texel quad (the averaging damps codec noise).
  const BLOCK = 8;
  const RESULT_BYTES = 8;
  // Fixed-point scale for summing per-point differences with u32 atomics.
  // 4K gives ~130k points: 130k * 1024 stays far below 2^32.
  const SUM_SCALE = 1024;
  // A block counts as touched when any single quad changed by more than this
  // (16/255). Codec noise on a re-encoded duplicate stays below it after 2x2
  // averaging, while line art moving even a few pixels (a mouth flap, a blink)
  // changes by far more. The peak, not the mean, keeps such small changes
  // from being diluted by the rest of the block.
  const PEAK_CHANGE = 16 / 255;
  // Duplicate: not a single block touched. A mouth flap at 720p spans only one
  // or two blocks, so any allowance would let it through; mistaking motion for
  // a duplicate drops a real drawing from the output, while the opposite only
  // costs a redundant in-between.
  const DUP_MEAN = 1 / 255;
  // Readbacks in flight; with all of them busy a frame is left unclassified
  // and the scheduler treats it as motion.
  const STAGING_BUFFERS = 3;
  const MAX_CACHED_PAIRS = 16;
  const WORKGROUP = 8;

  const SHADER = `
@group(0) @binding(0) var prevTex: texture_2d<f32>;
@group(0) @binding(1) var curTex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var<storage, read_write> result: array<atomic<u32>, 2>;
var<workgroup> wgSum: atomic<u32>;
var<workgroup> wgTouched: atomic<u32>;

@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_index) li: u32) {
  let dims = textureDimensions(curTex);
  let grid = (dims + ${BLOCK - 1}u) / ${BLOCK}u;
  if (gid.x < grid.x && gid.y < grid.y) {
    let base = vec2f(gid.xy * ${BLOCK}u);
    let size = vec2f(dims);
    var sum = 0.0;
    var peak = 0.0;
    for (var ty = 0; ty < 4; ty++) {
      for (var tx = 0; tx < 4; tx++) {
        // Centre of a 2x2 quad: the bilinear tap averages its four texels.
        let uv = (base + vec2f(f32(tx) * 2.0 + 1.0, f32(ty) * 2.0 + 1.0)) / size;
        let a = textureSampleLevel(prevTex, samp, uv, 0.0).rgb;
        let b = textureSampleLevel(curTex, samp, uv, 0.0).rgb;
        let delta = abs(a - b);
        let d = max(delta.r, max(delta.g, delta.b));
        sum += abs(dot(a - b, vec3f(0.2126, 0.7152, 0.0722)));
        peak = max(peak, d);
      }
    }
    let mean = sum / 16.0;
    atomicAdd(&wgSum, u32(round(mean * ${SUM_SCALE}.0)));
    if (peak > ${PEAK_CHANGE}) { atomicAdd(&wgTouched, 1u); }
  }
  workgroupBarrier();
  if (li == 0u) {
    atomicAdd(&result[0], atomicLoad(&wgSum));
    atomicAdd(&result[1], atomicLoad(&wgTouched));
  }
}`;

  class FrameDiff {
    /** @param {GPUDevice} device */
    constructor(device) {
      this.device = device;
      this.pipeline = null;
      this.result = device.createBuffer({
        label: 'frame-diff',
        size: RESULT_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      this.staging = Array.from({ length: STAGING_BUFFERS }, () => ({
        busy: false,
        buffer: device.createBuffer({ size: RESULT_BYTES, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
      }));
      this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
      this.groups = new Map();
      this.destroyed = false;
    }

    async init() {
      this.pipeline = await createComputePipeline(this.device, { label: 'frame-diff', code: SHADER });
    }

    /** Resolves false if no readback is available, preserving the real frame. */
    async identical(prev, cur) {
      const slot = this.staging.find((s) => !s.busy);
      if (!slot) return false;
      slot.busy = true;
      const { width, height } = cur.texture;
      const gridW = Math.ceil(width / BLOCK);
      const gridH = Math.ceil(height / BLOCK);
      const encoder = this.device.createCommandEncoder();
      encoder.clearBuffer(this.result);
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, this.bindGroup(prev, cur));
      pass.dispatchWorkgroups(Math.ceil(gridW / WORKGROUP), Math.ceil(gridH / WORKGROUP));
      pass.end();
      encoder.copyBufferToBuffer(this.result, 0, slot.buffer, 0, RESULT_BYTES);
      this.device.queue.submit([encoder.finish()]);
      const points = gridW * gridH;
      try {
        await slot.buffer.mapAsync(GPUMapMode.READ);
        const [sum, touched] = new Uint32Array(slot.buffer.getMappedRange());
        slot.buffer.unmap();
        return touched === 0 && sum / SUM_SCALE / points < DUP_MEAN;
      } catch (err) {
        if (!this.destroyed) throw err;
        return false;
      } finally {
        slot.busy = false;
      }
    }

    /** Bind groups per (prev, cur) texture pair; frames rotate through a small pool. */
    bindGroup(prev, cur) {
      const key = `${prev.id}|${cur.id}`;
      let group = this.groups.get(key);
      if (!group) {
        if (this.groups.size >= MAX_CACHED_PAIRS) this.groups.clear();
        group = this.device.createBindGroup({
          layout: this.pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: prev.texture.createView() },
            { binding: 1, resource: cur.texture.createView() },
            { binding: 2, resource: this.sampler },
            { binding: 3, resource: { buffer: this.result } },
          ],
        });
        this.groups.set(key, group);
      }
      return group;
    }

    /** Forgets bind groups (call when pool textures are reallocated). */
    clearCache() {
      this.groups.clear();
    }

    destroy() {
      this.destroyed = true;
      this.groups.clear();
      this.result.destroy();
      this.staging.forEach((s) => s.buffer.destroy());
    }
  }

  FSRX.FrameDiff = FrameDiff;
})();
