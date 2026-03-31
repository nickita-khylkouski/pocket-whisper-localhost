# Pocket Whisper Localhost

Local browser prototype for Spanish speaking hints:

- Browser microphone + Web Speech transcription
- Localhost backend session + trigger engine
- Hint generation with a no-key heuristic fallback
- Automatic upgrade to OpenAI-backed hints if `OPENAI_API_KEY` is set
- Automatic upgrade to ElevenLabs TTS if `ELEVENLABS_API_KEY` is set
- Browser speech synthesis fallback for AirPods / current system output

## Run

```bash
npm install
npm run dev
```

Then open `http://localhost:4317`.

## Notes

- Best on Chrome.
- The browser handles speech recognition in this prototype.
- The backend owns trigger policy and hint generation.
- If you add `OPENAI_API_KEY` to `.env`, hint quality improves.
- `OPENAI_HINT_MODEL` defaults to `gpt-4.1-nano` for lower latency.
- If you add `ELEVENLABS_API_KEY`, spoken hint audio comes from ElevenLabs.
