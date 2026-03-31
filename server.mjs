import 'dotenv/config';
import express from 'express';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import { WebSocketServer, WebSocket } from 'ws';
import OpenAI, { toFile } from 'openai';

const port = Number(process.env.PORT || 4317);
const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ server });

const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
const openaiHintModel = process.env.OPENAI_HINT_MODEL || 'gpt-4.1-nano';
const openaiHintTimeoutMs = Number(process.env.OPENAI_HINT_TIMEOUT_MS || 1400);
const elevenLabsApiKey = process.env.ELEVENLABS_API_KEY || '';
const elevenLabsVoiceId = process.env.ELEVENLABS_VOICE_ID || 'JBFqnCBsd6RMkjVDRZzb';
const configuredTtsMode = resolveTtsMode();
const sessions = new Map();

const fillerWords = new Set([
  'eh',
  'emm',
  'em',
  'este',
  'pues',
  'o sea',
  'osea',
  'bueno',
  'como',
  'like',
]);

const lowValueSingleWordHints = new Set([
  'bien',
  'mal',
  'si',
  'no',
  'gracias',
  'hola',
  'vale',
  'okay',
  'ok',
  'claro',
  'normal',
  'correcto',
]);

const replyLikeHints = new Set([
  'y tu',
  'bien gracias',
  'muy bien',
  'todo bien',
  'que tal',
  'bien y tu',
  'gracias y tu',
]);

const connectorHints = new Map([
  ['yo', ['creo que', 'pienso que', 'diria que']],
  ['es', ['muy importante', 'muy claro', 'una buena idea']],
  ['la', ['verdad es que', 'persona indicada', 'mejor opcion']],
  ['el', ['problema es', 'tema principal', 'punto clave']],
  ['para', ['empezar ahora', 'ser sincero', 'resolverlo juntos']],
  ['porque', ['al final', 'en realidad', 'tiene sentido']],
  ['si', ['claro que', 'totalmente de acuerdo', 'de acuerdo']],
  ['no', ['quiero decir', 'no exactamente', 'todavia no']],
  ['me', ['gustaria decir', 'parece que', 'sirve para']],
  ['quiero', ['decir que', 'explicar algo', 'proponer esto']],
  ['necesito', ['ayuda con', 'decir algo', 'mas tiempo']],
  ['gracias', ['por eso', 'por venir', 'de verdad']],
  ['hola', ['a todos', 'que tal', 'mucho gusto']],
  ['podemos', ['hacerlo ahora', 'verlo juntos', 'empezar hoy']],
  ['tengo', ['una idea', 'una pregunta', 'una duda']],
]);

const phraseHints = new Map([
  ['yo creo', 'que podemos'],
  ['yo pienso', 'que podemos'],
  ['creo que', 'podemos hacerlo'],
  ['pienso que', 'es mejor'],
  ['la verdad', 'es que'],
  ['por ejemplo', 'podemos verlo'],
  ['en realidad', 'es que'],
  ['es realidad', 'es que'],
  ['una idea', 'que tengo'],
  ['en mi familia', 'somos muy unidos'],
  ['en mi escuela', 'aprendo mucho'],
  ['en mi casa', 'somos varios'],
  ['en mi trabajo', 'hacemos de todo'],
  ['no tengo mucho', 'que decir'],
  ['tengo mucho', 'que decir'],
  ['pero complicado', 'de explicar'],
  ['muy complicado', 'de explicar'],
  ['una duda', 'que tengo'],
  ['tengo una', 'duda sobre'],
  ['me gustaria', 'decir que'],
  ['quiero decir', 'que'],
  ['tengo una', 'pregunta'],
  ['podemos', 'hacerlo'],
  ['si pero', 'tambien'],
  ['no pero', 'creo que'],
  ['gracias por', 'todo'],
  ['es una', 'buena idea'],
  ['el problema', 'es que'],
  ['la idea', 'seria'],
  ['yo diria', 'que'],
  ['lo que', 'pasa es'],
  ['lo importante', 'es'],
]);

app.use(express.json({ limit: '1mb' }));
app.use(express.static(new URL('./public/', import.meta.url).pathname));

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    openaiConfigured: Boolean(openai),
    openaiHintModel,
    elevenLabsConfigured: Boolean(elevenLabsApiKey),
    ttsMode: configuredTtsMode,
    sessions: sessions.size,
    transcriptionMode: elevenLabsApiKey ? 'elevenlabs-realtime' : openai ? 'openai-media-recorder' : 'browser-speech-recognition',
  });
});

app.post('/api/transcribe', async (req, res) => {
  if (!openai) {
    res.status(400).json({ error: 'OpenAI not configured' });
    return;
  }

  const audioBase64 = req.body?.audioBase64;
  const mimeType = req.body?.mimeType || 'audio/webm';
  const language = req.body?.language || 'es';

  if (!audioBase64) {
    res.status(400).json({ error: 'Missing audioBase64' });
    return;
  }

  try {
    const bytes = Buffer.from(audioBase64, 'base64');
    const extension = mimeType.includes('mp4')
      ? 'm4a'
      : mimeType.includes('mpeg') || mimeType.includes('mp3')
        ? 'mp3'
        : 'webm';
    const file = await toFile(bytes, `chunk.${extension}`, { type: mimeType });
    const transcription = await openai.audio.transcriptions.create({
      file,
      model: 'gpt-4o-mini-transcribe',
      language,
    });

    res.json({
      text: normalizeText(transcription.text || ''),
      rawText: transcription.text || '',
    });
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Unknown transcription error',
    });
  }
});

app.post('/api/tts', async (req, res) => {
  const text = normalizeHint(req.body?.text || '');
  if (!text) {
    res.status(400).json({ error: 'Missing text' });
    return;
  }

  try {
    if (configuredTtsMode === 'macos-say') {
      const audioBuffer = await synthesizeWithMacOsSay(text, req.body?.lang || 'es-ES');
      res.setHeader('content-type', 'audio/wav');
      res.setHeader('cache-control', 'no-store');
      res.send(audioBuffer);
      return;
    }

    if (!elevenLabsApiKey) {
      res.status(400).json({ error: 'No server-side TTS configured' });
      return;
    }

    const response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(elevenLabsVoiceId)}/stream?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': elevenLabsApiKey,
          'content-type': 'application/json',
          accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text,
          model_id: 'eleven_multilingual_v2',
          voice_settings: {
            stability: 0.35,
            similarity_boost: 0.65,
          },
        }),
      }
    );

    if (!response.ok) {
      const body = await response.text();
      res.status(502).json({ error: `ElevenLabs TTS failed: ${body}` });
      return;
    }

    const audioBuffer = Buffer.from(await response.arrayBuffer());
    res.setHeader('content-type', 'audio/mpeg');
    res.setHeader('cache-control', 'no-store');
    res.send(audioBuffer);
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Unknown ElevenLabs error',
    });
  }
});

app.get('/api/smoke/openai', async (_req, res) => {
  if (!openai) {
    res.status(400).json({ ok: false, error: 'OpenAI not configured' });
    return;
  }

  try {
    const hint = await generateHintWithOpenAI({
      transcript: 'hola me llamo nikita y en realidad me llamo',
      reason: 'manual',
    });
    res.json({ ok: true, hint });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error instanceof Error ? error.message : 'Unknown OpenAI error',
    });
  }
});

app.get('/api/smoke/elevenlabs', async (_req, res) => {
  if (!elevenLabsApiKey) {
    res.status(400).json({ ok: false, error: 'ElevenLabs not configured' });
    return;
  }

  try {
    const response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(elevenLabsVoiceId)}/stream?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': elevenLabsApiKey,
          'content-type': 'application/json',
          accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text: 'hola nikita',
          model_id: 'eleven_multilingual_v2',
        }),
      }
    );

    if (!response.ok) {
      const body = await response.text();
      res.status(502).json({ ok: false, error: body });
      return;
    }

    const audioBuffer = Buffer.from(await response.arrayBuffer());
    res.json({
      ok: true,
      bytes: audioBuffer.length,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error instanceof Error ? error.message : 'Unknown ElevenLabs error',
    });
  }
});

wss.on('connection', (socket) => {
  const sessionId = randomUUID();
  const session = createSession();
  sessions.set(sessionId, session);

  send(socket, {
    type: 'session:ready',
    payload: {
      sessionId,
      mode: openai ? 'openai' : 'heuristic',
      ttsMode: configuredTtsMode,
      transcriptionMode: elevenLabsApiKey ? 'elevenlabs-realtime' : openai ? 'openai-media-recorder' : 'browser-speech-recognition',
    },
  });

  socket.on('message', async (buffer) => {
    try {
      const message = JSON.parse(buffer.toString());
      await handleMessage(socket, session, message);
    } catch (error) {
      send(socket, {
        type: 'server:error',
        payload: {
          message: error instanceof Error ? error.message : 'Unknown server error',
        },
      });
    }
  });

  socket.on('close', () => {
    sessions.delete(sessionId);
  });
});

server.listen(port, () => {
  console.log(`Pocket Whisper localhost running at http://localhost:${port}`);
  console.log(`Hint mode: ${openai ? 'OpenAI-backed' : 'Heuristic fallback'}`);
  console.log(`TTS mode: ${configuredTtsMode}`);
});

function createSession() {
  return {
    transcript: '',
    rawTranscript: '',
    lastFinalTranscript: '',
    lastFinalRawTranscript: '',
    recentWords: [],
    lastHintAt: 0,
    lastHintTranscript: '',
    sttSocket: null,
  };
}

async function handleMessage(socket, session, message) {
  switch (message.type) {
    case 'transcript:update': {
      const rawTranscript = normalizeRawTranscript(message.payload?.transcript || '');
      const transcript = normalizeText(rawTranscript);
      const isFinal = Boolean(message.payload?.isFinal);
      if (!transcript) {
        return;
      }

      session.transcript = transcript;
      session.rawTranscript = rawTranscript;
      if (isFinal) {
        session.lastFinalTranscript = transcript;
        session.lastFinalRawTranscript = rawTranscript;
      }

      session.recentWords = lastWords(transcript, 12);
      return;
    }

    case 'hint:request': {
      const rawTranscript = normalizeRawTranscript(message.payload?.transcript || session.rawTranscript || session.transcript);
      const transcript = normalizeText(rawTranscript);
      const gate = canHint(session, {
        force: message.payload?.force,
        transcript,
      });

      if (!gate.ok) {
        send(socket, {
          type: 'hint:skipped',
          payload: gate,
        });
        return;
      }

      await emitHint(socket, session, {
        reason: message.payload?.reason || 'manual',
        transcript,
        rawTranscript,
      });
      return;
    }

    case 'stt:start': {
      await startElevenLabsRealtime(socket, session, {
        languageCode: message.payload?.languageCode || 'es',
      });
      return;
    }

    case 'stt:audio': {
      if (!session.sttSocket || session.sttSocket.readyState !== WebSocket.OPEN) {
        return;
      }

      session.sttSocket.send(
        JSON.stringify({
          message_type: 'input_audio_chunk',
          audio_base_64: message.payload?.audioBase64,
        })
      );
      return;
    }

    case 'stt:stop': {
      stopElevenLabsRealtime(session);
      return;
    }

    default:
      send(socket, {
        type: 'server:error',
        payload: { message: `Unknown message type: ${message.type}` },
      });
  }
}

function canHint(session, options = {}) {
  const transcript = normalizeText(options.transcript || session.transcript);

  if (!session.lastHintAt) {
    return { ok: true };
  }

  const wordsSinceLastHint = countNewWordsSince(session.lastHintTranscript, transcript);
  if (wordsSinceLastHint < 2) {
    return {
      ok: false,
      reason: 'awaiting-more-speech',
      wordsSinceLastHint,
      minWordsNeeded: 2,
      transcript,
    };
  }

  return { ok: true };
}

async function emitHint(socket, session, trigger) {
  const rawTranscript = normalizeRawTranscript(trigger.rawTranscript || session.rawTranscript || trigger.transcript || session.transcript);
  const transcript = normalizeText(rawTranscript);
  if (!transcript) {
    send(socket, {
      type: 'hint:skipped',
      payload: { reason: 'no-transcript' },
    });
    return;
  }

  const tailRaw = extractUnfinishedTail(rawTranscript);
  const tail = normalizeText(tailRaw);
  if (trigger.reason === 'pause' && !tail) {
    send(socket, {
      type: 'hint:skipped',
      payload: { reason: 'no-tail', transcript },
    });
    return;
  }

  let hint = null;
  let openAiResult = null;

  if (openai && trigger.reason !== 'repetition') {
    openAiResult = await Promise.race([
      generateHintWithOpenAI({
        transcript,
        rawTranscript,
        tail,
        tailRaw,
      }).catch((error) => ({
        status: 'api_error',
        error: error instanceof Error ? error.message : 'Unknown OpenAI error',
      })),
      wait(openaiHintTimeoutMs).then(() => ({
        status: 'timeout',
      })),
    ]);
    if (openAiResult?.status === 'ok') {
      hint = openAiResult.hint;
    }
  }

  if (!hint && openai && trigger.reason === 'pause' && isGenericConnectorTail(tail || transcript)) {
    send(socket, {
      type: 'hint:skipped',
      payload: { reason: 'generic-connector-tail', transcript },
    });
    return;
  }

  if (!hint && openai && trigger.reason === 'pause' && isPhraseFallbackStatus(openAiResult)) {
    hint = buildPhraseFallbackHint(transcript, tail || transcript);
  }

  if (!hint && openai && trigger.reason === 'pause') {
    const reason = mapOpenAiSkipReason(openAiResult);
    send(socket, {
      type: 'hint:skipped',
      payload: { reason, transcript },
    });
    return;
  }

  if (!hint) {
    hint = generateHeuristicHint(tail || transcript, trigger.reason);
  }

  if (!hint?.text) {
    send(socket, {
      type: 'hint:skipped',
      payload: { reason: 'no-hint', transcript },
    });
    return;
  }

  session.lastHintAt = Date.now();
  session.lastHintTranscript = transcript;

  send(socket, {
    type: 'hint:ready',
    payload: {
      text: hint.text,
      confidence: hint.confidence,
      mode: hint.mode,
      reason: trigger.reason,
      transcript,
    },
  });
}

async function generateHintWithOpenAI({ transcript, rawTranscript, tail, tailRaw }) {
  const rawContext = normalizeRawTranscript(rawTranscript || transcript);
  const rawTail = normalizeRawTranscript(tailRaw || tail || extractUnfinishedTail(rawContext));
  const prompt = `Continue the LAST unfinished fragment of this Spanish transcript with 1 to 2 words. Only output the continuation, no punctuation, no explanation.\n\nFull transcript: ${rawContext}\nLast unfinished fragment: ${rawTail}`;

  const request = {
    model: openaiHintModel,
    input: prompt,
    max_output_tokens: 16,
  };

  if (!openaiHintModel.startsWith('gpt-5')) {
    request.temperature = 0;
  }

  const response = await openai.responses.create(request);

  const rawText = response.output_text?.trim().toLowerCase() || '';
  const text = sanitizeHint(transcript, rawText);
  if (!rawText || rawText === 'null') {
    return {
      status: 'empty',
    };
  }

  if (!text || text === 'null') {
    return {
      status: 'rejected_by_filter',
    };
  }

  return {
    status: 'ok',
    hint: {
      text,
      confidence: 0.86,
      mode: 'openai',
    },
  };
}

function generateHeuristicHint(transcript, reason) {
  const clean = normalizeText(transcript);
  const words = lastWords(clean, 8);
  if (!words.length) {
    return null;
  }

  if (looksLikeStandaloneGreetingQuestion(clean)) {
    return null;
  }

  if (reason === 'pause' && isGenericConnectorTail(clean)) {
    return null;
  }

  const lastThree = words.slice(-3).join(' ');
  const lastTwo = words.slice(-2).join(' ');
  const lastOne = words.at(-1);
  const textFromPhrase = getPhraseHint(clean);

  let text = textFromPhrase;
  if (!text && connectorHints.has(lastOne)) {
    text = pick(connectorHints.get(lastOne));
  }

  if (!text && fillerWords.has(lastOne)) {
    text = pick(['a ver', 'o sea que', 'por ejemplo', 'en realidad']);
  }

  if (!text && reason === 'manual') {
    text = pick([
      'quiero decir',
      'mas bien',
      'lo que pasa es',
      'en realidad',
      'por ejemplo',
    ]);
  }

  if (!text && reason === 'pause' && looksIncompleteTail(words)) {
    text = pick([
      'que decir',
      'que contar',
      'quiero decir',
      'lo que pasa es',
      'por ejemplo',
      'en realidad',
    ]);
  }

  if (!text && reason === 'repetition') {
    text = 'quiero decir';
  }

  if (!text) {
    return null;
  }

  return {
    text: sanitizeHint(transcript, text),
    confidence: 0.55,
    mode: 'heuristic',
  };
}

function buildPhraseFallbackHint(transcript, tail) {
  const text = getPhraseHint(tail);
  if (!text) {
    return null;
  }

  const sanitized = sanitizeHint(transcript, text);
  if (!sanitized) {
    return null;
  }

  return {
    text: sanitized,
    confidence: 0.55,
    mode: 'heuristic',
  };
}

function sanitizeHint(transcript, text) {
  const clean = normalizeHint(text);
  if (!clean || clean === 'null') {
    return null;
  }

  if (shouldRejectHint(transcript, clean)) {
    return null;
  }

  return clean;
}

function shouldRejectHint(transcript, hint) {
  const hintWords = hint.split(' ').filter(Boolean);
  const transcriptWords = lastWords(transcript, 8);
  const lastWord = transcriptWords.at(-1) || '';
  const lastTwo = transcriptWords.slice(-2).join(' ');
  const lastThree = transcriptWords.slice(-3).join(' ');
  const recentPhrases = new Set();

  if (!hintWords.length) {
    return true;
  }

  if (looksLikeStandaloneGreetingQuestion(transcript)) {
    return true;
  }

  if (hint === lastWord || hint === lastTwo || hint === lastThree) {
    return true;
  }

  if (hintWords[0] === lastWord || hintWords[0] === transcriptWords.at(-2)) {
    return true;
  }

  for (let size = 1; size <= Math.min(4, transcriptWords.length); size += 1) {
    for (let start = 0; start <= transcriptWords.length - size; start += 1) {
      recentPhrases.add(transcriptWords.slice(start, start + size).join(' '));
    }
  }

  if (recentPhrases.has(hint)) {
    return true;
  }

  if (replyLikeHints.has(hint)) {
    return true;
  }

  if (hintWords.length === 1) {
    if (lowValueSingleWordHints.has(hint)) {
      return true;
    }

    if (!allowsSingleWordHint(transcript)) {
      return true;
    }
  }

  return false;
}

function allowsSingleWordHint(transcript) {
  return (
    /(me llamo|se llama|mi nombre es|soy|somos)$/u.test(transcript) ||
    /(no tengo|tengo|necesito|quiero|hay|falta|faltan|busco|veo|escucho)$/u.test(transcript) ||
    /(?:el|la|los|las|un|una|mi|mis|tu|tus|su|sus|este|esta|estos|estas)\s+\p{L}+(?:\s+de\s+\p{L}+)?$/u.test(transcript) ||
    /\p{L}+\s+de\s+\p{L}+$/u.test(transcript)
  );
}

function looksIncompleteTail(words) {
  const lastOne = words.at(-1) || '';
  const lastTwo = words.slice(-2).join(' ');
  const lastThree = words.slice(-3).join(' ');
  const tail = words.slice(-4).join(' ');
  const continuationWords = new Set(['y', 'o', 'que', 'pero', 'porque', 'si', 'como', 'entonces', 'cuando']);

  return (
    continuationWords.has(lastOne) ||
    fillerWords.has(lastOne) ||
    phraseHints.has(lastTwo) ||
    phraseHints.has(lastThree) ||
    phraseHints.has(tail) ||
    /(en|con|para) mi [\p{L}]+$/u.test(tail) ||
    connectorHints.has(lastOne)
  );
}

function getPhraseHint(transcript) {
  const words = lastWords(transcript, 8);
  const lastFour = words.slice(-4).join(' ');
  const lastThree = words.slice(-3).join(' ');
  const lastTwo = words.slice(-2).join(' ');

  return phraseHints.get(lastFour) || phraseHints.get(lastThree) || phraseHints.get(lastTwo) || null;
}

function isGenericConnectorTail(transcript) {
  const words = lastWords(transcript, 3);
  if (!words.length) {
    return false;
  }

  const tail = words.join(' ');
  const lastWord = words.at(-1) || '';
  const genericConnectors = new Set(['porque', 'pero', 'que', 'y', 'o', 'si', 'como']);

  return genericConnectors.has(lastWord) && !phraseHints.has(tail);
}

function looksLikeStandaloneGreetingQuestion(transcript) {
  const simplified = normalizeForMatching(transcript);
  return /^(hola\s+)?(como estas|que tal|como te va)$/u.test(simplified);
}

function extractUnfinishedTail(rawTranscript) {
  const clean = normalizeRawTranscript(rawTranscript);
  if (!clean) {
    return '';
  }

  const segments = clean
    .split(/[.?!…]+/u)
    .map((segment) => segment.trim())
    .filter(Boolean);

  if (!segments.length) {
    return clean;
  }

  return segments.at(-1) || clean;
}

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function detectRepetition(words) {
  if (words.length < 2) {
    return null;
  }

  const last = words.at(-1);
  const prev = words.at(-2);
  if (!last || !prev) {
    return null;
  }

  if (last === prev && fillerWords.has(last)) {
    return last;
  }

  if (fillerWords.has(last) && fillerWords.has(prev)) {
    return last;
  }

  return null;
}

function normalizeText(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeRawTranscript(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function normalizeHint(text) {
  const clean = normalizeText(text)
    .split(' ')
    .slice(0, 4)
    .join(' ')
    .trim();
  return clean;
}

function normalizeForMatching(text) {
  return normalizeText(text)
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '');
}

function lastWords(text, count) {
  return normalizeText(text).split(' ').filter(Boolean).slice(-count);
}

function countNewWordsSince(previousTranscript, currentTranscript) {
  const previousWords = normalizeText(previousTranscript).split(' ').filter(Boolean);
  const currentWords = normalizeText(currentTranscript).split(' ').filter(Boolean);

  if (!previousWords.length) {
    return currentWords.length;
  }

  let sharedPrefixCount = 0;
  const maxShared = Math.min(previousWords.length, currentWords.length);
  while (sharedPrefixCount < maxShared && previousWords[sharedPrefixCount] === currentWords[sharedPrefixCount]) {
    sharedPrefixCount += 1;
  }

  return Math.max(0, currentWords.length - sharedPrefixCount);
}

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function send(socket, message) {
  socket.send(JSON.stringify(message));
}

function resolveTtsMode() {
  const requested = (process.env.TTS_MODE || '').trim().toLowerCase();
  if (requested === 'macos-say') {
    return process.platform === 'darwin' ? 'macos-say' : 'browser';
  }

  if (requested === 'elevenlabs') {
    return elevenLabsApiKey ? 'elevenlabs' : 'browser';
  }

  if (requested === 'browser') {
    return 'browser';
  }

  if (requested === 'none' || requested === 'text-only' || requested === 'off') {
    return 'none';
  }

  if (process.platform === 'darwin') {
    return 'macos-say';
  }

  if (elevenLabsApiKey) {
    return 'elevenlabs';
  }

  return 'browser';
}

async function synthesizeWithMacOsSay(text, lang) {
  const voice = selectMacOsVoice(lang);
  const id = randomUUID();
  const aiffPath = join(tmpdir(), `pocket-whisper-${id}.aiff`);
  const wavPath = join(tmpdir(), `pocket-whisper-${id}.wav`);

  try {
    await runCommand('say', ['-v', voice, '-o', aiffPath, text]);
    await runCommand('afconvert', ['-f', 'WAVE', '-d', 'LEI16@44100', aiffPath, wavPath]);
    return await fs.readFile(wavPath);
  } finally {
    await Promise.allSettled([fs.unlink(aiffPath), fs.unlink(wavPath)]);
  }
}

function selectMacOsVoice(lang) {
  if (String(lang).startsWith('es-MX')) {
    return process.env.MACOS_TTS_VOICE_ES_MX || 'Paulina';
  }

  if (String(lang).startsWith('es')) {
    return process.env.MACOS_TTS_VOICE_ES || 'Mónica';
  }

  return process.env.MACOS_TTS_VOICE_EN || 'Samantha';
}

function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);
    let stderr = '';

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`${command} exited with code ${code}: ${stderr || 'unknown error'}`));
    });
  });
}

async function startElevenLabsRealtime(clientSocket, session, { languageCode }) {
  stopElevenLabsRealtime(session);

  if (!elevenLabsApiKey) {
    send(clientSocket, {
      type: 'server:error',
      payload: { message: 'ElevenLabs not configured' },
    });
    return;
  }

  const query = new URLSearchParams({
    model_id: 'scribe_v2_realtime',
    language_code: languageCode,
    audio_format: 'pcm_16000',
    include_timestamps: 'false',
    commit_strategy: 'vad',
    vad_silence_threshold_secs: '0.8',
    vad_threshold: '0.45',
    min_speech_duration_ms: '120',
    min_silence_duration_ms: '120',
  });

  const upstream = new WebSocket(`wss://api.elevenlabs.io/v1/speech-to-text/realtime?${query.toString()}`, {
    headers: {
      'xi-api-key': elevenLabsApiKey,
    },
  });

  session.sttSocket = upstream;

  upstream.on('open', () => {
    send(clientSocket, {
      type: 'stt:ready',
      payload: { provider: 'elevenlabs', languageCode },
    });
  });

  upstream.on('message', (buffer) => {
    try {
      const payload = JSON.parse(buffer.toString());
      const type = payload.message_type;

      if (type === 'partial_transcript') {
        send(clientSocket, {
          type: 'transcript:partial',
          payload: { text: payload.text || '' },
        });
        return;
      }

      if (type === 'committed_transcript' || type === 'committed_transcript_with_timestamps') {
        const text = payload.text || '';
        if (text) {
          session.transcript = normalizeText(`${session.transcript} ${text}`);
          session.lastFinalTranscript = session.transcript;
          session.recentWords = lastWords(session.transcript, 12);
        }

        send(clientSocket, {
          type: 'transcript:committed',
          payload: { text },
        });

        const repetition = detectRepetition(session.recentWords);
        const gate = canHint(session, { transcript: session.transcript });
        if (repetition && gate.ok) {
          void emitHint(clientSocket, session, {
            reason: 'repetition',
            transcript: session.transcript,
          });
        }
        return;
      }

      if (type === 'session_started') {
        send(clientSocket, {
          type: 'stt:session_started',
          payload,
        });
        return;
      }

      if (type?.includes('error')) {
        send(clientSocket, {
          type: 'server:error',
          payload: { message: payload.message || `ElevenLabs error: ${type}` },
        });
      }
    } catch (error) {
      send(clientSocket, {
        type: 'server:error',
        payload: { message: error instanceof Error ? error.message : 'Bad STT upstream payload' },
      });
    }
  });

  upstream.on('close', () => {
    if (session.sttSocket === upstream) {
      session.sttSocket = null;
    }
    send(clientSocket, {
      type: 'stt:closed',
      payload: { provider: 'elevenlabs' },
    });
  });

  upstream.on('error', (error) => {
    send(clientSocket, {
      type: 'server:error',
      payload: { message: error.message || 'ElevenLabs realtime connection error' },
    });
  });
}

function stopElevenLabsRealtime(session) {
  if (session.sttSocket) {
    try {
      session.sttSocket.close();
    } catch {}
    session.sttSocket = null;
  }
}

function mapOpenAiSkipReason(result) {
  switch (result?.status) {
    case 'timeout':
      return 'model-timeout';
    case 'api_error':
      return 'model-api-error';
    case 'empty':
      return 'model-empty';
    case 'rejected_by_filter':
      return 'model-rejected-by-filter';
    default:
      return 'model-returned-null';
  }
}

function isPhraseFallbackStatus(result) {
  return result?.status === 'empty' || result?.status === 'rejected_by_filter';
}
