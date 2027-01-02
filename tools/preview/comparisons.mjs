import { comparisonSource, renderComparison } from './preview.mjs';

const width = 768;

export async function comparisons({ x, y, w, h, split }) {
  const { source, models } = comparisonSource();
  if (x + w > source.width || y + h > source.height) {
    throw new Error(`Crop exceeds the ${source.width} × ${source.height} source. Set --crop x,y,width,height.`);
  }
  const output = document.createElement('canvas');
  output.width = width;
  output.height = Math.round(width * h / w);
  if (!output.height || output.height > 16384) throw new Error('Unsupported output height: ' + output.height);
  const ctx = output.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  const divider = Math.round(width * split);

  function drawCrop(canvas) {
    const scale = canvas.width / source.width;
    ctx.drawImage(canvas, x * scale, y * scale, w * scale, h * scale, 0, 0, width, output.height);
  }

  drawCrop(source);
  const images = {};
  for (const id of models) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(divider, 0, width - divider, output.height);
    ctx.clip();
    await renderComparison(id, drawCrop);
    ctx.restore();
    ctx.fillStyle = '#24272c';
    ctx.fillRect(divider - 3, 0, 6, output.height);
    ctx.fillStyle = 'white';
    ctx.fillRect(divider - 1, 0, 2, output.height);
    const url = output.toDataURL('image/png');
    if (!url.startsWith('data:image/png;base64,')) throw new Error('Canvas export failed for ' + id);
    images[id] = url.split(',')[1];
  }
  return images;
}
