const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../sources/amazon/index.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../sources/amazon/manifest.json'), 'utf8'));

function runtime(response) {
  const requests = [];
  let extension;
  const context = vm.createContext({
    URL, URLSearchParams,
    registerExtension(value) { extension = value; },
    log: { info() {}, debug() {}, warn() {}, error() {} },
    http: {
      get(url, headers) {
        requests.push({ url, headers });
        return typeof response === 'function' ? response(url, headers) : response;
      },
    },
  });
  vm.runInContext(source, context);
  return { context, extension, requests };
}

const payload = {
  provider: 'amazon_music',
  asin: 'B0CCJXZNJ3',
  syncType: 'LINE_SYNCED',
  instrumental: false,
  plainLyrics: 'First line\nSecond line',
  lines: [
    { startTimeMs: 0, words: 'First line', endTimeMs: 1200 },
    { startTimeMs: 1300, words: 'Second line', endTimeMs: 2500 },
  ],
};

test('amazon manifest advertises the lyrics provider capability', () => {
  assert.ok(manifest.type.includes('lyrics_provider'));
  assert.equal(manifest.version, runtime(null).context.EXTENSION_VERSION);
  assert.equal(typeof runtime(null).extension.fetchLyrics, 'function');
});

test('fetchLyrics resolves an ASIN, calls the public endpoint and returns Mornye schema', () => {
  const app = runtime({ statusCode: 200, body: JSON.stringify(payload) });
  let searchArgs = null;
  app.context.resolveAmazonLyricsASIN = (track, artist, album, durationMs) => {
    searchArgs = [track, artist, album, durationMs];
    return 'B0CCJXZNJ3';
  };
  const result = app.extension.fetchLyrics('First', 'Artist', 'Album', 205);
  assert.deepEqual(searchArgs, ['First', 'Artist', 'Album', 205000]);
  assert.equal(app.requests.length, 1);
  assert.equal(app.requests[0].url, 'https://api.zarz.moe/amazon-music/lyrics?asin=B0CCJXZNJ3&territory=US');
  assert.deepEqual(JSON.parse(JSON.stringify(app.requests[0].headers)), { Accept: 'application/json' });
  const normalized = JSON.parse(JSON.stringify(result));
  assert.equal(normalized.provider, 'Amazon Music');
  assert.equal(normalized.syncType, 'LINE_SYNCED');
  assert.equal(normalized.instrumental, false);
  assert.equal(normalized.plainLyrics, payload.plainLyrics);
  assert.deepEqual(normalized.lines, payload.lines);
});

test('successful lyrics are cached per track without another search or HTTP request', () => {
  const app = runtime({ statusCode: 200, body: JSON.stringify(payload) });
  let searches = 0;
  app.context.resolveAmazonLyricsASIN = () => { searches += 1; return 'B0CCJXZNJ3'; };
  const first = app.extension.fetchLyrics('First', 'Artist', '', 205);
  const second = app.extension.fetchLyrics('First', 'Artist', '', 205);
  assert.deepEqual(second, first);
  assert.equal(searches, 1);
  assert.equal(app.requests.length, 1);
});

test('HTTP failures and malformed lyrics return null', () => {
  for (const response of [
    { statusCode: 404, body: 'Not found' },
    { statusCode: 503, body: '{"error":{"code":"UNAVAILABLE"}}' },
    { error: 'timeout' },
    { statusCode: 200, body: 'not-json' },
    { statusCode: 200, body: '{"lines":[],"plainLyrics":""}' },
    { statusCode: 200, body: JSON.stringify({
      syncType: 'LINE_SYNCED', lines: [{ startTimeMs: 0, words: '...', endTimeMs: 9000 }], plainLyrics: '...',
    }) },
  ]) {
    const app = runtime(response);
    app.context.resolveAmazonLyricsASIN = () => 'B0CCJXZNJ3';
    assert.equal(app.extension.fetchLyrics('First', 'Artist', '', 205), null);
  }
});

test('a song without lyrics gives an empty answer that is asked for only once', () => {
  const noMatch = runtime(null);
  let searches = 0;
  noMatch.context.resolveAmazonLyricsASIN = () => { searches += 1; return null; };
  const notFound = runtime({ statusCode: 404, body: '{"error":{"code":"LYRICS_NOT_FOUND"}}' });
  notFound.context.resolveAmazonLyricsASIN = () => 'B0CCJXZNJ3';
  for (const app of [noMatch, notFound]) {
    for (let i = 0; i < 2; i++) {
      const result = app.extension.fetchLyrics('First', 'Artist', '', 205);
      assert.equal(result.lines.length, 0);
      assert.equal(result.plainLyrics, '');
      assert.equal(result.instrumental, false);
    }
  }
  assert.equal(searches, 1);
  assert.equal(noMatch.requests.length, 0);
  assert.equal(notFound.requests.length, 1);
});

test('dots for a break in the singing become a timed line without words', () => {
  const lines = [
    { startTimeMs: 0, words: '...', endTimeMs: 9000 },
    { startTimeMs: 9000, words: 'First line...', endTimeMs: 12000 },
    { startTimeMs: 12000, words: '\u2026', endTimeMs: 20000 },
    { startTimeMs: 20000, words: 'Second line', endTimeMs: 24000 },
  ];
  const answer = syncType => {
    const app = runtime({ statusCode: 200, body: JSON.stringify({
      syncType, lines, plainLyrics: '...\nFirst line...\n\n\u2026\nSecond line',
    }) });
    app.context.resolveAmazonLyricsASIN = () => 'B0CCJXZNJ3';
    return JSON.parse(JSON.stringify(app.extension.fetchLyrics('First', 'Artist', '', 205)));
  };
  const synced = answer('LINE_SYNCED');
  assert.deepEqual(synced.lines.map(line => line.words), [' ', 'First line...', ' ', 'Second line']);
  assert.deepEqual(synced.lines.map(line => line.startTimeMs), [0, 9000, 12000, 20000]);
  assert.equal(synced.plainLyrics, 'First line...\n\nSecond line');
  assert.deepEqual(answer('UNSYNCED').lines.map(line => line.words), ['First line...', 'Second line']);
});

test('a duet matches whatever the order and the separator, a different credit does not', () => {
  const app = runtime(fakeResponse);
  const asin = (artist, credit) => {
    app.context.customSearchSync = () => [song('First', credit)];
    return app.context.resolveAmazonLyricsASIN('First', artist, '', 205000);
  };
  for (const credit of ['One Singer & Two Singer', 'Two Singer & One Singer', 'Two Singer feat. One Singer']) {
    assert.equal(asin('One Singer, Two Singer', credit), 'B000000001', credit);
  }
  assert.equal(asin('One Singer, Two Singer', 'One Singer & Three Singer'), null);
  assert.equal(asin('Two Singer', 'One Singer & Two Singer'), null);
});

test('unsynced and plain-only lyrics keep valid schema', () => {
  const unsynced = runtime({ statusCode: 200, body: JSON.stringify({
    syncType: 'LINE_SYNCED',
    lines: [
      { startTimeMs: 0, endTimeMs: 0, words: 'one' },
      { startTimeMs: 0, endTimeMs: 0, words: 'two' },
    ],
    plainLyrics: '',
  }) });
  unsynced.context.resolveAmazonLyricsASIN = () => 'B0CCJXZNJ3';
  const unsyncedResult = unsynced.extension.fetchLyrics('First', 'Artist', '', 205);
  assert.equal(unsyncedResult.syncType, 'UNSYNCED');
  assert.equal(unsyncedResult.plainLyrics, 'one\ntwo');
  assert.equal(unsyncedResult.lines.length, 2);

  const plain = runtime({ statusCode: 200, body: JSON.stringify({
    syncType: 'UNSYNCED',
    lines: [],
    plainLyrics: 'Plain one\nPlain two',
  }) });
  plain.context.resolveAmazonLyricsASIN = () => 'B0CCJXZNJ3';
  const plainResult = plain.extension.fetchLyrics('First', 'Artist', '', 205);
  assert.equal(plainResult.syncType, 'UNSYNCED');
  assert.equal(plainResult.lines.length, 0);
  assert.equal(plainResult.plainLyrics, 'Plain one\nPlain two');
  assert.equal(plainResult.provider, 'Amazon Music');
});

function song(name, artists, id = 'B000000001', album_name = 'Album') {
  return { item_type: 'track', name, artists, id, duration_ms: 205000, album_name };
}

function fakeResponse(url) {
  const { searchParams } = new URL(url);
  return { statusCode: 200, body: JSON.stringify({
    ...payload, asin: searchParams.get('asin'), territory: searchParams.get('territory'),
  }) };
}

test('retains the V2 device and proof-of-work capabilities and the published application floor', () => {
  assert.equal(manifest.minAppVersion, '5.6.0');
  assert.equal(manifest.signedSession.sharedDeviceVerification, true);
  assert.equal(manifest.signedSession.proofOfWork, true);
  assert.equal(manifest.signedSession.endpoints.tickets, '/tickets');
  assert.ok(manifest.settings.some(setting => setting.key === 'preferExplicit'));
  assert.ok(manifest.settings.some(setting => setting.key === 'customEndpoint'));
});

for (const [title, artist] of [['テスト曲', '音楽家'], ['테스트', '가수'], ['測試', '歌手'], ['اختبار', 'فنان']]) {
  test('matches Unicode titles and artists without selecting the wrong credit: ' + title, () => {
    const app = runtime(fakeResponse);
    const searches = [];
    app.context.customSearchSync = (query, options) => {
      searches.push(query);
      assert.equal(options.filter, 'songs');
      return [song(title, '別人', 'B000000002'), song(title, artist)];
    };
    assert.ok(app.extension.fetchLyrics(title, artist, 'Album', 205));
    assert.deepEqual(searches, [title]);
    assert.match(app.requests[0].url, /asin=B000000001&territory=US$/);
  });
}

test('album and territory distinguish cache entries and the selected ASIN', () => {
  const app = runtime(fakeResponse);
  app.context.customSearchSync = () => [
    song('First', 'Singer', 'B000000001', 'A'), song('First', 'Singer', 'B000000002', 'B')
  ];
  app.context._session.musicTerritory = 'JP';
  const fetch = album => app.extension.fetchLyrics('First', 'Singer', album, 205);
  assert.ok(fetch('B'));
  assert.ok(fetch('A'));
  assert.ok(fetch('B'));
  app.context._session.musicTerritory = 'uk';
  assert.ok(fetch('B'));
  app.context._session.musicTerritory = 'GB';
  assert.ok(fetch('B'));
  app.context._session.musicTerritory = 'not-a-region';
  assert.ok(fetch('B'));
  assert.deepEqual(app.requests.map(r => new URL(r.url).search), [
    '?asin=B000000002&territory=JP', '?asin=B000000001&territory=JP',
    '?asin=B000000002&territory=GB', '?asin=B000000002&territory=US'
  ]);
});

test('parsed search data can disambiguate releases with the same title and duration', () => {
  const app = runtime(fakeResponse);
  app.context.callShowSearch = () => ({ methods: [{
    interface: 'Web.TemplatesInterface.v1_0.Touch.WidgetsInterface.VisualShovelerWidgetElement',
    items: ['A', 'B'].map((album, i) => ({
      interface: 'Web.TemplatesInterface.v1_0.Touch.WidgetsInterface.DescriptiveRowItemElement',
      primaryText: 'First', secondaryText1: 'Artist', secondaryText2: album, secondaryText3: '03:25',
      primaryTextLink: { deeplink: '/albums/B000000010?trackAsin=B00000000' + (i + 1) },
    })),
  }] });
  assert.ok(app.extension.fetchLyrics('First', 'Artist', 'B', 205));
  assert.equal(new URL(app.requests[0].url).searchParams.get('asin'), 'B000000002');
});

test('lyrics region selection never changes download settings or transmits a custom endpoint key', () => {
  const app = runtime(fakeResponse);
  app.context.initSession = () => {};
  app.context.customSearchSync = () => [song('First', 'Artist')];
  app.extension.initialize({ settings: {
    lyricsTerritory: 'DE', homeCountry: 'JP', customEndpoint: 'https://test.invalid', customEndpointApiKey: 'fixture-only',
  } });
  assert.ok(app.extension.fetchLyrics('First', 'Artist', 'Album', 205));
  assert.equal(app.context._homeCountry, 'JP');
  assert.equal(app.context.CONFIG.musicTerritory, 'US');
  assert.equal(new URL(app.requests[0].url).searchParams.get('territory'), 'DE');
  assert.doesNotMatch(JSON.stringify(app.requests), /test.invalid|fixture-only/);
});

test('a different ASIN or territory, server error or invalid match cannot enter cache', () => {
  const app = runtime(() => {
    const response = [{ ...payload, territory: 'JP' }, { ...payload, asin: 'B000000099' },
      { ...payload, error: 'invalid' }, payload][app.requests.length - 1];
    return { statusCode: 200, body: JSON.stringify(response) };
  });
  app.context.customSearchSync = () => [song('First', 'Artist', 'B0CCJXZNJ3')];
  for (let i = 0; i < 3; i++) assert.equal(app.extension.fetchLyrics('First', 'Artist', 'Album', 205), null);
  assert.ok(app.extension.fetchLyrics('First', 'Artist', 'Album', 205));
  assert.ok(app.extension.fetchLyrics('First', 'Artist', 'Album', 205));
  assert.equal(app.requests.length, 4);
  assert.equal(app.extension.fetchLyrics('First', 'Artist', 'Album', 123).lines.length, 0);
  assert.equal(app.requests.length, 4);
});

test('single untimed line is unsynced and a transient failure can retry', () => {
  const app = runtime(() => app.requests.length === 1 ? { statusCode: 429 } :
    { statusCode: 200, body: JSON.stringify({ syncType: 'LINE_SYNCED', lines: [{ words: 'fixture' }] }) });
  app.context.customSearchSync = () => [song('First', 'Artist')];
  assert.equal(app.extension.fetchLyrics('First', 'Artist', 'Album', 205), null);
  assert.equal(app.extension.fetchLyrics('First', 'Artist', 'Album', 205).syncType, 'UNSYNCED');
});

test('lyrics select the configured edition without mutating search results', () => {
  const app = runtime(fakeResponse);
  const rows = [
    { ...song('First', 'Artist', 'B000000004'), clean: true },
    { ...song('First', 'Artist', 'B000000005'), explicit: true }
  ];
  app.context.customSearchSync = () => rows;
  assert.ok(app.extension.fetchLyrics('First', 'Artist', 'Album', 205));
  app.context.trackVersions.configure({ preferExplicit: false });
  assert.ok(app.extension.fetchLyrics('First', 'Artist', 'Album', 205));
  assert.deepEqual(app.requests.map(r => new URL(r.url).searchParams.get('asin')), ['B000000005', 'B000000004']);
  assert.equal(rows[0].id, 'B000000004');
});
