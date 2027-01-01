# Preview model sources

These files are local inputs for the comparison page. The extension package does not include them.

| Files | Source | License |
| --- | --- | --- |
| `art16.glsl`, `art.glsl`, `artDS.glsl` | [ArtCNN GLSL](https://github.com/Artoriuz/ArtCNN/tree/0837e5326e710f49e2ab0a8d995da0708047442e/GLSL) · C4F16, C4F32 and C4F32_DS respectively | MIT, see shader headers and ArtCNN.LICENSE |
| `cunny.glsl` | [CuNNy 4×32 B](https://github.com/funnyplanter/CuNNy/blob/906031bb00c15dd6a6bbbaa21c0eb0b724ca8437/results/CuNNy-4x32-B.glsl) · floating-point benchmark model | LGPL-3.0-or-later, see shader header, CuNNy.LICENSE and [GPL text](../../../extension/shaders/COPYING) |
| `anime4k.json` | [Anime4K-WebGPU CNNx2UL shaders](https://github.com/Anime4KWebBoost/Anime4K-WebGPU/tree/ad1ef0c010fd0d69371d0e2a340ab1bffc38d24b/src/pipelines/upscale/CNNx2UL/shaders) | MIT, see Anime4K-WebGPU.LICENSE and [Anime4K.LICENSE](../../../extension/vendor/websr/Anime4K.LICENSE) |
| `cnn-2x-s-an.json` | [Anime4K CNN 2× S via WebSR](https://github.com/sb2702/websr/tree/8137bb6ee69acd8f5327825b7684ad53058e6056/weights/anime4k) | MIT, see [Anime4K.LICENSE](../../../extension/vendor/websr/Anime4K.LICENSE) and [WebSR.LICENSE](../../../extension/vendor/websr/WebSR.LICENSE) |
| `cnn-l.bin`, `gan-*.bin` | [WebSR](https://github.com/sb2702/websr/tree/8137bb6ee69acd8f5327825b7684ad53058e6056) · weights/websr/ | MIT, see [WebSR.LICENSE](../../../extension/vendor/websr/WebSR.LICENSE) |
| `x4v3.bin` | [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) via [WebSR](https://github.com/sb2702/websr/tree/8137bb6ee69acd8f5327825b7684ad53058e6056/weights/realesrgan) | See Real-ESRGAN.LICENSE and [WebSR.LICENSE](../../../extension/vendor/websr/WebSR.LICENSE) |

The [shared WebSR runtime, CNN-XS, CNN-S, CNN-M and Anime4K CNN 2× M and L weights](../../../extension/vendor/websr/) come from the same WebSR revision.

The ArtCNN and CuNNy shader coefficients are read by `../weights.mjs`. The shared WebGPU implementation in [luma-cnn.js](../../../extension/src/content/luma-cnn.js) uses half-precision feature maps, FP16 products when supported and FP32 accumulation. The preview loads [LiveActionSR](../../../extension/vendor/liveactionsr/) directly from the extension, without the upstream player's optional grain or debanding.

The Anime4K JSON contains the 24 WGSL files in layer order (conv2d, conv2d1 through conv2d6, conv2dlast), each in channel order (tf, tf1, tf2). The preview combines pixel shuffle and residual addition in one pass. WebSR runs the published GAN weights without optional per-video calibration.
