import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';

const PORT = 4321;
const BASE_URL = `http://127.0.0.1:${PORT}`;
let serverProcess;

test.before(async () => {
  serverProcess = spawn('node', ['server.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(PORT),
      OPENAI_API_KEY: '',
      ELEVENLABS_API_KEY: '',
      TTS_MODE: 'none',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE_URL}/api/health`);
      if (response.ok) {
        return;
      }
    } catch {}
    await delay(200);
  }

  throw new Error('Test server did not become ready in time');
});

test.after(async () => {
  if (!serverProcess) return;
  serverProcess.kill('SIGTERM');
  await delay(250);
});

test('heuristic pause hint continues common clause tails', async () => {
  const result = await requestHint('En realidad', 'pause');
  assert.equal(result?.text, 'es que');
});

test('generic connector tails stay silent', async () => {
  const result = await requestHintWithMeta('porque', 'pause');
  assert.equal(result.type, 'hint:skipped');
  assert.match(result.payload.reason, /generic-connector-tail|no-hint/);
});

test('standalone greeting questions stay silent even with accents', async () => {
  const result = await requestHintWithMeta('Hola, ¿cómo estás?', 'manual');
  assert.equal(result.type, 'hint:skipped');
  assert.equal(result.payload.reason, 'no-hint');
});

test('pause hints only continue the final clause', async () => {
  const result = await requestHint('Hola. En realidad', 'pause');
  assert.equal(result?.text, 'es que');
});

test('pause requests require two new words after prior hint', async () => {
  const ws = await openSession();
  const messages = [];

  ws.send(JSON.stringify({ type: 'hint:request', payload: { reason: 'pause', force: true, transcript: 'En realidad' } }));
  messages.push(await waitForHintReady(ws));

  ws.send(JSON.stringify({ type: 'hint:request', payload: { reason: 'pause', force: false, transcript: 'En realidad' } }));
  const skipped = await waitForMessage(ws, 'hint:skipped');
  assert.equal(skipped.payload.reason, 'awaiting-more-speech');

  ws.close();
});

test('transcript updates do not emit hints by themselves', async () => {
  const ws = await openSession();
  ws.send(JSON.stringify({ type: 'transcript:update', payload: { transcript: 'eh eh', isFinal: true } }));

  const result = await Promise.race([
    waitForHintTerminal(ws).then((message) => ({ emitted: true, message })),
    delay(400).then(() => ({ emitted: false })),
  ]);

  assert.equal(result.emitted, false);
  ws.close();
});

async function requestHint(transcript, reason) {
  const result = await requestHintWithMeta(transcript, reason);
  return result?.payload ?? null;
}

async function requestHintWithMeta(transcript, reason) {
  const ws = await openSession();
  ws.send(JSON.stringify({ type: 'hint:request', payload: { reason, force: true, transcript } }));
  const result = await Promise.race([
    waitForHintTerminal(ws),
    delay(1200).then(() => null),
  ]);
  ws.close();
  return result;
}

async function openSession() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('session timeout')), 5000);
    ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'session:ready') {
        clearTimeout(timeout);
        resolve();
      }
    });
    ws.on('error', reject);
  });
  return ws;
}

function waitForHintReady(ws) {
  return waitForMessage(ws, 'hint:ready');
}

function waitForHintTerminal(ws) {
  return Promise.race([
    waitForMessage(ws, 'hint:ready'),
    waitForMessage(ws, 'hint:skipped'),
  ]);
}

function waitForMessage(ws, type) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), 5000);

    const listener = (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === type) {
        clearTimeout(timeout);
        ws.off('message', listener);
        resolve(message);
      }
    };

    ws.on('message', listener);
    ws.on('error', reject);
  });
}
