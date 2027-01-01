import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';

const root = new URL('../', import.meta.url);
const page = 'tools/preview.html';
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.glsl': 'text/plain; charset=utf-8',
  '.png': 'image/png',
};

function isPreviewAsset(path) {
  return path === page || path === 'test.png'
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

server.listen(0, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}/${page}`;
  console.info(`Preview: ${url}  (Ctrl+C to stop)`);
  if (!process.argv.includes('--no-open')) openChrome(url);
});
