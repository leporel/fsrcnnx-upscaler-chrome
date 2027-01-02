import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startPreview } from './preview-server.mjs';

const { values } = parseArgs({
  options: {
    crop: { type: 'string', default: '415,117,98,68' },
    split: { type: 'string', default: '47.4' },
    chrome: { type: 'string' },
  },
});
const [x, y, w, h] = values.crop.split(',').map(Number);
const split = Number(values.split) / 100;
if (!/^\d+,\d+,\d+,\d+$/.test(values.crop) || !w || !h || !(split > 0 && split < 1)) {
  throw new Error('Expected --crop x,y,width,height in source pixels and --split between 0 and 100 percent.');
}

const chrome = values.chrome ?? {
  win32: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
}[process.platform] ?? 'google-chrome';
const output = fileURLToPath(new URL('./preview/comparisons/', import.meta.url));

// Chrome's private DevTools pipe carries NUL-delimited JSON. Keep one command
// in flight so events and replies can be consumed in order.
async function capture(browser, url) {
  const input = browser.stdio[3];
  const chunks = browser.stdio[4].setEncoding('utf8')[Symbol.asyncIterator]();
  let buffer = '';
  let id = 0;
  let sessionId;
  async function receive() {
    while (!buffer.includes('\0')) {
      const chunk = await chunks.next();
      if (chunk.done) throw new Error('Chrome closed the debugging pipe.');
      buffer += chunk.value;
    }
    const end = buffer.indexOf('\0');
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    return message;
  }

  async function send(method, params = {}) {
    input.write(JSON.stringify({ id: ++id, method, params, sessionId }) + '\0');
    for (;;) {
      const message = await receive();
      if (message.id !== id) continue;
      if (message.error) throw new Error(message.error.message);
      return message.result;
    }
  }

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  sessionId = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await send('Page.enable');
  await send('Page.navigate', { url: url + '?export' });
  while ((await receive()).method !== 'Page.loadEventFired') continue;
  const crop = JSON.stringify({ x, y, w, h, split });
  const result = await send('Runtime.evaluate', {
    expression: `import('./preview/comparisons.mjs').then(module => module.comparisons(${crop}))`,
    awaitPromise: true, returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  await send('Browser.close');
  return result.result.value;
}

async function saveImages(images) {
  await mkdir(output, { recursive: true });
  const staging = await mkdtemp(join(output, '.export-'));
  try {
    const files = [];
    for (const [model, data] of Object.entries(images)) {
      const name = model.replaceAll('/', '-') + '.webp';
      if (!/^[\w-]+\.webp$/.test(name) || files.includes(name)) throw new Error('Invalid model filename: ' + name);
      execFileSync('ffmpeg', [
        '-v', 'error', '-i', 'pipe:0', '-c:v', 'libwebp', '-lossless', '1', '-pix_fmt', 'bgra', join(staging, name),
      ], { input: Buffer.from(data, 'base64'), windowsHide: true });
      files.push(name);
    }
    for (const name of files) await rename(join(staging, name), join(output, name));
    console.log(`Saved ${files.length} comparisons to ${output}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function generate(url) {
  const profile = await mkdtemp(join(tmpdir(), 'preview-chrome-'));
  const browser = spawn(chrome, [
    '--headless=new', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking',
    '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
  const timeout = setTimeout(() => browser.kill(), 300000);
  try {
    await once(browser, 'spawn');
    await saveImages(await capture(browser, url));
  } finally {
    clearTimeout(timeout);
    browser.stdio[3]?.destroy();
    browser.stdio[4]?.destroy();
    if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
      const exited = once(browser, 'exit');
      browser.kill();
      await exited;
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

const { server, url } = await startPreview();
try {
  await generate(url);
} finally {
  server.close();
}
