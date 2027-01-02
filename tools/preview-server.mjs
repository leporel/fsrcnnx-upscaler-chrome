import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { websrModels } from './preview/websr.mjs';

const root = new URL('../', import.meta.url);
const page = 'tools/preview.html';
const weights = new Set(Object.values(websrModels).map(model => 'tools/preview/models/' + model.file));
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.bin': 'application/octet-stream',
  '.glsl': 'text/plain; charset=utf-8',
  '.png': 'image/png',
};

function isPreviewAsset(path) {
  return path === page || path === 'tools/preview/test.png'
    || /^tools\/preview\/[\w-]+\.(mjs|css)$/.test(path)
    || /^tools\/preview\/models\/[\w-]+\.(glsl|json)$/.test(path)
    || weights.has(path)
    || /^extension\/vendor\/websr\/(websr\.js|cnn-(xs|s|m)\.bin|cnn-2x-(m|l)-an\.json)$/.test(path)
    || /^extension\/vendor\/liveactionsr\/(balanced|quality)\.json$/.test(path)
    || /^extension\/src\/(shared|content)\/[\w-]+\.js$/.test(path)
    || /^extension\/shaders\/[\w-]+\.glsl$/.test(path);
}

function openChrome(url) {
  const [command, ...args] = {
    win32: ['powershell.exe', '-NoProfile', '-Command', 'Start-Process', 'chrome.exe', url],
    darwin: ['open', '-a', 'Google Chrome', url],
  }[process.platform] ?? ['google-chrome', url];
  execFile(command, args, { windowsHide: true }, (error) => {
    if (error) console.warn(`Could not launch Chrome. Open ${url} manually.\n${error.message}`);
  });
}

const server = createServer(async (req, res) => {
  const path = req.url.slice(1).split('?')[0] || page;
  if (!isPreviewAsset(path)) return res.writeHead(404).end();
  try {
    const data = await readFile(new URL(path, root));
    res.writeHead(200, { 'Content-Type': types[extname(path)], 'Cache-Control': 'no-store' });
    res.end(data);
  } catch (error) {
    if (error.code === 'ENOENT') return res.writeHead(404).end();
    console.error(error);
    res.writeHead(500).end();
  }
});

export async function startPreview() {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/${page}`;
  return { server, url };
}

if (import.meta.main) {
  const { url } = await startPreview();
  console.info(`Preview: ${url}  (Ctrl+C to stop)`);
  if (!process.argv.includes('--no-open')) openChrome(url);
}
