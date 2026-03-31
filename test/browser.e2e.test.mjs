import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const CHROME_PATH =
  process.env.PLAYWRIGHT_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

let serverProcess;
let browser;
let port;
let baseUrl;

test.before(async () => {
  port = await getFreePort();
  baseUrl = `http://127.0.0.1:${port}`;

  serverProcess = spawn('node', ['server.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      OPENAI_API_KEY: '',
      ELEVENLABS_API_KEY: '',
      TTS_MODE: 'none',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) {
        browser = await chromium.launch({
          executablePath: CHROME_PATH,
          headless: true,
        });
        return;
      }
    } catch {}
    await delay(200);
  }

  throw new Error('E2E server did not become ready in time');
});

test.after(async () => {
  await browser?.close();
  if (!serverProcess) return;
  serverProcess.kill('SIGTERM');
  await delay(250);
});

test('manual transcript updates the UI and returns a hint', async () => {
  const page = await browser.newPage();
  await page.goto(baseUrl);

  await page.waitForFunction(() => {
    const status = document.querySelector('#status')?.textContent || '';
    return status.includes('Ready.');
  });

  await page.fill('#manualTranscript', 'Hola. En realidad');
  await page.click('#manualTranscriptBtn');

  await page.waitForFunction(() => {
    return document.querySelector('#hintText')?.textContent?.trim() === 'es que';
  });

  assert.equal(await page.textContent('#finalTranscript'), 'Hola. En realidad');
  assert.equal(await page.textContent('#hintText'), 'es que');
  assert.equal(await page.textContent('#hintReason'), 'manual');
  assert.equal(await page.textContent('#hintMode'), 'heuristic');

  await page.close();
});

test('manual no-hint path keeps the waiting state and logs the skip', async () => {
  const page = await browser.newPage();
  await page.goto(baseUrl);

  await page.waitForFunction(() => {
    const status = document.querySelector('#status')?.textContent || '';
    return status.includes('Ready.');
  });

  await page.fill('#manualTranscript', 'Hola, ¿cómo estás?');
  await page.click('#manualTranscriptBtn');

  await page.waitForFunction(() => {
    return Array.from(document.querySelectorAll('#events li')).some((item) =>
      item.textContent?.includes('Hint skipped: no-hint')
    );
  });

  assert.equal(await page.textContent('#hintText'), 'Waiting for a trigger.');

  await page.close();
});

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const freePort = typeof address === 'object' && address ? address.port : null;
      probe.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        if (!freePort) {
          reject(new Error('Could not allocate a free port'));
          return;
        }

        resolve(freePort);
      });
    });
  });
}
