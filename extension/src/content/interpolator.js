// The scheduler owns references to FlyHigh input slots. Delay pair work until
// a mid is actually due, so cuts and duplicates don't run the network.
(() => {
  const FSRX = (globalThis.FSRX ??= {});
  const { INPUTS, OUTPUTS } = FSRX.framegen;
  const { scoped } = FSRX.gpu;

  class Interpolator {
    constructor(gpu, { isIdle, onMeasure }) {
      this.gpu = gpu;
      this.device = gpu.device;
      this.backend = gpu.framegen;
      this.isIdle = isIdle;
      this.onMeasure = onMeasure;
      this.srcW = 0;
      this.srcH = 0;
      this.epoch = 0;
      this.stream = null;
      this.model = null;
      this.error = gpu.framegenError;
      this.pool = [];
      this.inUse = [];
      this.prev = null;
      this.generation = 0;
      this.diff = new FSRX.FrameDiff(this.device);
      this.diffReady = this.diff.init().catch(err => { this.error = err; });
      this.tuneTimer = 0;
      this.destroyed = false;
    }

    get ready() {
      return !!this.stream;
    }

    get textureBytes() {
      return this.ready ? this.srcW * this.srcH * 4 * (INPUTS + OUTPUTS) : 0;
    }

    /** Caller releases queued frames before changing size or model. */
    setSourceSize(width, height, light = false) {
      if (this.destroyed || this.error || !width || !height) return;
      if (!light && width === this.srcW && height === this.srcH) return;
      this.closeStream();
      this.srcW = width;
      this.srcH = height;
      const epoch = ++this.epoch;
      this.backend.enqueueWarmup(() => this.open(width, height, light, epoch)).catch(err => {
        if (epoch === this.epoch) this.error = err;
      });
    }

    async open(width, height, light, epoch) {
      if (epoch !== this.epoch) return;
      const backend = this.backend;
      const spec = await backend.specFor(width, height, light);
      await this.diffReady;
      if (epoch !== this.epoch || this.error) return;
      try {
        await this.warmUp(spec, epoch);
      } catch (err) {
        if (spec.model !== 'fg2' || epoch !== this.epoch || backend.freed) throw err;
        console.warn('[FSRCNNX] FG2 warm-up failed, trying FG2s', err);
        const fallback = await backend.specFor(width, height, true);
        if (epoch === this.epoch) await this.warmUp(fallback, epoch);
      }
    }

    async warmUp(spec, epoch) {
      const backend = this.backend;
      // settlePrecise borrows the stream across several tasks. A resize or
      // teardown may invalidate it, but freeing it must wait for that borrow.
      let stream;
      try {
        await scoped(this.device, async () => {
          stream = backend.openStream(spec);
          await backend.warmUp(stream);
        });
        if (epoch !== this.epoch) return;
        backend.remember(spec, stream.report());
        this.model = spec.model;
        this.source = new backend.adapters.VideoSource(this.device, stream);
        this.pool = Array.from({ length: INPUTS }, (_, id) => ({
          id, texture: stream.inputTexture(id), refs: 0, gen: 0, pts: 0,
        }));
        this.midTex = stream.outputTexture(0);
        this.tuneTimer = backend.scheduleTune(spec, this.isIdle);
        this.stream = stream;
      } finally {
        if (stream && this.stream !== stream) stream.free();
      }
    }

    /** Upload into a free input and classify against the previous arrival. */
    pushFrame(video, target, seq, onClass, skipDuplicates) {
      const { stream, inUse } = this;
      inUse.length = 0;
      for (const slot of this.pool) if (slot.refs) inUse.push(slot.id);
      const id = stream.nextInput(inUse);
      if (id < 0) return null;
      const slot = this.pool[id];
      this.source.write(id, video);
      slot.gen = ++this.generation;
      slot.pts = target.media * 1000;
      if (this.prev) {
        this.classify(this.prev, slot, skipDuplicates).then(cls => {
          if (stream === this.stream) onClass(target, seq, cls);
        }).catch(err => {
          if (stream === this.stream) this.error = err;
        });
        this.release(this.prev);
      }
      this.prev = slot;
      slot.refs = 2; // scheduler and comparison reference
      return slot;
    }

    async classify(prev, slot, skipDuplicates) {
      const classification = this.stream.classify(prev.id, slot.id);
      if (!skipDuplicates) return (await classification).kind;
      const [result, identical] = await Promise.all([classification, this.diff.identical(prev, slot)]);
      return identical ? 'dup' : result.kind;
    }

    release(slot) {
      slot.refs--;
    }

    dropPrev() {
      if (this.prev) this.release(this.prev);
      this.prev = null;
      this.pairA = this.pairB = 0;
      this.stream?.reset();
    }

    /** Discard stale timings after a resolution or model switch. */
    measure(kind, cost) {
      if (!cost) return;
      const stream = this.stream;
      cost.then(ms => {
        if (stream === this.stream && Number.isFinite(ms)) this.onMeasure(kind, ms);
      }).catch(err => {
        if (stream === this.stream) console.warn('[FSRCNNX] GPU timing', err);
      });
    }

    /** Generate a phase of a pair, preserving motion history only across adjacent pairs. */
    mid(a, b, t) {
      const { stream } = this;
      const timed = this.gpu.hasTimestamps;
      if (this.pairA !== a.gen || this.pairB !== b.gen) {
        if (this.pairB !== a.gen) {
          stream.reset();
          stream.pushIdle(a.id, a.pts);
        }
        const pair = timed ? stream.pushTimed(b.id, b.pts) : stream.push(b.id, b.pts);
        if (!pair.ready) throw new Error('Не удалось подготовить пару кадров');
        this.measure('prep', pair.cost);
        this.pairA = a.gen;
        this.pairB = b.gen;
      }
      let written;
      if (timed) {
        const result = stream.generateTimed(t, 0);
        written = result.written;
        this.measure('run', result.cost);
      } else {
        written = stream.generate(t, 0);
      }
      return written ? this.midTex : a.texture;
    }

    closeStream() {
      clearInterval(this.tuneTimer);
      this.diff.clearCache();
      this.dropPrev();
      this.stream?.free();
      this.stream = this.source = this.midTex = this.model = null;
      this.pool.length = 0;
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.epoch++;
      this.closeStream();
      this.diff.destroy();
    }
  }

  FSRX.Interpolator = Interpolator;
})();
