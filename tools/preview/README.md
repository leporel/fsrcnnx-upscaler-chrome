# A/B preview frame times

Run `node tools/preview-server.mjs` from the repository root and choose a local image or video. Each panel renders at its model's native scale. Both canvases fit the same comparison area. The header shows both resolutions when they differ.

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
