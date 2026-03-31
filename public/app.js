const statusEl = document.querySelector('#status');
const startBtn = document.querySelector('#startBtn');
const stopBtn = document.querySelector('#stopBtn');
const manualBtn = document.querySelector('#manualBtn');
const speakBtn = document.querySelector('#speakBtn');
const langEl = document.querySelector('#lang');
const pauseMsEl = document.querySelector('#pauseMs');
const pauseMsValueEl = document.querySelector('#pauseMsValue');
const inputDeviceEl = document.querySelector('#inputDevice');
const refreshDevicesBtn = document.querySelector('#refreshDevicesBtn');
const interimTranscriptEl = document.querySelector('#interimTranscript');
const finalTranscriptEl = document.querySelector('#finalTranscript');
const hintTextEl = document.querySelector('#hintText');
const hintReasonEl = document.querySelector('#hintReason');
const hintModeEl = document.querySelector('#hintMode');
const hintConfidenceEl = document.querySelector('#hintConfidence');
const eventsEl = document.querySelector('#events');
const diagnosticsEl = document.querySelector('#diagnostics');
const manualTranscriptEl = document.querySelector('#manualTranscript');
const manualTranscriptBtn = document.querySelector('#manualTranscriptBtn');

let socket;
let micStream = null;
let audioContext = null;
let processorNode = null;
let sourceNode = null;
let isListening = false;
let isStarting = false;
let finalTranscript = '';
let interimTranscript = '';
let lastHint = '';
let pauseTimer = null;
let ttsMode = 'browser';
let transcriptionMode = 'elevenlabs-realtime';
let pcmAccumulator = [];
let pcmAccumulatorLength = 0;
let sttReadyTimeout = null;
let micHelpTimeout = null;
let availableInputDevices = [];
let hintRequestInFlight = false;
let lastPauseRequestSignature = '';
let pauseRetryTimer = null;
let pauseRetrySignature = '';
let pauseRetryCount = 0;

pauseMsEl.addEventListener('input', () => {
  pauseMsValueEl.textContent = `${pauseMsEl.value}ms`;
});

refreshDevicesBtn.addEventListener('click', async () => {
  await refreshInputDevices(true);
});

manualTranscriptBtn.addEventListener('click', () => {
  const text = manualTranscriptEl.value.trim();
  if (!text) {
    setStatus('Type text into Manual Transcript first.');
    return;
  }

  setTranscript(text, '');
  sendMessage('transcript:update', {
    transcript: text,
    isFinal: true,
  });
  requestHint('manual', true);
});

startBtn.addEventListener('click', async () => {
  if (isListening || isStarting) return;

  try {
    isStarting = true;
    startBtn.disabled = true;
    setStatus('Requesting microphone…');
    await ensureMicrophoneAccess();
    await startRealtimeStreaming();
  } catch (error) {
    isStarting = false;
    isListening = false;
    startBtn.disabled = false;
    stopBtn.disabled = true;
    manualBtn.disabled = true;
    setStatus(error.message || 'Failed to start listening');
    updateDiagnostics(error.message || 'Failed to start listening');
    logEvent(`Start failed: ${error.message || 'unknown error'}`);
  }
});

stopBtn.addEventListener('click', () => {
  stopListening();
});

manualBtn.addEventListener('click', () => {
  requestHint('manual', true);
});

speakBtn.addEventListener('click', () => {
  if (lastHint) {
    void speakHint(lastHint, langEl.value);
  }
});

connect();
void refreshInputDevices(false);

if (navigator.mediaDevices?.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    void refreshInputDevices(true);
  });
}

function connect() {
  socket = new WebSocket(`ws://${window.location.host}`);

  socket.addEventListener('open', () => {
    setStatus('Connected. Ready.');
    logEvent('Connected to backend');
  });

  socket.addEventListener('close', () => {
    resetHintRequestState();
    setStatus('Backend disconnected. Retrying…');
    logEvent('Backend disconnected');
    window.setTimeout(connect, 1000);
  });

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);

    if (message.type === 'session:ready') {
      ttsMode = message.payload.ttsMode || 'browser';
      transcriptionMode = message.payload.transcriptionMode || 'elevenlabs-realtime';
      setStatus(`Ready. Hint mode: ${message.payload.mode}. TTS: ${ttsMode}. Transcription: ${transcriptionMode}.`);
      updateDiagnostics('Backend connected. Realtime STT will start after microphone access is granted.');
      speakBtn.disabled = ttsMode === 'none';
      logEvent(`Session ready in ${message.payload.mode} mode with ${ttsMode} TTS and ${transcriptionMode} transcription`);
      return;
    }

    if (message.type === 'stt:ready') {
      clearSttReadyTimeout();
      isStarting = false;
      isListening = true;
      startBtn.disabled = true;
      stopBtn.disabled = false;
      manualBtn.disabled = false;
      setStatus('Listening…');
      updateDiagnostics(`Streaming raw PCM to ${message.payload.provider} realtime STT.`);
      logEvent(`STT ready: ${message.payload.provider}`);
      return;
    }

    if (message.type === 'transcript:partial') {
      const text = normalizeClientText(message.payload.text || '');
      interimTranscript = text;
      interimTranscriptEl.textContent = text || '…';
      if (text) {
        schedulePauseTrigger();
        updateDiagnostics(`Partial transcript: ${text}`);
      }
      return;
    }

    if (message.type === 'transcript:committed') {
      const text = normalizeClientText(message.payload.text || '');
      if (!text) return;
      appendTranscript(text);
      sendMessage('transcript:update', {
        transcript: finalTranscript,
        isFinal: true,
      });
      schedulePauseTrigger();
      logEvent(`Committed transcript: ${text}`);
      updateDiagnostics(`Committed transcript: ${text}`);
      return;
    }

    if (message.type === 'hint:ready') {
      clearPauseRetryTimer();
      hintRequestInFlight = false;
      lastPauseRequestSignature = '';
      const { text, confidence, mode, reason, transcript } = message.payload;
      lastHint = text;
      hintTextEl.textContent = text;
      hintReasonEl.textContent = reason;
      hintModeEl.textContent = mode;
      hintConfidenceEl.textContent = `${Math.round(confidence * 100)}%`;
      speakBtn.disabled = ttsMode === 'none';
      logEvent(`Hint "${text}" from ${reason} on "${transcript}"`);
      if (ttsMode !== 'none') {
        void speakHint(text, langEl.value);
      }
      return;
    }

    if (message.type === 'hint:skipped') {
      hintRequestInFlight = false;
      const skipReason = message.payload?.reason || 'unknown';
      if (message.payload?.reason === 'awaiting-more-speech') {
        clearPauseRetryTimer();
        lastPauseRequestSignature = '';
        updateDiagnostics(`Hint held: speak at least ${message.payload.minWordsNeeded} new words after the last hint.`);
        logEvent(`Hint held: only ${message.payload.wordsSinceLastHint} new words since last hint`);
        return;
      }

      if (isRetryablePauseSkip(skipReason)) {
        maybeRetryPauseHint(skipReason);
      } else {
        clearPauseRetryTimer();
        lastPauseRequestSignature = '';
      }

      updateDiagnostics(`Hint skipped: ${skipReason}`);
      logEvent(`Hint skipped: ${skipReason}`);
      return;
    }

    if (message.type === 'stt:closed') {
      if (isListening) {
        updateDiagnostics('Realtime STT connection closed.');
        logEvent('Realtime STT connection closed');
      }
      return;
    }

    if (message.type === 'server:error') {
      resetHintRequestState();
      setStatus(message.payload.message);
      updateDiagnostics(message.payload.message);
      logEvent(`Server error: ${message.payload.message}`);
    }
  });
}

async function ensureMicrophoneAccess() {
  if (micStream && micStream.active) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('This browser does not support microphone capture');
  }

  await refreshInputDevices(true);

  micHelpTimeout = window.setTimeout(() => {
    setStatus('Waiting for microphone permission…');
    updateDiagnostics('Check the browser permission chip near the address bar and macOS System Settings > Privacy & Security > Microphone.');
    logEvent('Still waiting for microphone permission');
  }, 2500);

  try {
    micStream = await openPreferredMicrophone();
  } catch (error) {
    await refreshInputDevices(true);
    const message = error instanceof Error ? error.message : 'Unknown microphone error';
    const deviceHint = availableInputDevices.length
      ? `Available inputs: ${availableInputDevices.map((device) => device.label || 'Unnamed microphone').join(', ')}.`
      : 'No audio input devices are visible to the browser. On macOS this usually means the browser app itself is blocked in System Settings > Privacy & Security > Microphone, even if the site permission is enabled.';
    throw new Error(`Microphone access failed: ${message}. ${deviceHint}`);
  } finally {
    if (micHelpTimeout) {
      window.clearTimeout(micHelpTimeout);
      micHelpTimeout = null;
    }
  }

  setStatus('Microphone permission granted. Opening realtime STT…');
  updateDiagnostics('Microphone permission granted via getUserMedia.');
  logEvent('Microphone permission granted');
}

async function startRealtimeStreaming() {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    throw new Error('Backend websocket is not connected yet');
  }

  pcmAccumulator = [];
  pcmAccumulatorLength = 0;
  setTranscript('', '');

  audioContext = new AudioContext({ sampleRate: 16000 });
  sourceNode = audioContext.createMediaStreamSource(micStream);
  processorNode = audioContext.createScriptProcessor(4096, 1, 1);

  processorNode.onaudioprocess = (event) => {
    if (!isListening && !isStarting) return;

    const input = event.inputBuffer.getChannelData(0);
    const pcm = floatTo16BitPCM(input);
    pcmAccumulator.push(pcm);
    pcmAccumulatorLength += pcm.length;

    const targetSamples = 3200; // ~200ms at 16kHz
    if (pcmAccumulatorLength >= targetSamples) {
      const merged = new Int16Array(pcmAccumulatorLength);
      let offset = 0;
      for (const chunk of pcmAccumulator) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }

      pcmAccumulator = [];
      pcmAccumulatorLength = 0;
      sendMessage('stt:audio', {
        audioBase64: int16ToBase64(merged),
      });
    }
  };

  sourceNode.connect(processorNode);
  processorNode.connect(audioContext.destination);

  setStatus('Opening realtime STT…');
  updateDiagnostics('Microphone live. Waiting for ElevenLabs realtime STT handshake.');
  startSttReadyTimeout();
  sendMessage('stt:start', {
    languageCode: langEl.value.startsWith('es') ? 'es' : 'en',
  });
}

function stopListening() {
  isStarting = false;
  isListening = false;
  resetHintRequestState();
  clearPauseTimer();
  clearSttReadyTimeout();

  if (processorNode) {
    processorNode.disconnect();
    processorNode.onaudioprocess = null;
    processorNode = null;
  }

  if (sourceNode) {
    sourceNode.disconnect();
    sourceNode = null;
  }

  if (audioContext) {
    audioContext.close().catch(() => {});
    audioContext = null;
  }

  if (micStream) {
    micStream.getTracks().forEach((track) => track.stop());
    micStream = null;
  }

  pcmAccumulator = [];
  pcmAccumulatorLength = 0;
  sendMessage('stt:stop', {});

  startBtn.disabled = false;
  stopBtn.disabled = true;
  manualBtn.disabled = true;
  setStatus('Stopped.');
  updateDiagnostics('Realtime audio streaming stopped.');
  logEvent('Stopped listening');
}

function startSttReadyTimeout() {
  clearSttReadyTimeout();
  sttReadyTimeout = window.setTimeout(() => {
    if (!isListening && isStarting) {
      isStarting = false;
      startBtn.disabled = false;
      stopBtn.disabled = true;
      manualBtn.disabled = true;
      setStatus('Realtime STT did not connect in time. Refresh and retry.');
      updateDiagnostics('ElevenLabs handshake timeout. If this repeats, check network or try again.');
      logEvent('Realtime STT handshake timeout');
    }
  }, 6000);
}

function clearSttReadyTimeout() {
  if (sttReadyTimeout) {
    window.clearTimeout(sttReadyTimeout);
    sttReadyTimeout = null;
  }
}

function schedulePauseTrigger() {
  clearPauseTimer();
  pauseTimer = window.setTimeout(() => {
    if (hintRequestInFlight) {
      return;
    }
    requestHint('pause', false);
  }, Number(pauseMsEl.value));
}

function clearPauseTimer() {
  if (pauseTimer) {
    window.clearTimeout(pauseTimer);
    pauseTimer = null;
  }
}

function requestHint(reason, force) {
  const transcript = [finalTranscript, interimTranscript].filter(Boolean).join(' ').trim();
  if (!transcript) return;
  if (hintRequestInFlight && !force) return;

  if (reason === 'pause' && !force) {
    const signature = normalizeClientText(transcript).toLowerCase();
    if (signature && signature === lastPauseRequestSignature) {
      return;
    }
    clearPauseRetryTimer();
    lastPauseRequestSignature = signature;
  }

  hintRequestInFlight = true;
  logEvent(`Requesting ${reason} hint on "${transcript}"`);
  sendMessage('hint:request', {
    reason,
    force,
    transcript,
  });
}

function sendMessage(type, payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type, payload }));
}

function setTranscript(finalText, interimText) {
  finalTranscript = normalizeClientText(finalText);
  interimTranscript = normalizeClientText(interimText);
  finalTranscriptEl.textContent = finalTranscript || 'No speech yet.';
  interimTranscriptEl.textContent = interimTranscript || '…';
}

function appendTranscript(text) {
  const normalized = normalizeClientText(text);
  if (!normalized) return;

  const existingWords = finalTranscript.split(' ').filter(Boolean);
  const incomingWords = normalized.split(' ').filter(Boolean);

  let overlap = 0;
  const maxOverlap = Math.min(existingWords.length, incomingWords.length, 8);
  for (let size = maxOverlap; size > 0; size -= 1) {
    const existingTail = existingWords.slice(-size).join(' ');
    const incomingHead = incomingWords.slice(0, size).join(' ');
    if (existingTail === incomingHead) {
      overlap = size;
      break;
    }
  }

  const appendedWords = incomingWords.slice(overlap);
  const merged = [...existingWords, ...appendedWords].join(' ').trim();
  setTranscript(merged, '');
}

function setStatus(message) {
  statusEl.textContent = message;
}

function updateDiagnostics(message) {
  diagnosticsEl.textContent = message;
}

function logEvent(message) {
  const item = document.createElement('li');
  const time = new Date().toLocaleTimeString();
  item.innerHTML = `<strong>${time}</strong> ${message}`;
  eventsEl.prepend(item);

  while (eventsEl.children.length > 30) {
    eventsEl.removeChild(eventsEl.lastChild);
  }
}

async function speakHint(text, lang) {
  if (ttsMode === 'none') {
    return;
  }

  if (ttsMode === 'elevenlabs') {
    try {
      const response = await fetch('/api/tts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, lang }),
      });

      if (response.ok) {
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        audio.onended = () => URL.revokeObjectURL(url);
        await audio.play();
        return;
      }
    } catch {}
  }

  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = lang;
  utterance.rate = 0.95;
  utterance.pitch = 1;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(utterance);
}

function normalizeClientText(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function isRetryablePauseSkip(reason) {
  return reason === 'model-timeout' || reason === 'model-api-error';
}

function maybeRetryPauseHint(reason) {
  const signature = normalizeClientText([finalTranscript, interimTranscript].filter(Boolean).join(' ')).toLowerCase();
  if (!isListening || !signature || signature !== lastPauseRequestSignature) {
    clearPauseRetryTimer();
    lastPauseRequestSignature = '';
    return;
  }

  if (pauseRetrySignature !== signature) {
    pauseRetrySignature = signature;
    pauseRetryCount = 0;
  }

  if (pauseRetryCount >= 1) {
    clearPauseRetryTimer();
    lastPauseRequestSignature = '';
    return;
  }

  pauseRetryCount += 1;
  clearPauseRetryTimer();
  pauseRetryTimer = window.setTimeout(() => {
    pauseRetryTimer = null;
    hintRequestInFlight = false;
    lastPauseRequestSignature = '';
    updateDiagnostics(`Retrying pause hint after ${reason}.`);
    requestHint('pause', false);
  }, 350);
}

function clearPauseRetryTimer() {
  if (pauseRetryTimer) {
    window.clearTimeout(pauseRetryTimer);
    pauseRetryTimer = null;
  }
}

function resetHintRequestState() {
  hintRequestInFlight = false;
  lastPauseRequestSignature = '';
  pauseRetrySignature = '';
  pauseRetryCount = 0;
  clearPauseRetryTimer();
}

async function refreshInputDevices(logResult) {
  if (!navigator.mediaDevices?.enumerateDevices) {
    return;
  }

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    availableInputDevices = devices.filter((device) => device.kind === 'audioinput');
    renderInputDevices();
    if (logResult) {
      const summary = availableInputDevices.length
        ? `Detected ${availableInputDevices.length} microphone input${availableInputDevices.length === 1 ? '' : 's'}.`
        : 'No microphone inputs detected by the browser.';
      updateDiagnostics(summary);
      logEvent(summary);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown device enumeration error';
    updateDiagnostics(`Could not enumerate microphones: ${message}`);
    logEvent(`Microphone enumeration failed: ${message}`);
  }
}

function renderInputDevices() {
  const previousValue = inputDeviceEl.value;
  inputDeviceEl.innerHTML = '';

  const defaultOption = document.createElement('option');
  defaultOption.value = '';
  defaultOption.textContent = 'System default';
  inputDeviceEl.append(defaultOption);

  for (const device of availableInputDevices) {
    const option = document.createElement('option');
    option.value = device.deviceId;
    option.textContent = device.label || `Microphone ${inputDeviceEl.options.length}`;
    inputDeviceEl.append(option);
  }

  if (availableInputDevices.some((device) => device.deviceId === previousValue)) {
    inputDeviceEl.value = previousValue;
  } else {
    inputDeviceEl.value = '';
  }
}

async function openPreferredMicrophone() {
  const preferredDeviceId = inputDeviceEl.value;
  const baseConstraints = {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };

  const attempts = [];

  if (preferredDeviceId) {
    attempts.push({
      label: 'selected device',
      audio: {
        ...baseConstraints,
        deviceId: { exact: preferredDeviceId },
      },
    });
  }

  attempts.push({
    label: 'system default with processing',
    audio: baseConstraints,
  });

  attempts.push({
    label: 'system default basic',
    audio: true,
  });

  let lastError = null;

  for (const attempt of attempts) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: attempt.audio });
      const label = stream.getAudioTracks()[0]?.label || attempt.label;
      updateDiagnostics(`Using microphone: ${label}`);
      logEvent(`Microphone opened: ${label}`);
      return stream;
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : 'Unknown microphone error';
      logEvent(`Microphone attempt failed (${attempt.label}): ${message}`);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('No usable microphone device found');
}

function floatTo16BitPCM(float32Array) {
  const output = new Int16Array(float32Array.length);
  for (let i = 0; i < float32Array.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, float32Array[i]));
    output[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return output;
}

function int16ToBase64(int16Array) {
  const bytes = new Uint8Array(int16Array.buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
