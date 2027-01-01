// GPU texture adapter for the pinned WebSR CNNs. The public render() API
// accepts DOM media, while frame generation supplies an existing GPUTexture.
(() => {
  const FSRX = globalThis.FSRX;
  // [layer, input] pairs from each network's feedForward. The display layer
  // also needs the source image for its residual connection.
  const animeL = [[0, 0], [1, 0], [-1, 3]];
  const bindings = {
    'anime4k/cnn-2x-m': [[0, 0], [-1, 3]],
    'anime4k/cnn-2x-l': animeL,
    'websr/cnn-xs': [[0, 0], [-1, 1]],
    'websr/cnn-s': animeL,
    'websr/cnn-m': [[0, 0], [1, 0], [2, 0], [3, 0], [-1, 3]],
  };

  class WebSRCNN {
    /** Decode Anime4K JSON or WebSR binary weights from the worker or preview. */
    static parseWeights(id, source) {
      if (typeof source === 'string') {
        const weights = JSON.parse(source);
        if (weights?.name !== id || !weights.layers) throw new Error(`Invalid WebSR weights for ${id}`);
        return weights;
      }
      const bytes = source instanceof ArrayBuffer ? source : Uint8Array.from(source).buffer;
      return WebSR.parseBinaryWeights(bytes);
    }

    constructor(device, id, weights) {
      this.device = device;
      this.params = { gpu: device, network_name: id, weights, outputFormat: 'rgba16float' };
      this.bindings = bindings[id];
    }

    resize({ width, height }) {
      this.release();
      this.runtime = new WebSR(this.params);
      // WebSR constructors use a global context. Each instance retains its
      // own reference after setup, so don't keep the last session alive.
      const previous = globalThis.context;
      try {
        this.runtime.setup({ width, height });
      } finally {
        globalThis.context = previous;
      }
      const { context, renderer, processResolution, scale } = this.runtime;
      this.output = context.texture('prediction', {
        width: width * scale, height: height * scale, format: context.outputFormat,
      });
      if (!renderer.isTiling()) return;
      this.input = context.texture('sourceTile', { format: 'rgba8unorm' });
      this.tile = context.texture('predictionTile', {
        width: processResolution.width * scale, height: processResolution.height * scale,
        format: context.outputFormat,
      });
      this.clear = { colorAttachments: [{ view: this.input.createView(), loadOp: 'clear', storeOp: 'store' }] };
    }

    predict(input, output) {
      const { network } = this.runtime;
      network.bindInput(input, output, this.bindings);
      for (const layer of network.layers) layer.run();
    }

    /** Submit each padded tile in queue order and return the native 2× texture. */
    runRGB(source) {
      const size = this.runtime?.resolution;
      if (!this.output || size.width !== source.width || size.height !== source.height) this.resize(source);
      if (!this.tile) {
        this.predict(source, this.output);
        return this.output;
      }
      for (const tile of this.runtime.renderer.tiles) {
        const upload = this.device.createCommandEncoder();
        upload.beginRenderPass(this.clear).end();
        upload.copyTextureToTexture(
          { texture: source, origin: [tile.srcX, tile.srcY] },
          { texture: this.input }, [tile.srcW, tile.srcH],
        );
        this.device.queue.submit([upload.finish()]);
        this.predict(this.input, this.tile);
        const stitch = this.device.createCommandEncoder();
        stitch.copyTextureToTexture(
          { texture: this.tile, origin: [tile.cropX, tile.cropY] },
          { texture: this.output, origin: [tile.dstX, tile.dstY] }, [tile.dstW, tile.dstH],
        );
        this.device.queue.submit([stitch.finish()]);
      }
      return this.output;
    }

    release() {
      // WebSR.destroy() would destroy the device shared by all sessions.
      this.runtime?.context?.cleanup();
      this.runtime = this.input = this.tile = this.output = this.clear = null;
    }

    destroy() {
      this.release();
    }
  }

  FSRX.WebSRCNN = WebSRCNN;
})();
