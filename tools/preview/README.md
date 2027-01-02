# A/B preview

Run `node tools/preview-server.mjs` from the repository root. The preview opens [test.png](test.png) by default. Choose a local image or video to replace it. Each panel renders at its model's native scale. Both canvases fit the same comparison area. The header shows both resolutions when they differ.

[Compare eye crops](#eye-crops) · [View GPU timings](#gpu-time-per-frame-at-1280--720)

Each panel has two independent grain controls. **Grain Recovery** brings back source texture lost during upscaling. **Film Grain** generates fine noise at the output resolution, even on a clean source. Both favor midtones and reset to 0% with every preset. At matching output sizes, both panels share the same synthetic pattern for a given frame.

## GPU time per frame at 1280 × 720

Measured on an NVIDIA GeForce RTX 3080 with driver 621.14, Windows, headless Chrome 159.0.8154.113 and WebGPU with shader-f16 and timestamp queries enabled. Lower values are faster. A 60 fps stream allows 16.67 ms for the entire frame, including work outside these measurements.

| Model | Output | Median (ms) | P95 (ms) |
| --- | --- | ---: | ---: |
| Original (baseline) | 2× | 0.07 | 0.13 |
| FSRCNNX 8 | 2× | 0.59 | 1.51 |
| FSRCNNX 16 | 2× | 2.36 | 5.57 |
| FSRCNNX 16 Anime | 2× | 2.39 | 5.24 |
| LiveActionSR Balanced | 2× | 10.52 | 14.48 |
| LiveActionSR Quality | 2× | 41.09 | 48.04 |
| ArtCNN C4F16 | 2× | 10.19 | 14.75 |
| ArtCNN C4F32 | 2× | 41.88 | 44.43 |
| ArtCNN C4F32 DS | 2× | 41.88 | 48.37 |
| CuNNy 4×32 B | 2× | 32.87 | 37.22 |
| Anime4K CNN UL | 2× | 3.44 | 6.88 |
| anime4k/cnn-2x-m | 2× | 2.59 | 6.16 |
| anime4k/cnn-2x-l | 2× | 8.49 | 12.52 |
| websr/cnn-xs | 2× | 2.65 | 4.98 |
| websr/cnn-s | 2× | 6.49 | 12.39 |
| websr/cnn-m | 2× | 24.44 | 27.53 |
| websr/cnn-l | 2× | 101.19 | 107.74 |
| websr/gan-s | 2× | 345.70 | 361.23 |
| websr/gan-m | 2× | 598.80 | 616.24 |
| realesrgan/x4v3 | 4× | 8448.18 | 8545.24 |

## Measurement method

- The input was the [parity test frame](../parity/test-frame.png) drawn onto a 1280 × 720 canvas. Side A ran the selected model with Catmull-Rom scaling, zero sharpness and zero anti-ringing. Side B stayed on Original.
- Each 2× output was 2560 × 1440. Real-ESRGAN renders 5120 × 2880 at 4×, four times as many output pixels.
- The extension's GPU texture adapter runs Anime4K CNN 2× (M, L) and WebSR CNN (XS, S, M). The preview-only WebSR models take an ImageBitmap.
- After five warm-up frames, the benchmark collected 30 valid GPU samples per model, waiting for the queue after each frame. P95 is the 29th value in ascending order. The live preview displays a smoothed average.
- Each sample includes side A's processing and compositing passes plus the separate RGB network pass when applicable. It excludes side B, shared input upload, decoding and browser presentation. Playback speed also depends on those costs and GPU load.

## Eye crops

**A (left)** comes directly from [test.png](test.png). **B (right)** comes from the model's full-frame 2× or 4× output. The exporter crops both frames at the same source coordinates, enlarges each crop with nearest-neighbor sampling and joins them at the divider. Sharpness, anti-ringing, grain recovery and film grain are off. Open the lossless WebPs at full size to see individual pixels.

### Regenerate the comparisons

Replace `tools/preview/test.png` and run this command from the repository root with Node.js 22.18+ or 24.2+, Chrome with WebGPU and FFmpeg with `libwebp` on your PATH.

```sh
node tools/generate-previews.mjs
```

The default eye crop starts at (415, 117) and spans 98 × 68 source pixels. The output is 768 pixels wide with proportional height (533 pixels for this crop). The divider sits at 47.4% of the width.

Use `--crop x,y,width,height` in pixels from the top-left corner of the source and `--split` in percent. For example, to center the divider on a wider crop, run

```sh
node tools/generate-previews.mjs --crop 398,108,128,88 --split 50
```

The command replaces the WebPs in [comparisons/](comparisons/) once every model has rendered and encoded. Use `--chrome "path/to/chrome"` to select a different Chrome executable.

| Model | A · Original │ B · Model |
| --- | --- |
| FSRCNNX 8 | ![Original vs FSRCNNX 8](comparisons/fsrcnnx-8.webp) |
| FSRCNNX 16 | ![Original vs FSRCNNX 16](comparisons/fsrcnnx-16.webp) |
| FSRCNNX 16 Anime | ![Original vs FSRCNNX 16 Anime](comparisons/fsrcnnx-16-anime.webp) |
| LiveActionSR Balanced | ![Original vs LiveActionSR Balanced](comparisons/liveactionsr-balanced.webp) |
| LiveActionSR Quality | ![Original vs LiveActionSR Quality](comparisons/liveactionsr-quality.webp) |
| ArtCNN C4F16 | ![Original vs ArtCNN C4F16](comparisons/art16.webp) |
| ArtCNN C4F32 | ![Original vs ArtCNN C4F32](comparisons/art32.webp) |
| ArtCNN C4F32 DS | ![Original vs ArtCNN C4F32 DS](comparisons/artDS.webp) |
| CuNNy 4×32 B | ![Original vs CuNNy 4×32 B](comparisons/cunny.webp) |
| Anime4K CNN UL | ![Original vs Anime4K CNN UL](comparisons/anime4k.webp) |
| anime4k/cnn-2x-s | ![Original vs Anime4K S](comparisons/cnn-2x-s-an.webp) |
| anime4k/cnn-2x-m | ![Original vs Anime4K M](comparisons/anime4k-cnn-2x-m.webp) |
| anime4k/cnn-2x-l | ![Original vs Anime4K L](comparisons/anime4k-cnn-2x-l.webp) |
| websr/cnn-xs | ![Original vs WebSR CNN XS](comparisons/websr-cnn-xs.webp) |
| websr/cnn-s | ![Original vs WebSR CNN S](comparisons/websr-cnn-s.webp) |
| websr/cnn-m | ![Original vs WebSR CNN M](comparisons/websr-cnn-m.webp) |
| websr/cnn-l | ![Original vs WebSR CNN L](comparisons/cnn-l.webp) |
| websr/gan-s | ![Original vs WebSR GAN S](comparisons/gan.webp) |
| websr/gan-m | ![Original vs WebSR GAN M](comparisons/gan-m.webp) |
| realesrgan/x4v3 | ![Original vs Real-ESRGAN 4×](comparisons/x4v3.webp) |
