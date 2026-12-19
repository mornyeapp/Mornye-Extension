const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sources = path.join(__dirname, '../sources');
const providers = ['amazon', 'apple-music', 'deezer', 'qobuz-web', 'spotify-web', 'tidal-web', 'ytmusic-spotiflac'];
const name = 'Signal';
const artist = 'The Example';
const normalize = v => String(v || '').trim().toLowerCase();

function runtime(provider) {
  let api;
  const c = vm.createContext({
    registerExtension(value) { api = value; }, URL, URLSearchParams,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    storage: { get() {}, set() {} },
    utils: { isDownloadCancelled: () => false, sleep: () => true },
    matching: {
      normalizeString: normalize,
      compareStrings: (a, b) => normalize(a) === normalize(b) ? 1 : 0,
      compareDuration: (a, b) => Math.abs(a - b) <= 5000 ? 1 : 0,
    },
  });
  vm.runInContext(fs.readFileSync(path.join(sources, provider, 'index.js'), 'utf8'), c);
  const versions = [false, true];
  let filter = 'track';
  let ids = ['12345', '67890'];
  if (provider === 'amazon') {
    filter = 'songs';
    ids = ['B000000001', 'B000000002'];
    c.initSession = () => true;
    c.resolveAmazonURL = () => null;
    const prefix = 'Web.TemplatesInterface.v1_0.Touch.WidgetsInterface.';
    c.callShowSearch = () => ({ methods: [{
      interface: prefix + 'VisualShovelerWidgetElement', primaryText: 'Songs',
      items: versions.map((explicit, i) => ({
        interface: prefix + 'DescriptiveRowItemElement', primaryText: name, secondaryText1: artist,
        primaryTextLink: { deeplink: '/albums/B000000003?trackAsin=' + ids[i] },
        secondaryText3: '3:00', tags: explicit ? ['E'] : [],
      })),
    }] });
  } else if (provider === 'apple-music') {
    filter = 'tracks';
    const data = versions.map((explicit, i) => ({
      id: ids[i], type: 'songs', attributes: {
        name, artistName: artist, durationInMillis: 180000, isrc: 'REC' + i,
        contentRating: explicit ? 'explicit' : 'clean',
      },
    }));
    c.apiGet = () => ({ results: { songs: { data } } });
  } else if (provider === 'deezer') {
    c.deezerGet = () => ({ data: versions.map((explicit, i) => ({
      id: ids[i], title: name, artist: { name: artist }, duration: 180,
      explicit_lyrics: explicit ? '1' : '0',
    })) });
  } else if (provider === 'spotify-web') {
    filter = 'tracks';
    c.ensureInitialized = () => {};
    const items = versions.map((explicit, i) => ({ data: {
      uri: 'spotify:track:' + ids[i], name, trackDuration: { totalMilliseconds: 180000 },
      artists: { items: [{ profile: { name: artist }, uri: 'spotify:artist:abcd' }] },
      contentRating: { label: explicit ? 'EXPLICIT' : 'NONE' },
    } }));
    c.query = () => ({ data: { searchV2: { tracksV2: { items } } } });
  } else if (provider === 'qobuz-web') {
    c.searchTracksViaAPI = () => versions.map((explicit, i) => ({
      id: ids[i], title: name, performer: { name: artist }, duration: 180,
      parental_warning: explicit, isrc: 'REC' + i, maximum_bit_depth: explicit ? 16 : 24,
    }));
  } else if (provider === 'tidal-web') {
    const items = versions.map((explicit, i) => ({
      id: ids[i], title: name, artist: { name: artist }, artists: [{ name: artist }],
      duration: 180, explicit, isrc: 'REC' + i,
      audioQuality: explicit ? 'LOSSLESS' : 'HI_RES_LOSSLESS',
    }));
    c.searchEndpoint = () => ({ items });
    c.fetchTrack = id => items.find(row => row.id === id);
    c.hydrateRawTrack = track => c.formatTrack(track);
  } else {
    filter = 'tracks';
    ids = ['video000001', 'video000002'];
    c.performSearchSync = () => versions.map((explicit, i) => ({
      id: ids[i], title: name, artist, duration: 180, explicit, item_type: 'track',
    }));
  }
  return { c, api, ids, search: (query = name) => api.customSearch(query, {filter}) };
}

test('the switch is enabled by default on the selected providers', () => {
  const selected = [];
  for (const dir of fs.readdirSync(sources, {withFileTypes: true})) {
    if (!dir.isDirectory()) continue;
    const manifest = JSON.parse(fs.readFileSync(path.join(sources, dir.name, 'manifest.json')));
    const flags = (manifest.settings || []).filter(s => s.key === 'preferExplicit');
    if (!flags.length) continue;
    assert.equal(flags.length, 1);
    assert.equal(flags[0].type, 'boolean');
    assert.equal(flags[0].default, true);
    selected.push(dir.name);
  }
  assert.deepEqual(selected.sort(), providers);
});

for (const provider of providers) {
  test(provider + ' ranks both editions on search and honors settings changes', () => {
    const {api, search} = runtime(provider);
    for (const [config, expected] of [[{}, true], [{preferExplicit: false}, false],
      [{settings: {preferExplicit: true}}, true], [{settings: {preferExplicit: false}}, false], [{}, true]]) {
      api.initialize(config);
      const results = search();
      assert.deepEqual(Array.from(results, row => row.explicit), [expected, !expected]);
      if (api.searchTracks) assert.equal(api.searchTracks(name, 10)[0].explicit, expected);
    }
  });

  test(provider + ' honors a requested edition over the saved preference', () => {
    const {api, ids, search} = runtime(provider);
    for (const [suffix, explicit] of [[' (Clean)', false], [' [Explicit]', true]]) {
      api.initialize({preferExplicit: !explicit});
      const title = name + suffix;
      assert.equal(search(title)[0].explicit, explicit);
      if (api.checkAvailability) {
        const result = api.checkAvailability('', title, artist, {duration_ms: 180000});
        assert.equal(result.track_id, ids[Number(explicit)], result.reason);
      }
    }
  });

  if (provider === 'spotify-web') continue;
  test(provider + ' selects a matching provider ID during automatic lookup', () => {
    const {api, ids} = runtime(provider);
    for (const preferExplicit of [true, false]) {
      api.initialize({preferExplicit});
      const result = api.checkAvailability('', name, artist, {duration_ms: 180000});
      assert.equal(result.available, true, result.reason);
      assert.equal(result.track_id, ids[Number(preferExplicit)]);
    }
  });
}

test('a pinned ID or exact recording code takes priority over a preferred edition', () => {
  for (const [provider, options, isrc] of [
    ['amazon', {spotify_id: 'B000000001'}, ''],
    ['deezer', {deezer_id: '12345'}, ''],
    ['apple-music', {}, 'REC0'],
    ['qobuz-web', {}, 'REC0'],
    ['tidal-web', {}, 'REC0'],
    ['ytmusic-spotiflac', {spotify_id: 'video000001', track: {provider_id: 'ytmusic-spotiflac'}}, ''],
  ]) {
    const {api, ids} = runtime(provider);
    api.initialize({});
    const result = api.checkAvailability(isrc, name, artist, options);
    assert.equal(result.track_id, ids[0], provider + ' ' + (result.reason || ''));
  }
});

test('ranking preserves unrelated slots, mixes, long versions, ties and cached input', () => {
  const {c} = runtime('spotify-web');
  const row = {name, artists: artist, duration_ms: 180000, item_type: 'track'};
  const explicit = {...row, explicit: true};
  const items = [
    row, {...explicit, artists: 'Elsewhere'}, {...explicit, name: name + ' (Live)'},
    {...explicit, item_type: 'album'}, {...explicit, duration_ms: 190000},
    {...explicit, name: name + ' (Radio Edit)'}, {...row, name: name + ' [Explicit]'},
    {...explicit, duration_ms: 180100}, {...row, name: name + ' - Clean Version'},
  ].map((item, id) => Object.freeze({...item, id}));
  Object.freeze(items);
  const order = query => Array.from(c.trackVersions.order(items, query), item => item.id);
  assert.deepEqual(order(name), [6, 1, 2, 3, 4, 5, 7, 0, 8]);
  assert.deepEqual(order(name + ' (Clean)'), [8, 1, 2, 3, 4, 5, 0, 6, 7]);
  c.trackVersions.configure({preferExplicit: false});
  assert.deepEqual(order(name), [8, 1, 2, 3, 4, 5, 0, 6, 7]);
  assert.deepEqual(order(name + ' [Explicit]'), [6, 1, 2, 3, 4, 5, 7, 0, 8]);
  assert.equal(c.trackVersions.order([explicit], name)[0], explicit);
  assert.equal(c.trackVersions.title('Clean'), 'Clean');
  assert.equal(c.trackVersions.title('Explicit'), 'Explicit');
  assert.equal(c.trackVersions.title('Song (Remix) [Explicit]'), 'Song (Remix)');
  assert.equal(c.trackVersions.title('Song \u2014 Clean Version'), 'Song');
  assert.equal(c.trackVersions.preference('Song \u2013 Explicit'), 'explicit');
});

for (const provider of ['tidal-web', 'qobuz-web']) {
  test(provider + ' respects strict Hi-Res when only the clean edition qualifies', () => {
    const {api, ids} = runtime(provider);
    api.initialize({preferExplicit: true});
    const options = {quality: 'HI_RES_LOSSLESS', allowFallback: false};
    const strict = api.checkAvailability('', name, artist, options);
    assert.equal(strict.track_id, ids[0], strict.reason);
    const normal = api.checkAvailability('', name, artist, {...options, allowFallback: true});
    assert.equal(normal.track_id, ids[1], normal.reason);
    const pinned = api.checkAvailability('REC1', name, artist, options);
    assert.equal(pinned.available, false);
    assert.match(pinned.reason, /hi-res/i);
  });
}

test('Apple Music distinguishes an explicitly clean song from an unrated copy', () => {
  const {c, api} = runtime('apple-music');
  const data = [undefined, 'explicit', 'clean'].map((contentRating, i) => ({
    id: String(10000 + i), attributes: {name, artistName: artist, durationInMillis: 180000, contentRating},
  }));
  c.apiGet = () => ({results: {songs: {data}}});
  api.initialize({preferExplicit: false});
  assert.equal(api.customSearch(name, {filter: 'tracks', limit: 1})[0].id, c.formatSong(data[2]).id);
  assert.equal(api.checkAvailability('', name, artist, {}).track_id, data[2].id);
});

test('a single edition remains available and missing artists never cause a swap', () => {
  const {c} = runtime('spotify-web');
  const explicit = {name, explicit: true, artists: artist};
  const clean = {name, explicit: false, artists: artist};
  c.trackVersions.configure({});
  assert.equal(c.trackVersions.order([clean], name)[0], clean);
  assert.equal(c.trackVersions.order([clean, {...explicit, artists: ''}], name)[0], clean);
  c.trackVersions.configure({preferExplicit: false});
  assert.equal(c.trackVersions.order([explicit], name)[0], explicit);
});
