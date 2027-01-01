// Framegen 2.7's browser backend owns the shared device, model cache and
// automatic quality ladder. Our ×2 scheduler consumes one output at a time.
(() => {
  const FSRX = (globalThis.FSRX ??= {});
  const url = path => chrome.runtime.getURL('vendor/framegen/' + path);
  const INPUTS = 7; // five queued frames, comparison reference and upload
  const OUTPUTS = 1;
  const BALANCED = 480;
  const TUNE_POLL_MS = 3000;

  function modelUrls(id) {
    return {
      graph: url('engine/graph' + id.slice(2) + '.json'),
      weights: url('engine/flyhigh' + id + '.bin'),
      manifest: url('engine/flyhigh' + id + '.json'),
    };
  }

  /** Create the backend without loading any weights until ×2 is requested. */
  async function createBackend(info) {
    const [api, mod, adapters] = await Promise.all([
      import(url('src/engine.js')),
      import(url('engine/flyhigh_web.js')),
      import(url('engine/adapters.js')),
    ]);
    try {
      await mod.default({ module_or_path: url('engine/flyhigh_web_bg.wasm') });
    } catch (err) {
      throw new Error('Не удалось запустить WebAssembly на этой странице', { cause: err });
    }
    const engine = await mod.FhEngine.create({});
    const name = FSRX.gpu.describeAdapter(engine.device().adapterInfo) || FSRX.gpu.describeAdapter(info);
    const urls = { [api.MODEL]: modelUrls(api.MODEL), [api.LIGHT_MODEL]: modelUrls(api.LIGHT_MODEL) };
    const Backend = backendClass(api);
    return new Backend(mod, adapters, engine, urls, name);
  }

  function backendClass(api) {
    const { MODEL, LIGHT_MODEL, stageStore, tuneStore } = api;

    return class Backend extends api.EngineBackend {
      preparation = null;
      warmup = Promise.resolve();
      tuning = new Set();

      streamOptions(spec) {
        // Always classify holds so animation can be toggled without rebuilding.
        return { ...super.streamOptions(spec), inputs: INPUTS, outputs: OUTPUTS };
      }

      sessionOptions(spec) {
        const options = super.sessionOptions(spec);
        if (!this.autoStage(spec) && spec.height > spec.width) {
          // The fixed 480p rung must rotate with portrait footage too.
          const [long, short] = api.SIZES[spec.res];
          options.internal = [Math.min(short, spec.width), Math.min(long, spec.height)];
          options.fastRender = options.linearT = spec.width > short || spec.height > long;
        }
        return options;
      }

      prepare() {
        if (!this.preparation) {
          this.preparation = Promise.all([stageStore.load(), tuneStore.load(), this.precompile()]);
          this.preparation.catch(() => { this.preparation = null; });
        }
        return this.preparation;
      }

      /** Device error scopes are a stack. Serialize overlapping warm-ups on resize. */
      enqueueWarmup(task) {
        const work = this.warmup.then(task);
        // The caller handles failures. Keep the queue available for a later stream.
        this.warmup = work.catch(() => undefined);
        return work;
      }

      async specFor(width, height, light) {
        await this.prepare();
        if (this.freed) throw new Error('Устройство WebGPU отключено');
        const integrated = api.isIntegrated(this.name);
        const spec = { width, height, integrated, res: BALANCED, guard: true, held: true,
          render: 'bicubic', repair: 0, video: false };
        spec.stage = stageStore.get(this.stageKey(spec));
        spec.model = light || integrated || spec.stage?.model === LIGHT_MODEL ? LIGHT_MODEL : MODEL;
        spec.models = spec.model === MODEL && this.autoStage(spec) ? [MODEL, LIGHT_MODEL] : [spec.model];
        await Promise.all(spec.models.map(id => this.loadModel(id)));
        spec.tune = tuneStore.get(this.tuneKey(spec));
        return spec;
      }

      /** Record only a newly timed or slower stage, preserving the daily expiry. */
      remember(spec, report) {
        spec.model = spec.models[report.model_index ?? 0];
        const key = this.stageKey(spec);
        const known = stageStore.get(key);
        const iterations = report.precise_motion ? report.precise_iterations : 0;
        const lines = report.internal_height;
        if ((this.autoStage(spec) || (!spec.integrated && spec.model === LIGHT_MODEL))
          && (!known || known.model !== spec.model || iterations < known.iterations || lines < known.lines)) {
          stageStore.put(key, { model: spec.model, iterations, lines, at: Date.now() })
            .catch(err => console.warn('[FSRCNNX] stage cache', err));
        }
        this.rememberKernels().catch(err => console.warn('[FSRCNNX] kernel cache', err));
      }

      /** A tune can occupy the GPU for seconds. Only run it during a pause. */
      scheduleTune(spec, isIdle) {
        const key = this.tuneKey(spec);
        if (!this.timestamps || tuneStore.get(key) || this.tuning.has(key)) return 0;
        const timer = setInterval(() => {
          if (!this.freed && !isIdle()) return;
          clearInterval(timer);
          if (this.freed || this.tuning.has(key) || tuneStore.get(key)) return;
          this.tuning.add(key);
          this.autotune(spec)
            .then(table => table && tuneStore.put(key, table))
            .catch(err => console.warn('[FSRCNNX] autotune', err))
            .finally(() => this.tuning.delete(key));
        }, TUNE_POLL_MS);
        return timer;
      }
    };
  }

  FSRX.framegen = { createBackend, backendClass, INPUTS, OUTPUTS };
})();
