const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../sources/amazon/index.js'), 'utf8');
const spotifyID = '0123456789abcdefghijkl';
const deezerURL = 'https://www.deezer.com/track/123';
const spotifyURL = `https://open.spotify.com/track/${spotifyID}`;
const amazonURL = 'https://music.amazon.com/albums/B000000001?trackAsin=B000000002';
const webURL = url => `https://song.link/${encodeURIComponent(url)}`;

function page(url = amazonURL, show = true) {
  const data = { props: { pageProps: { pageData: { sections: [
    { links: [{ platform: 'amazonMusic', url, show }] },
  ] } } } };
  return `<script nonce="fixture" type="application/json" id = '__NEXT_DATA__'>${JSON.stringify(data)}</script>`;
}

function runtime(respond, overrides = {}) {
  const calls = [], signedCalls = [];
  let extension;
  const context = vm.createContext({
    URL, URLSearchParams,
    registerExtension(value) { extension = value; },
    log: { info() {}, debug() {}, warn() {}, error() {} },
    utils: { isDownloadCancelled: () => false, randomUserAgent: () => 'FixtureBrowser/152', ...overrides },
    session: { signedFetch(...args) { signedCalls.push(args); throw new Error('resolver must not use a signed session'); } },
    fetch(url, options) { calls.push({ url, options }); return respond(url, options); },
  });
  vm.runInContext(source, context);
  return { context, extension, calls, signedCalls };
}

test('Deezer matching uses one web page, preserves trackAsin and needs no signed session', () => {
  const app = runtime(() => ({ ok: true, text: () => page() }));
  const result = app.extension.checkAvailability('USAAA2600001', 'Signal', 'Artist', {
    deezer_id: '123', spotify_id: spotifyID,
  });
  assert.equal(result.available, true);
  assert.equal(result.track_id, 'B000000002');
  assert.deepEqual(app.calls.map(call => call.url), [webURL(deezerURL)]);
  assert.equal(app.calls[0].options.headers.Accept, 'text/html,application/xhtml+xml');
  assert.equal(app.calls[0].options.headers['User-Agent'], 'FixtureBrowser/152');
  assert.deepEqual(app.signedCalls, []);
});

for (const response of [
  { ok: false, status: 401 },
  { ok: true, text: () => '<script id="__NEXT_DATA__">invalid</script>' },
  { ok: true, text: () => page(amazonURL, false) },
  { ok: true, text: () => page('https://music.amazon.com.evil.test/tracks/B000000002') },
  { ok: true, text: () => page('https://music.amazon.com/albums/B000000001') },
]) {
  test(`Spotify web fallback after unusable Deezer response ${response.status || response.text()}`, () => {
    const app = runtime(url => url === webURL(deezerURL) ? response : { ok: true, text: () => page() });
    assert.equal(app.context.resolveAmazonURL('USAAA2600001', spotifyID, '123'), amazonURL);
    assert.deepEqual(app.calls.map(call => call.url), [webURL(deezerURL), webURL(spotifyURL)]);
    assert.deepEqual(app.signedCalls, []);
  });
}

test('ISRC-only matching resolves Deezer once, then uses its web page', () => {
  const lookup = 'https://api.deezer.com/track/isrc:USAAA2600001';
  const app = runtime(url => url === lookup
    ? { ok: true, json: () => ({ id: 123 }) }
    : { ok: true, text: () => page() });
  assert.equal(app.context.resolveAmazonURL('USAAA2600001', null, null), amazonURL);
  assert.deepEqual(app.calls.map(call => call.url), [lookup, webURL(deezerURL)]);
  assert.deepEqual(app.signedCalls, []);
});

for (const id of [0, '', 'invalid/path']) {
  test(`invalid Deezer ISRC result ${JSON.stringify(id)} retains Songstats fallback`, () => {
    const lookup = 'https://api.deezer.com/track/isrc:USAAA2600001';
    const songstats = 'https://songstats.com/USAAA2600001?ref=ISRCFinder';
    const app = runtime(url => url === lookup
      ? { ok: true, json: () => ({ id }) }
      : { ok: true, text: () => `<script type="application/ld+json">${JSON.stringify({ sameAs: [amazonURL] })}</script>` });
    assert.equal(app.context.resolveAmazonURL('USAAA2600001', '987', null), amazonURL);
    assert.deepEqual(app.calls.map(call => call.url), [lookup, songstats]);
    assert.deepEqual(app.signedCalls, []);
  });
}

test('empty resolver results retain exact Amazon catalog search', () => {
  const app = runtime(() => ({ ok: true, text: () => page(amazonURL, false) }));
  app.context.resolveAmazonTrackBySearch = (title, artist, duration) => {
    assert.deepEqual([title, artist, duration], ['Signal', 'Artist', 180000]);
    return { id: 'B000000002' };
  };
  const result = app.extension.checkAvailability('', 'Signal', 'Artist', {
    spotify_id: spotifyID, duration_ms: 180000,
  });
  assert.equal(result.track_id, 'B000000002');
  assert.deepEqual(app.calls.map(call => call.url), [webURL(spotifyURL)]);
});

test('an explicit Amazon ID still checks the canonical duration before transfer', () => {
  const { context, extension } = runtime(() => assert.fail('unexpected HTTP request'));
  const available = extension.checkAvailability('', 'Signal', 'Artist', {
    spotify_id: 'B000000002', duration_ms: 229000,
    track: { id: 'B000000002', provider_id: 'amazon', external_urls: amazonURL, duration_ms: 190569 },
  });
  context.callZarzMedia = () => assert.fail('wrong recording must not transfer');
  const result = extension.download(available.track_id, 'best', '/song.flac', null, {
    preparedContext: available.prepared_context,
  });
  assert.equal(result.error_type, 'not_found');
});

test('linked recordings with the same ISRC still need the requested duration', () => {
  const { context, extension } = runtime(() => assert.fail('unexpected HTTP request'));
  const track = {
    id: 'B000000002', name: 'Signal', artists: 'Above & Beyond', item_type: 'track',
    isrc: 'USAAA2600001', duration_ms: 190569, provider_id: 'amazon',
  };
  context.resolveAmazonURL = () => amazonURL;
  context.getCanonicalCatalogTrack = () => track;
  const check = () => extension.checkAvailability(track.isrc, 'Signal (Original Mix)', track.artists, {
    duration_ms: 229000, track: { ...track, duration_ms: 229000, provider_id: 'other' },
  });
  context.customSearchSync = () => [
    { ...track, duration_ms: 229000 },
    { ...track, id: 'B000000003', artists: 'Above', duration_ms: 229000 },
  ];
  assert.equal(check().available, false);
  context.customSearchSync = () => [{ ...track, id: 'B000000004', duration_ms: 226668 }];
  const available = check();
  assert.equal(available.track_id, 'B000000004');
  const metadata = available.prepared_context.web_metadata;
  assert.equal(context.applyAmazonTrackToDownloadResult({}, metadata).duration_ms, 226668);
  context.callZarzMedia = () => ({ codec: 'flac', meta: { durationMs: 190569 } });
  context.file = { download: () => assert.fail('wrong recording must not transfer') };
  const result = extension.download(available.track_id, 'best', '/offline.flac', null, {
    preparedContext: available.prepared_context,
  });
  assert.equal(result.error_type, 'not_found');
});

for (const afterFirstPage of [false, true]) {
  test(`cancellation ${afterFirstPage ? 'between pages' : 'before matching'} stops network requests`, () => {
    let cancelled = !afterFirstPage;
    const app = runtime(() => {
      cancelled = true;
      return { ok: false, status: 503 };
    }, { isDownloadCancelled: () => cancelled });
    assert.throws(() => app.context.resolveAmazonURL('', spotifyID, '123'), error => error.code === 'CANCELLED');
    assert.equal(app.calls.length, afterFirstPage ? 1 : 0);
  });
}

test('exhausted resolution budget prevents matching requests', () => {
  const app = runtime(() => assert.fail('unexpected request'), { getResolutionRemainingMs: () => 0 });
  assert.throws(() => app.context.resolveAmazonURL('', spotifyID, '123'), error => error.code === 'RESOLUTION_TIMEOUT');
  assert.equal(app.calls.length, 0);
});

test('older hosts use Chrome 152 fallback user agents', () => {
  const app = runtime(() => assert.fail('unexpected request'), { randomUserAgent: undefined });
  assert.ok(app.context.USER_AGENTS.every(ua => ua.includes('Chrome/152.0.0.0')));
  assert.ok(app.context.getRandomUA().includes('Chrome/152.0.0.0'));
});

test('Apple track six falls back to Amazon catalog search without its contributor suffix', () => {
  const app = runtime(() => assert.fail('unexpected HTTP request'));
  app.context.resolveAmazonURL = () => null;
  const queries = [];
  app.context.customSearchSync = (query, options) => {
    assert.equal(options.filter, 'songs');
    queries.push(query);
    return query === 'Dovein Nain Jenny Johal' ? [{
      id: 'B000000006', item_type: 'track', name: 'Dovein Nain',
      artists: 'Jenny Johal feat. Jatinder Shah', duration_ms: 188000,
    }] : [];
  };
  const result = app.extension.checkAvailability('UKC5K1600606', 'Dovein Nain (with Jatinder Shah)', 'Jenny Johal', { duration_ms: 188000 });
  assert.equal(result.available, true);
  assert.equal(result.track_id, 'B000000006');
  assert.deepEqual(queries, ['Dovein Nain (with Jatinder Shah)', 'Dovein Nain Jenny Johal']);
});

test('a plain title is also searched with its primary artist', () => {
  const app = runtime(() => assert.fail('unexpected HTTP request'));
  app.context.resolveAmazonURL = () => null;
  const queries = [];
  app.context.customSearchSync = (query, options) => {
    assert.equal(options.filter, 'songs');
    queries.push(query);
    if (query === 'Signal') {
      return [
        { id: 'B000000011', item_type: 'track', name: 'Signal', artists: 'Another Artist', duration_ms: 180000 },
        { id: 'B000000012', item_type: 'track', name: 'Signal', artists: 'Third Artist', duration_ms: 181000 },
      ];
    }
    return query === 'Signal Lead Artist' ? [{
      id: 'B000000013', item_type: 'track', name: 'Signal',
      artists: 'Lead Artist, Guest Artist', duration_ms: 180500,
    }] : [];
  };
  const result = app.extension.checkAvailability('USAAA2600013', 'Signal', 'Lead Artist, Guest Artist', { duration_ms: 180000 });
  assert.equal(result.available, true);
  assert.equal(result.track_id, 'B000000013');
  assert.deepEqual(queries, ['Signal', 'Signal Lead Artist']);
});

test('simplifying Apple credits keeps artist, duration and recording checks', () => {
  for (const candidate of [
    { name: 'Signal (Live)', artists: 'Lead Artist', duration_ms: 180000 },
    { name: 'Signal', artists: 'Another Artist', duration_ms: 180000 },
    { name: 'Signal', artists: 'Lead Artist', duration_ms: 30000 },
  ]) {
    const app = runtime(() => assert.fail('unexpected HTTP request'));
    app.context.customSearchSync = () => [{ id: 'B000000006', item_type: 'track', ...candidate }];
    assert.equal(app.context.resolveAmazonTrackBySearch('Signal (with Guest Artist)', 'Lead Artist', 180000), null);
  }
});

const appleTitle = 'Jab Mila Tu';
const appleArtists = 'Vishal & Shekhar & Vishal Dadlani';
const appleAlbum = 'I Hate Luv Storys (Original Motion Picture Soundtrack)';
const appleOptions = {
  track: { provider_id: 'apple-music', album_name: appleAlbum },
  spotify_id: '372906475', deezer_id: '98068114', duration_ms: 252000,
};
const recording = {
  id: 'B003UY7Q00', name: appleTitle, item_type: 'track', provider_id: 'amazon',
  artists: 'Vishal Dadlani, Shekhar Ravjiani & Anvita Dutt Guptan',
  isrc: 'INS171000174', duration_ms: 252000,
  external_urls: 'https://music.amazon.com/tracks/B003UY7Q00',
};
const checkApple = app => app.extension.checkAvailability(recording.isrc, appleTitle, appleArtists, appleOptions);

test('Apple metadata resolves the source song and accepts verified reordered credits', () => {
  const appleURL = webURL('https://music.apple.com/us/song/372906475');
  const app = runtime(url => url === appleURL
    ? { ok: true, text: () => page(recording.external_urls) }
    : { ok: false, status: 403 });
  app.context.getCanonicalCatalogTrack = id => id === recording.id ? recording : null;
  const result = checkApple(app);
  assert.equal(result.track_id, recording.id);
  assert.equal(result.prepared_context.web_metadata.isrc, recording.isrc);
  assert.deepEqual(app.calls.map(call => call.url), [appleURL]);
  assert.deepEqual(app.signedCalls, []);
});

test('only an Apple source with a numeric song ID can use the Apple link', () => {
  for (const [owner, id] of [['other', '372906475'], ['apple-music', '123?i=456'], ['', '372906475']]) {
    const app = runtime(() => ({ ok: true, text: () => page() }));
    app.extension.checkAvailability('', 'Signal', 'Artist', {
      spotify_id: id, deezer_id: '123', track: { provider_id: owner, id: '372906475' },
    });
    assert.deepEqual(app.calls.map(call => call.url), [webURL(deezerURL)]);
  }
});

test('a shared contributor alone cannot override recording and version checks', () => {
  const { context } = runtime(() => assert.fail('unexpected request'));
  const matches = fields => context.amazonRecordingMatches(
    { ...recording, ...fields }, appleTitle, appleArtists, 252000, recording.isrc,
  );
  assert.equal(matches({}), true);
  for (const fields of [
    { isrc: '' }, { isrc: 'INS171000175' }, { duration_ms: 0 }, { duration_ms: 180000 },
    { name: appleTitle + ' (Live)' }, { name: appleTitle + ' (Remix)' }, { name: '' },
    { artists: 'Vishal, Someone Else' }, { artists: 'Unrelated Artist' },
  ]) assert.equal(matches(fields), false, JSON.stringify(fields));
});

test('an exact album can recover the recording when the link services miss', () => {
  const app = runtime(() => assert.fail('unexpected request'));
  app.context.resolveAmazonURL = () => null;
  const albums = [];
  app.context.customSearchSync = (query, options) => {
    if (options.filter !== 'albums') return [];
    assert.equal(query, appleAlbum);
    return [
      { item_type: 'album', id: 'B000000001', name: appleAlbum + ' (Live)' },
      { item_type: 'album', id: 'B003UY2K4W', name: appleAlbum },
    ];
  };
  app.context.getAlbum = id => {
    albums.push(id);
    return { tracks: [{ ...recording, id: 'B000000003', isrc: 'INS171000175' }, recording] };
  };
  assert.equal(checkApple(app).track_id, recording.id);
  assert.deepEqual(albums, ['B003UY2K4W']);
  assert.deepEqual(app.signedCalls, []);
});

test('an album row with missing ISRC must be verified before accepting different credits', () => {
  const app = runtime(() => assert.fail('unexpected request'));
  app.context.resolveAmazonURL = () => null;
  app.context.customSearchSync = (_, options) => options.filter === 'albums'
    ? [{ item_type: 'album', id: 'B003UY2K4W', name: appleAlbum }] : [];
  app.context.getAlbum = () => ({ tracks: [{ ...recording, isrc: '', duration_ms: 0 }] });
  let calls = 0;
  app.context.getCanonicalCatalogTrack = () => ++calls === 1 ? { ...recording, isrc: 'INS171000175' } : recording;
  assert.equal(checkApple(app).available, false);
  assert.equal(calls, 1);
  assert.equal(checkApple(app).track_id, recording.id);
  assert.equal(calls, 2);
});

test('cancellation during the album lookup stops further matching', () => {
  let cancelled = false;
  const app = runtime(() => assert.fail('unexpected request'), { isDownloadCancelled: () => cancelled });
  app.context.resolveAmazonURL = () => null;
  app.context.customSearchSync = (_, options) => {
    if (options.filter !== 'albums') return [];
    cancelled = true;
    return [{ item_type: 'album', id: 'B003UY2K4W', name: appleAlbum }];
  };
  app.context.getAlbum = () => assert.fail('cancelled');
  assert.throws(() => checkApple(app), error => error.code === 'CANCELLED');
});

test('Apple metadata to Amazon album uses the real search, album and track parsers offline', () => {
  const album = 'B003UY2K4W';
  const schema = {
    '@type': 'MusicAlbum', '@id': 'https://music.amazon.com/albums/' + album, name: appleAlbum,
    track: [{ '@type': 'MusicRecording', '@id': recording.external_urls, name: appleTitle,
      duration: 'PT4M12S', isrcCode: recording.isrc }],
  };
  const widget = 'Web.TemplatesInterface.v1_0.Touch.WidgetsInterface.';
  const queries = [];
  const app = runtime((url, options) => {
    const endpoint = new URL(url);
    if (endpoint.hostname === 'song.link') return { ok: true, text: () => page(amazonURL, false) };
    if (endpoint.hostname === 'songstats.com') return { ok: false, status: 403 };
    if (endpoint.pathname === '/config.json') return { ok: true, status: 200, json: () => ({
      deviceId: 'fixture', sessionId: 'fixture', csrf: { token: 'test', ts: '1', rnd: '2' },
    }) };
    if (endpoint.pathname === '/api/showSearch') {
      queries.push(JSON.parse(options.body).suggestedKeyword);
      return { ok: true, status: 200, json: () => ({ methods: [{
        interface: widget + 'VisualShovelerWidgetElement', items: [{
          interface: widget + 'SquareVerticalItemElement', primaryText: appleAlbum,
          primaryLink: { deeplink: '/albums/' + album },
        }],
      }] }) };
    }
    if (endpoint.pathname === '/api/showHome') return { ok: true, status: 200, text: () => JSON.stringify({
      methods: [{ innerHTML: JSON.stringify(schema) }, {
        interface: widget + 'DescriptiveRowItemElement', primaryText: appleTitle,
        primaryTextLink: { deeplink: '/albums/' + album + '?trackAsin=' + recording.id },
        secondaryText1: recording.artists, secondaryText3: '04:12',
      }],
    }) };
    assert.fail('unexpected request');
  });
  const result = checkApple(app);
  assert.equal(result.track_id, recording.id);
  assert.equal(result.prepared_context.web_metadata.isrc, recording.isrc);
  assert.equal(result.prepared_context.web_metadata.duration_ms, 252000);
  assert.deepEqual(queries, [appleAlbum]);
  assert.equal(app.calls.length, 6);
  assert.deepEqual(app.signedCalls, []);
});

test('a conflicting album row cannot reappear as an unverified song search hit', () => {
  const app = runtime(() => assert.fail('unexpected request'));
  app.context.resolveAmazonURL = () => null;
  app.context.customSearchSync = (_, options) => options.filter === 'albums'
    ? [{ item_type: 'album', id: 'B003UY2K4W', name: appleAlbum }]
    : [{ ...recording, isrc: '', artists: appleArtists }];
  app.context.getAlbum = () => ({ tracks: [{ ...recording, isrc: 'INS171000175' }] });
  assert.equal(checkApple(app).available, false);
});

test('a transport failure during availability does not become an empty search', () => {
  const app = runtime(() => assert.fail('unexpected request'));
  app.context.resolveAmazonURL = () => null;
  app.context.callShowSearch = () => null;
  assert.equal(checkApple(app).reason, 'amazon_search_unavailable');
});

test('Apple links are checked even when the host has no duration', () => {
  const app = runtime(() => ({ ok: true, text: () => page(recording.external_urls) }));
  app.context.getCanonicalCatalogTrack = () => ({ ...recording, isrc: 'INS171000175' });
  app.context.customSearchSync = () => [];
  const result = app.extension.checkAvailability(recording.isrc, appleTitle, appleArtists,
    { ...appleOptions, duration_ms: 0 });
  assert.equal(result.available, false);
});

test('a missing linked recording falls back to catalog search', () => {
  const app = runtime(() => ({ ok: true, text: () => page(amazonURL) }));
  app.context.getCanonicalCatalogTrack = () => null;
  app.context.customSearchSync = (_, options) => options.filter === 'songs' ? [recording] : [];
  assert.equal(checkApple(app).track_id, recording.id);
});

test('the availability budget stops the album fallback after search', () => {
  let budget = 5000;
  const app = runtime(() => assert.fail('unexpected request'), { getResolutionRemainingMs: () => budget });
  app.context.resolveAmazonURL = () => null;
  app.context.customSearchSync = () => {
    budget = 0;
    return [{ item_type: 'album', id: 'B003UY2K4W', name: appleAlbum }];
  };
  app.context.getAlbum = () => assert.fail('out of time');
  assert.throws(() => checkApple(app), error => error.code === 'RESOLUTION_TIMEOUT');
});
