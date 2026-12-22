const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const crypto = require('node:crypto');

const source = fs.readFileSync(path.join(__dirname, '../sources/tidal-web/index.js'), 'utf8');
const ok = body => ({ statusCode: 200, body: JSON.stringify(body) });
function flac(quality = 'HI_RES_LOSSLESS') {
  return ok({ data: {
    audioQuality: quality, bitDepth: quality === 'LOSSLESS' ? 16 : 24, sampleRate: quality === 'LOSSLESS' ? 44100 : 96000,
    manifest: Buffer.from(JSON.stringify({ urls: ['https://offline.invalid/audio.flac'], mimeType: 'audio/flac' })).toString('base64'),
  } });
}
function load(respond, overrides = {}) {
  const calls = [], sleeps = [];
  let ticketCount = 0;
  const context = vm.createContext({
    registerExtension() {},
    log: { info() {}, debug() {}, warn() {}, error() {} },
    utils: {
      sha256: value => crypto.createHash('sha256').update(value).digest('hex'),
      base64Decode: value => Buffer.from(value, 'base64').toString('utf8'),
      sleep(ms) { sleeps.push(ms); return true; },
      isDownloadCancelled: () => false,
      ...overrides,
    },
    session: { signedFetch(method, url, body, headers, timeoutMs) {
      calls.push({ method, url, body, headers, timeoutMs });
      if (url === '/tickets') return ok({ ticket_id: `ticket-${++ticketCount}` });
      return respond({ method, url, body, headers }, calls);
    } },
  });
  vm.runInContext(source, context, { filename: 'tidal-web/index.js' });
  return {
    context, calls, sleeps,
    fetch: (quality = 'DOLBY_ATMOS') => context.fetchDownloadInfo('123456', quality),
    mediaCalls: () => calls.filter(call => call.url !== '/tickets'),
    qualities: () => calls.filter(call => call.url !== '/tickets').map(call => call.body.endpoint === 'manifests' ? 'DOLBY_ATMOS' : call.body.quality),
    ticketCount: () => ticketCount,
  };
}

function releaseLookup({ code = 'TRACK_NOT_FOUND', candidates, refresh, strict = false } = {}) {
  const original = {
    id: '100', title: 'ルカになる - Becoming Luca', artists: [{ name: 'Gesu No Kiwami Otome' }],
    isrc: 'JP92E2601962', duration: 230, audioQuality: 'HI_RES_LOSSLESS',
    album: { upc: '001234567890' },
  };
  const alternate = { ...original, id: '200', title: 'Becoming Luca', album: { upc: '009876543210' } };
  const app = load(({ body }) => body.id === '200' ? flac() : {
    statusCode: 404, code, error: 'No matching rendition', retryable: false, retryMode: 'none',
  });
  const queries = [];
  app.context.searchEndpoint = (kind, query) => {
    queries.push(query);
    const items = candidates ? candidates(alternate, query, app.context)
      : [original, { ...alternate, id: '300', isrc: 'JP92E2601963' }, alternate];
    return { items };
  };
  app.context.fetchTrack = id => id === original.id ? original : refresh ? refresh(alternate) : alternate;
  app.context.fetchTrackCredits = () => [];
  app.context.file = { exists: () => false, download: () => ({ success: true }) };
  app.context.gobackend = { getAudioQuality: () => ({ duration: 230, codec: 'flac' }) };
  const result = app.context.download(original.id, 'HI_RES_LOSSLESS', '/out/song.flac', null, { allowFallback: !strict });
  return { result, queries, ids: app.mediaCalls().map(call => call.body.id), qualities: app.qualities() };
}

test('an unavailable release can resolve the same ISRC on another album without changing selected tags', () => {
  const { result, queries, ids, qualities } = releaseLookup();
  assert.equal(result.success, true, result.error_message);
  assert.equal(result.title, 'ルカになる - Becoming Luca');
  assert.equal(result.isrc, 'JP92E2601962');
  assert.equal(result.upc, '001234567890');
  assert.deepEqual(queries, ['JP92E2601962']);
  assert.deepEqual(ids, ['100', '100', '200']);
  assert.deepEqual(qualities, ['HI_RES_LOSSLESS', 'LOSSLESS', 'HI_RES_LOSSLESS']);
});

test('alternate release can also be found by the translated title and artist', () => {
  const { result, ids } = releaseLookup({
    candidates: (track, query) => query === 'becoming luca Gesu No Kiwami Otome' ? [track] : [],
  });
  assert.equal(result.success, true, result.error_message);
  assert.deepEqual(ids, ['100', '100', '200']);
});

test('alternate release requires a fresh matching ISRC, duration, explicit flag and strict quality', () => {
  for (const changes of [
    { isrc: '' }, { isrc: 'JP92E2601963' }, { duration: 30 }, { explicit: true },
    { audioQuality: 'LOSSLESS' }, { allowStreaming: false }, { id: '999' },
    { version: 'Live' }, { artists: [{ name: 'Unrelated artist' }] },
  ]) {
    const { result, ids } = releaseLookup({ refresh: track => ({ ...track, ...changes }), strict: true });
    assert.equal(result.success, false);
    assert.equal(result.error_type, 'not_found');
    assert.deepEqual(ids, ['100']);
  }
});

test('cancellation or an expired resolution budget stops alternate release lookup', () => {
  for (const reason of ['cancelled', 'timeout']) {
    const { result, queries, ids } = releaseLookup({
      candidates(track, query, context) {
        if (reason === 'cancelled') context.utils.isDownloadCancelled = () => true;
        else context.utils.getResolutionRemainingMs = () => 0;
        return [track];
      },
    });
    assert.equal(result.error_type, reason);
    assert.deepEqual(queries, ['JP92E2601962']);
    assert.deepEqual(ids, ['100', '100']);
  }
});

test('alternate lookup is bounded and never runs for authorization or quality errors', () => {
  const missing = releaseLookup({ candidates: () => [] });
  assert.equal(missing.result.success, false);
  assert.equal(missing.queries.length, 2);
  assert.deepEqual(missing.ids, ['100', '100']);
  for (const code of ['QUALITY_UNAVAILABLE', 'AUTH_REQUIRED', 'RATE_LIMITED']) {
    const { result, queries } = releaseLookup({ code });
    assert.equal(result.success, false);
    assert.deepEqual(queries, []);
  }
});

for (const code of ['QUALITY_UNAVAILABLE', 'TRACK_UNAVAILABLE', 'TRACK_NOT_FOUND', 'ATMOS_UNAVAILABLE']) {
  test(`${code} immediately tries FLAC after unavailable Atmos`, () => {
    const app = load(({ body }) => body.endpoint === 'manifests'
      ? { statusCode: 404, error: 'No matching catalog rendition', code, retryable: false, retryMode: 'none' }
      : flac());
    assert.equal(app.fetch().resolvedQuality, 'HI_RES_LOSSLESS');
    assert.deepEqual(app.qualities(), ['DOLBY_ATMOS', 'HI_RES_LOSSLESS']);
    assert.deepEqual(app.sleeps, []);
  });
}

test('the Python utilities Atmos 502 response falls back without retrying Atmos', () => {
  const app = load(({ body }) => body.endpoint === 'manifests'
    ? { statusCode: 502, status: 502, error: 'Dolby Atmos unavailable (HTTP 502 Bad Gateway)',
        code: 'ATMOS_UNAVAILABLE', retryable: false, retryMode: 'none' }
    : flac());
  assert.equal(app.fetch().resolvedQuality, 'HI_RES_LOSSLESS');
  assert.deepEqual(app.qualities(), ['DOLBY_ATMOS', 'HI_RES_LOSSLESS']);
  assert.deepEqual(app.sleeps, []);
});

test('Atmos with host fallback off stops instead of downloading stereo FLAC', () => {
  const app = load(({ body }) => body.endpoint === 'manifests'
    ? { statusCode: 502, status: 502, error: 'Dolby Atmos unavailable (HTTP 502 Bad Gateway)',
        code: 'ATMOS_UNAVAILABLE', retryable: false, retryMode: 'none' }
    : flac());
  assert.throws(() => app.context.fetchDownloadInfo('123456', 'DOLBY_ATMOS', {}, false));
  assert.deepEqual(app.qualities(), ['DOLBY_ATMOS']);
  assert.deepEqual(app.sleeps, []);
});

test('confirmed missing Atmos and hi-res tries CD FLAC', () => {
  const app = load(({ body }) => body.quality === 'LOSSLESS' ? flac('LOSSLESS')
    : { error: 'Requested quality unavailable', code: 'QUALITY_UNAVAILABLE', retryable: false, retryMode: 'none' });
  assert.equal(app.fetch().resolvedQuality, 'LOSSLESS');
  assert.deepEqual(app.qualities(), ['DOLBY_ATMOS', 'HI_RES_LOSSLESS', 'LOSSLESS']);
  assert.deepEqual(app.sleeps, []);
});

test('Max accepts a returned CD FLAC stream without discarding it and requesting again', () => {
  const app = load(() => flac('LOSSLESS'));
  const result = app.fetch('HI_RES_LOSSLESS');
  assert.equal(result.resolvedQuality, 'LOSSLESS');
  assert.equal(result.requestedQuality, 'HI_RES_LOSSLESS');
  assert.equal(result.bitDepth, 16);
  assert.deepEqual(app.qualities(), ['HI_RES_LOSSLESS']);
  assert.equal(app.ticketCount(), 1);
});

for (const sampleRate of [44100, 48000, 96000]) {
  test(`Max rejects a lossy ${sampleRate} Hz response and tries the lossless tier`, () => {
    const app = load(({ body }) => body.quality === 'LOSSLESS' ? flac('LOSSLESS') : ok({ data: {
      audioQuality: 'HIGH', sampleRate,
      manifest: Buffer.from(JSON.stringify({ urls: ['https://offline.invalid/audio.m4a'], mimeType: 'audio/mp4' })).toString('base64'),
    } }));
    assert.equal(app.fetch('HI_RES_LOSSLESS').resolvedQuality, 'LOSSLESS');
    assert.deepEqual(app.qualities(), ['HI_RES_LOSSLESS', 'LOSSLESS']);
  });
}

test('a Max mirror response can supply CD FLAC without a second network request', () => {
  const app = load(() => ({ statusCode: 503, error: 'Temporary failure' }));
  let mirrorCalls = 0;
  app.context.CONFIG.mirrorBaseURLs = ['https://mirror.example.test'];
  app.context.fetchMirrorDownloadInfo = () => {
    mirrorCalls++;
    return { kind: 'direct', directURL: 'https://mirror.example.test/song.flac', bitDepth: 16, sampleRate: 44100, manifestMimeType: 'audio/flac' };
  };
  assert.equal(app.fetch('HI_RES_LOSSLESS').resolvedQuality, 'LOSSLESS');
  assert.equal(mirrorCalls, 1);
  assert.equal(app.mediaCalls().length, 1);
});

for (const error of ['Requested quality unavailable', 'track not available']) {
  test(`narrow legacy catalog message allows fallback: ${error}`, () => {
    const app = load(({ body }) => body.endpoint === 'manifests' ? { error } : flac());
    assert.equal(app.fetch().resolvedQuality, 'HI_RES_LOSSLESS');
    assert.equal(app.mediaCalls().length, 2);
    assert.deepEqual(app.sleeps, []);
  });
}

test('missing EAC3_JOC in actual manifest response immediately tries FLAC', () => {
  const app = load(({ body }) => body.endpoint === 'manifests'
    ? ok({ data: { data: { attributes: { formats: ['FLAC'] } } } }) : flac());
  assert.equal(app.fetch().resolvedQuality, 'HI_RES_LOSSLESS');
  assert.deepEqual(app.qualities(), ['DOLBY_ATMOS', 'HI_RES_LOSSLESS']);
});

for (const failure of [
  { error: 'track not available', code: 'PROVIDER_AUTH_FAILED', retryable: false, retryMode: 'none' },
  { error: 'Rate limited', statusCode: 429, code: 'RATE_LIMITED', retryable: false, retryMode: 'none' },
  { error: 'Provider temporarily unavailable', code: 'PROVIDER_UNAVAILABLE', retryable: true, retryMode: 'same_operation' },
  { error: 'Bad ticket', code: 'TICKET_INVALID', retryable: false, retryMode: 'none' },
  { error: 'unknown result', code: 'FUTURE_ERROR', retryable: true, retryMode: 'future_mode' },
]) {
  test(`${failure.code} does not confirm quality absence`, () => {
    const app = load(() => failure);
    assert.throws(() => app.fetch(), /without confirmation/);
    assert.deepEqual(app.qualities(), ['DOLBY_ATMOS']);
    assert.deepEqual(app.sleeps, []);
  });
}

for (const failure of [
  { error: 'network timeout' },
  { error: 'connection reset' },
  { error: 'HTTP 504', statusCode: 504 },
  { error: 'Atmos manifest payload missing attributes' },
  { error: 'Download API payload missing manifest' },
  { error: 'Download API returned no data' },
]) {
  test(`ambiguous failure does not downgrade: ${failure.error}`, () => {
    const app = load(() => failure);
    assert.throws(() => app.fetch(), /without confirmation/);
    assert.equal(app.mediaCalls().length, 1);
    assert.equal(app.ticketCount(), 1);
    assert.deepEqual(app.sleeps, []);
    assert.ok(app.qualities().every(quality => quality === 'DOLBY_ATMOS'));
  });
}

for (const retryMode of ['poll_existing', 'new_ticket']) {
  test(`unsupported ${retryMode} cannot authorize a new request`, () => {
    let attempt = 0;
    const app = load(() => ++attempt === 1
      ? { statusCode: 429, error: 'Operation pending', code: 'OPERATION_PENDING', retryable: true, retryMode, retryAfterSeconds: 2 }
      : flac());
    assert.throws(() => app.fetch('HI_RES_LOSSLESS'));
    assert.deepEqual(app.sleeps, []);
    assert.equal(app.ticketCount(), 1);
    assert.equal(attempt, 1);
  });
}

test('Retry-After beyond remaining budget stops without sleeping or retrying early', () => {
  const app = load(() => ({ statusCode: 429, code: 'V2_BUSY', retryAfterSeconds: 120 }), {
    getResolutionRemainingMs: () => 60000,
  });
  assert.throws(() => app.fetch(), error => error.code === 'RESOLUTION_TIMEOUT' && error.retryAfterMs === 120000);
  assert.equal(app.mediaCalls().length, 1);
  assert.deepEqual(app.sleeps, []);
});

test('verification flag stops immediately even with nonstandard error message', () => {
  const app = load(() => ({ needsVerification: true, error: 'Please verify session' }));
  assert.throws(() => app.fetch(), error => error.needsVerification === true);
  assert.equal(app.mediaCalls().length, 1);
  assert.deepEqual(app.sleeps, []);
});

test('cancellation during wait stops without a second request or quality fallback', () => {
  const app = load(() => ({ statusCode: 429, code: 'V2_BUSY' }), { sleep: () => false });
  assert.throws(() => app.fetch(), /download cancelled/);
  assert.equal(app.mediaCalls().length, 1);
});

test('twelve pre-admission rejections across three downloads use three tickets', () => {
  let attempts = 0;
  const app = load(() => ++attempts % 5 === 0 ? flac('LOSSLESS') : {
    statusCode: 429, code: 'V2_BUSY', retry_after: 2,
  });
  for (const id of ['100', '101', '102']) {
    assert.equal(app.context.fetchDownloadInfo(id, 'LOSSLESS').resolvedQuality, 'LOSSLESS');
    const calls = app.mediaCalls().filter(call => call.body.id === id);
    assert.equal(calls.length, 5);
    assert.equal(new Set(calls.map(call => call.headers['X-Zarz-Ticket'])).size, 1);
    assert.equal(new Set(calls.map(call => JSON.stringify(call.body))).size, 1);
  }
  assert.equal(app.ticketCount(), 3);
  assert.equal(app.sleeps.length, 12);
  assert.ok(app.sleeps.every(ms => ms >= 2000));
  assert.ok(app.calls.every(call => call.timeoutMs === (call.url === '/tickets' ? 20000 : 40000)));
});

test('no nested retry after native busy exhaustion, explicit refusal or quota', () => {
  for (const failure of [
    { code: 'V2_BUSY', retryHandled: true },
    { code: 'V2_BUSY', retryMode: 'none' },
    { code: 'V2_BUSY', retryable: false },
    { code: 'RATE_LIMITED', retry_after_seconds: 86400 },
  ]) {
    const app = load(() => ({ statusCode: 429, ...failure }));
    assert.throws(() => app.fetch('LOSSLESS'));
    assert.equal(app.ticketCount(), 1);
    assert.equal(app.mediaCalls().length, 1);
    assert.deepEqual(app.sleeps, []);
  }
});

test('cancellation between issue and redemption does not submit the ticket', () => {
  const app = load(() => flac(), { isDownloadCancelled: () => app.ticketCount() > 0 });
  assert.throws(() => app.fetch(), /download cancelled/);
  assert.equal(app.ticketCount(), 1);
  assert.equal(app.mediaCalls().length, 0);
});

test('already cancelled lookup does not mint a ticket', () => {
  const app = load(() => { throw new Error('unexpected request'); }, { isDownloadCancelled: () => true });
  assert.throws(() => app.fetch(), /download cancelled/);
  assert.equal(app.calls.length, 0);
});

test('explicitly retryable track unavailability does not confirm quality absence', () => {
  const app = load(() => ({ error: 'Requested quality unavailable', code: 'TRACK_UNAVAILABLE', retryable: true, retryMode: 'poll_existing' }));
  assert.throws(() => app.fetch(), /without confirmation/);
  assert.equal(app.mediaCalls().length, 1);
  assert.equal(app.ticketCount(), 1);
  assert.ok(app.qualities().every(quality => quality === 'DOLBY_ATMOS'));
});

test('a long ticket rate limit stops later tracks without another ticket request', () => {
  const app = load(() => ({ statusCode: 200 }));
  const original = app.context.session.signedFetch;
  let ticketCalls = 0;
  app.context.session.signedFetch = (method, url, body, headers) => {
    if (url === '/tickets') {
      ticketCalls++;
      return { statusCode: 429, error: 'Temporarily blocked', retryAfterSeconds: 3600 };
    }
    return original(method, url, body, headers);
  };
  assert.throws(() => app.fetch('LOSSLESS'), error => error.code === 'RESOLUTION_TIMEOUT' || /rate limited|Temporarily blocked/.test(error.message));
  assert.equal(ticketCalls, 1);
  for (const trackID of ['222', '333', '444']) {
    assert.throws(() => app.context.fetchDownloadInfo(trackID, 'LOSSLESS'), error => error.code === 'RESOLUTION_TIMEOUT');
  }
  assert.equal(ticketCalls, 1, 'the blocked client must not ask for tickets again');
});

test('a long ticket block is asked again after the cap, so a new network recovers', () => {
  const app = load(() => flac('LOSSLESS'));
  const clock = { now: 1_000_000 };
  app.context.clock = clock;
  vm.runInContext('Date.now = function () { return clock.now; };', app.context);
  const original = app.context.session.signedFetch;
  let refused = true;
  let ticketCalls = 0;
  app.context.session.signedFetch = (method, url, body, headers) => {
    if (url === '/tickets') {
      ticketCalls++;
      if (refused) return { statusCode: 429, error: 'Temporarily blocked', retryAfterSeconds: 75151 };
    }
    return original(method, url, body, headers);
  };
  assert.throws(() => app.fetch('LOSSLESS'));
  assert.equal(ticketCalls, 1);

  clock.now += 14 * 60 * 1000;
  assert.throws(() => app.context.fetchDownloadInfo('222', 'LOSSLESS'), error => error.code === 'RESOLUTION_TIMEOUT');
  assert.equal(ticketCalls, 1, 'still inside the capped wait');

  refused = false;
  clock.now += 2 * 60 * 1000;
  assert.equal(app.context.fetchDownloadInfo('333', 'LOSSLESS').resolvedQuality, 'LOSSLESS');
  assert.equal(ticketCalls, 2);
});

test('a short ticket rate limit is not remembered across tracks', () => {
  const app = load(() => ({ statusCode: 200 }));
  let ticketCalls = 0;
  app.context.session.signedFetch = (method, url) => {
    if (url === '/tickets') { ticketCalls++; return ticketCalls === 1 ? { statusCode: 429, error: 'slow down', retryAfterSeconds: 2 } : ok({ ticket_id: 't' + ticketCalls }); }
    return flac('LOSSLESS');
  };
  assert.throws(() => app.fetch('LOSSLESS'));
  assert.equal(ticketCalls, 1);
  assert.equal(app.context.fetchDownloadInfo('101', 'LOSSLESS').resolvedQuality, 'LOSSLESS');
  assert.equal(ticketCalls, 2);
});
