import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUDIO_SPEED_OPTIONS,
  AUDIO_SPEED_STORAGE_KEY,
  buildStoryAudioUrl,
  DEFAULT_AUDIO_BASE_URL,
  formatAudioTime,
  loadAudioManifest,
  loadPlaybackSpeed,
  parseAudioManifest,
  resolveAudioBaseUrl,
  savePlaybackSpeed,
  validateManifestEntry,
} from '../src/lib/thaiGiaoAudio.js';

const root = fileURLToPath(new URL('..', import.meta.url));

test('resolveAudioBaseUrl accepts https and localhost/127.0.0.1 http only, rejects credentials/query/unsafe schemes', () => {
  assert.equal(
    resolveAudioBaseUrl('  https://audio.yundev.space/thai-giao///  '),
    'https://audio.yundev.space/thai-giao',
  );
  assert.equal(
    resolveAudioBaseUrl(DEFAULT_AUDIO_BASE_URL),
    'https://audio.yundev.space/thai-giao',
  );
  assert.equal(
    resolveAudioBaseUrl('http://localhost:5173/audio/'),
    'http://localhost:5173/audio',
  );
  assert.equal(
    resolveAudioBaseUrl('http://127.0.0.1:8787/thai-giao/'),
    'http://127.0.0.1:8787/thai-giao',
  );

  const rejected = [
    '',
    '   ',
    null,
    undefined,
    123,
    'http://audio.yundev.space/thai-giao',
    'http://example.com/audio',
    'https://user:pass@audio.yundev.space/thai-giao',
    'https://user@audio.yundev.space/thai-giao',
    'https://audio.yundev.space/thai-giao?token=1',
    'https://audio.yundev.space/thai-giao#frag',
    'javascript:alert(1)',
    'data:text/plain,hello',
    'file:///etc/passwd',
    'not-a-url',
  ];

  for (const input of rejected) {
    assert.equal(resolveAudioBaseUrl(input), '', `Expected rejection for ${String(input)}`);
  }
});

test('validateManifestEntry enforces id, single-segment audio filename, positive finite duration, and voice', () => {
  const valid = validateManifestEntry({
    id: 'w16-d1',
    file: 'w16-d1.mp3',
    bytes: 3124567,
    duration_s: 390.296,
    voice: '  Mỹ Duyên  ',
    format: 'mp3',
    bitrate: '64k',
    text_hash: 'F07E987F26DFA967EF19D40C7979D75B4BCCA1CA7AA5A6A19A0E32E65DD38DD9',
  });

  assert.deepEqual(valid, {
    id: 'w16-d1',
    file: 'w16-d1.mp3',
    duration_s: 390.296,
    voice: 'Mỹ Duyên',
    text_hash: 'f07e987f26dfa967ef19d40c7979d75b4bcca1ca7aa5a6a19a0e32e65dd38dd9',
    bytes: 3124567,
    format: 'mp3',
    bitrate: '64k',
  });

  // Invalid optional text_hash is stripped rather than passed into URL query
  const badHash = validateManifestEntry({
    id: 'w16-d2',
    file: 'w16-d2.opus',
    duration_s: 120,
    voice: 'Mỹ Duyên',
    text_hash: 'not-hex!&bad',
  });
  assert.equal(badHash?.text_hash, '');

  const invalidCases = [
    null,
    [],
    { id: 'w16-d8', file: 'w16-d8.mp3', duration_s: 10, voice: 'A' },
    { id: 'bad', file: 'w16-d1.mp3', duration_s: 10, voice: 'A' },
    { id: 'w16-d1', file: '../w16-d1.mp3', duration_s: 10, voice: 'A' },
    { id: 'w16-d1', file: 'sub/w16-d1.mp3', duration_s: 10, voice: 'A' },
    { id: 'w16-d1', file: 'sub\\w16-d1.mp3', duration_s: 10, voice: 'A' },
    { id: 'w16-d1', file: 'w16-d1%2f.mp3', duration_s: 10, voice: 'A' },
    { id: 'w16-d1', file: 'w16-d1%5c.mp3', duration_s: 10, voice: 'A' },
    { id: 'w16-d1', file: 'w16-d1.mp3?x=1', duration_s: 10, voice: 'A' },
    { id: 'w16-d1', file: 'w16-d1.mp3#y', duration_s: 10, voice: 'A' },
    { id: 'w16-d1', file: 'w16-d1.wav', duration_s: 10, voice: 'A' },
    { id: 'w16-d1', file: 'w16-d1.mp3', duration_s: 0, voice: 'A' },
    { id: 'w16-d1', file: 'w16-d1.mp3', duration_s: -5, voice: 'A' },
    { id: 'w16-d1', file: 'w16-d1.mp3', duration_s: Number.NaN, voice: 'A' },
    { id: 'w16-d1', file: 'w16-d1.mp3', duration_s: Number.POSITIVE_INFINITY, voice: 'A' },
    { id: 'w16-d1', file: 'w16-d1.mp3', duration_s: '10', voice: 'A' },
    { id: 'w16-d1', file: 'w16-d1.mp3', duration_s: 10, voice: '   ' },
  ];

  for (const item of invalidCases) {
    assert.equal(validateManifestEntry(item), null, `Expected null for ${JSON.stringify(item)}`);
  }
});

test('parseAudioManifest maps valid array entries by id and skips invalid rows', () => {
  assert.equal(parseAudioManifest(null).size, 0);
  assert.equal(parseAudioManifest({}).size, 0);

  const map = parseAudioManifest([
    { id: 'w16-d1', file: 'w16-d1.mp3', duration_s: 390.3, voice: 'Mỹ Duyên', text_hash: 'abcdef1234' },
    { id: 'w16-d1', file: 'w16-d1.mp3', duration_s: 100, voice: 'Duplicate' },
    { id: 'w16-d2', file: '../evil.mp3', duration_s: 200, voice: 'Mỹ Duyên' },
    { id: 'w19-d4', file: 'w19-d4.m4a', duration_s: 300, voice: 'Mỹ Duyên' },
  ]);

  assert.equal(map.size, 2);
  assert.equal(map.get('w16-d1')?.voice, 'Mỹ Duyên');
  assert.equal(map.get('w19-d4')?.file, 'w19-d4.m4a');
});

test('buildStoryAudioUrl builds cache-busted same-origin URL and rejects traversal or invalid base', () => {
  assert.equal(
    buildStoryAudioUrl('https://audio.yundev.space/thai-giao/', {
      file: 'w16-d1.mp3',
      text_hash: 'f07e987f26dfa967',
    }),
    'https://audio.yundev.space/thai-giao/w16-d1.mp3?v=f07e987f',
  );

  assert.equal(
    buildStoryAudioUrl('https://audio.yundev.space/thai-giao', {
      file: 'w16-d1.mp3',
      text_hash: 'bad',
    }),
    'https://audio.yundev.space/thai-giao/w16-d1.mp3',
  );

  assert.equal(
    buildStoryAudioUrl('http://evil.example/audio', { file: 'w16-d1.mp3' }),
    '',
  );
  assert.equal(
    buildStoryAudioUrl('https://audio.yundev.space/thai-giao', { file: '../secret.mp3' }),
    '',
  );
});

test('loadAudioManifest handles ok, HTTP error, invalid JSON payload, network error, and caller abort without throwing', async () => {
  const calls = [];
  const okResult = await loadAudioManifest('https://audio.yundev.space/thai-giao/', {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        async json() {
          return [
            { id: 'w16-d1', file: 'w16-d1.mp3', duration_s: 390.3, voice: 'Mỹ Duyên' },
          ];
        },
      };
    },
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.error, null);
  assert.equal(okResult.entries.size, 1);
  assert.equal(calls[0].url, 'https://audio.yundev.space/thai-giao/manifest.json');
  assert.equal(calls[0].init.cache, 'no-cache');

  const http404 = await loadAudioManifest('https://audio.yundev.space/thai-giao', {
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(http404.ok, false);
  assert.equal(http404.entries.size, 0);
  assert.equal(http404.error, 'http_404');

  const badJson = await loadAudioManifest('https://audio.yundev.space/thai-giao', {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { not: 'array' };
      },
    }),
  });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.error, 'invalid_manifest');

  const netErr = await loadAudioManifest('https://audio.yundev.space/thai-giao', {
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    },
  });
  assert.equal(netErr.ok, false);
  assert.equal(netErr.error, 'fetch_failed');

  const callerController = new AbortController();
  callerController.abort();
  const abortedResult = await loadAudioManifest('https://audio.yundev.space/thai-giao', {
    signal: callerController.signal,
    fetchImpl: async () => {
      throw new Error('should not fetch when already aborted');
    },
  });
  assert.equal(abortedResult.ok, false);
  assert.equal(abortedResult.error, 'aborted');

  const badUrlResult = await loadAudioManifest('http://insecure.example/audio');
  assert.equal(badUrlResult.ok, false);
  assert.equal(badUrlResult.error, 'invalid_base_url');
});

test('formatAudioTime formats mm:ss and guards invalid or negative inputs', () => {
  assert.equal(formatAudioTime(0), '00:00');
  assert.equal(formatAudioTime(5.9), '00:05');
  assert.equal(formatAudioTime(65), '01:05');
  assert.equal(formatAudioTime(390.296), '06:30');
  assert.equal(formatAudioTime(-10), '00:00');
  assert.equal(formatAudioTime(Number.NaN), '00:00');
  assert.equal(formatAudioTime(null), '00:00');
});

test('loadPlaybackSpeed and savePlaybackSpeed persist allowed rates and tolerate storage errors', () => {
  const store = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };

  assert.equal(loadPlaybackSpeed(mockStorage), 1);
  for (const rate of AUDIO_SPEED_OPTIONS) {
    assert.equal(savePlaybackSpeed(rate, mockStorage), true);
    assert.equal(store.get(AUDIO_SPEED_STORAGE_KEY), String(rate));
    assert.equal(loadPlaybackSpeed(mockStorage), rate);
  }

  assert.equal(savePlaybackSpeed(2.5, mockStorage), false);
  mockStorage.setItem(AUDIO_SPEED_STORAGE_KEY, '9.9');
  assert.equal(loadPlaybackSpeed(mockStorage), 1);

  const brokenStorage = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('quota');
    },
  };
  assert.equal(loadPlaybackSpeed(brokenStorage), 1);
  assert.equal(savePlaybackSpeed(1.15, brokenStorage), false);
});

test('vercel.json CSP allows exact R2 audio origin in connect-src and media-src without wildcards', () => {
  const vercelConfig = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  const rootHeaderBlock = vercelConfig.headers?.find((entry) => entry.source === '/(.*)');
  assert.ok(rootHeaderBlock, 'Expected /(.*) header block in vercel.json');

  const cspHeader = rootHeaderBlock.headers?.find((h) => h.key === 'Content-Security-Policy');
  assert.ok(cspHeader, 'Expected Content-Security-Policy header');

  const directives = new Map(
    cspHeader.value
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name, ...rest] = part.split(/\s+/);
        return [name, rest];
      }),
  );

  assert.deepEqual(directives.get('script-src'), ["'self'"]);
  assert.deepEqual(directives.get('connect-src'), [
    "'self'",
    'https://www.yundev.space',
    'https://audio.yundev.space',
  ]);
  assert.deepEqual(directives.get('media-src'), [
    "'self'",
    'https://audio.yundev.space',
  ]);
  assert.equal(directives.get('connect-src')?.some((s) => s.includes('*')), false);
  assert.equal(directives.get('media-src')?.some((s) => s.includes('*')), false);
});
