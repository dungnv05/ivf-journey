export const DEFAULT_AUDIO_BASE_URL = 'https://audio.yundev.space/thai-giao';
export const AUDIO_SPEED_OPTIONS = [0.85, 1, 1.15];
export const AUDIO_SPEED_STORAGE_KEY = 'ivf_thaigiao_audio_speed_v1';

const STORY_ID_RE = /^(w\d+-d[1-7])$/;
const SAFE_AUDIO_FILE_RE = /^[A-Za-z0-9_-]+\.(mp3|opus|m4a)$/;
const TEXT_HASH_RE = /^[a-f0-9]{8,64}$/i;
const DEFAULT_MANIFEST_TIMEOUT_MS = 8000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getDefaultStorage() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveAudioBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }

  if (parsed.username || parsed.password) return '';
  if (parsed.search || parsed.hash) return '';

  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (!isHttps && !isLocalHttp) return '';

  return parsed.href.replace(/\/+$/, '');
}

export function validateManifestEntry(entry) {
  if (!isPlainObject(entry)) return null;

  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  if (!STORY_ID_RE.test(id)) return null;

  const file = typeof entry.file === 'string' ? entry.file.trim() : '';
  if (!SAFE_AUDIO_FILE_RE.test(file)) return null;

  if (
    typeof entry.duration_s !== 'number' ||
    !Number.isFinite(entry.duration_s) ||
    entry.duration_s <= 0
  ) {
    return null;
  }

  const voice = typeof entry.voice === 'string' ? entry.voice.trim() : '';
  if (!voice) return null;

  const rawHash = typeof entry.text_hash === 'string' ? entry.text_hash.trim() : '';
  const textHash = TEXT_HASH_RE.test(rawHash) ? rawHash.toLowerCase() : '';

  const sanitized = {
    id,
    file,
    duration_s: entry.duration_s,
    voice,
    text_hash: textHash,
  };

  if (
    typeof entry.bytes === 'number' &&
    Number.isSafeInteger(entry.bytes) &&
    entry.bytes > 0
  ) {
    sanitized.bytes = entry.bytes;
  }
  if (typeof entry.format === 'string' && entry.format.trim()) {
    sanitized.format = entry.format.trim();
  }
  if (typeof entry.bitrate === 'string' && entry.bitrate.trim()) {
    sanitized.bitrate = entry.bitrate.trim();
  }

  return sanitized;
}

export function parseAudioManifest(payload) {
  const entries = new Map();
  if (!Array.isArray(payload)) {
    return entries;
  }

  for (const rawEntry of payload) {
    const sanitized = validateManifestEntry(rawEntry);
    if (sanitized && !entries.has(sanitized.id)) {
      entries.set(sanitized.id, sanitized);
    }
  }

  return entries;
}

export function buildStoryAudioUrl(baseUrl, entry) {
  const safeBase = resolveAudioBaseUrl(baseUrl);
  if (!safeBase || !isPlainObject(entry)) return '';

  const file = typeof entry.file === 'string' ? entry.file.trim() : '';
  if (!SAFE_AUDIO_FILE_RE.test(file)) return '';

  const rawHash = typeof entry.text_hash === 'string' ? entry.text_hash.trim() : '';
  const query = TEXT_HASH_RE.test(rawHash)
    ? `?v=${rawHash.slice(0, 8).toLowerCase()}`
    : '';

  const candidate = `${safeBase}/${file}${query}`;
  try {
    const baseParsed = new URL(safeBase);
    const builtParsed = new URL(candidate);
    if (builtParsed.origin !== baseParsed.origin) {
      return '';
    }
    return builtParsed.href;
  } catch {
    return '';
  }
}

export async function loadAudioManifest(baseUrl, options = {}) {
  const safeBase = resolveAudioBaseUrl(baseUrl);
  if (!safeBase) {
    return { ok: false, entries: new Map(), error: 'invalid_base_url' };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, entries: new Map(), error: 'fetch_unavailable' };
  }

  const callerSignal = options.signal;
  if (callerSignal?.aborted) {
    return { ok: false, entries: new Map(), error: 'aborted' };
  }

  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_MANIFEST_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  let timerId = null;

  const onCallerAbort = () => {
    controller.abort();
  };

  if (callerSignal && typeof callerSignal.addEventListener === 'function') {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  if (timeoutMs > 0) {
    timerId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  try {
    const response = await fetchImpl(`${safeBase}/manifest.json`, {
      method: 'GET',
      cache: 'no-cache',
      signal: controller.signal,
    });

    if (!response || !response.ok) {
      return {
        ok: false,
        entries: new Map(),
        error: response ? `http_${response.status}` : 'invalid_response',
      };
    }

    const payload = await response.json();
    if (!Array.isArray(payload)) {
      return { ok: false, entries: new Map(), error: 'invalid_manifest' };
    }

    return {
      ok: true,
      entries: parseAudioManifest(payload),
      error: null,
    };
  } catch (err) {
    if (timedOut) {
      return { ok: false, entries: new Map(), error: 'timeout' };
    }
    if (callerSignal?.aborted || err?.name === 'AbortError') {
      return { ok: false, entries: new Map(), error: 'aborted' };
    }
    return { ok: false, entries: new Map(), error: 'fetch_failed' };
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
    if (callerSignal && typeof callerSignal.removeEventListener === 'function') {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}

export function formatAudioTime(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return '00:00';
  }
  const totalSeconds = Math.floor(seconds);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function loadPlaybackSpeed(storage = getDefaultStorage()) {
  if (!storage || typeof storage.getItem !== 'function') return 1;
  try {
    const raw = storage.getItem(AUDIO_SPEED_STORAGE_KEY);
    if (raw === null || raw === undefined || raw === '') return 1;
    const parsed = Number(raw);
    return AUDIO_SPEED_OPTIONS.includes(parsed) ? parsed : 1;
  } catch {
    return 1;
  }
}

export function savePlaybackSpeed(rate, storage = getDefaultStorage()) {
  if (!AUDIO_SPEED_OPTIONS.includes(rate)) return false;
  if (!storage || typeof storage.setItem !== 'function') return false;
  try {
    storage.setItem(AUDIO_SPEED_STORAGE_KEY, String(rate));
    return true;
  } catch {
    return false;
  }
}
