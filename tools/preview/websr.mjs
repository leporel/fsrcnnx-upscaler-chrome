function network(name, size, scale = 2, suffix = '.bin') {
  const file = name.split('/')[1] + suffix;
  return { family: 'rgb', name, file, scale, label: `${name} (${scale}×, ${size})` };
}

/** Local WebSR networks available in both comparison panels. */
export const websrModels = {
  'cnn-2x-s-an': network('anime4k/cnn-2x-s', '14 KB', 2, '-an.json'),
  'cnn-l': network('websr/cnn-l', '364 KB'),
  gan: network('websr/gan-s', '17 MB'),
  'gan-m': network('websr/gan-m', '16 MB'),
  x4v3: network('realesrgan/x4v3', '4.9 MB', 4),
};

/** Decode the selected model's weights in the format expected by WebSR. */
export async function readWebSRWeights(model, response) {
  const source = model.file.endsWith('.bin') ? await response.arrayBuffer() : await response.text();
  return FSRX.WebSRCNN.parseWeights(model.name, source);
}
