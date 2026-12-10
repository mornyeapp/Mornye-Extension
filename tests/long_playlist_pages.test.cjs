const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function runtime(provider) {
  const context = vm.createContext({
    registerExtension() {},
    log: { info() {}, debug() {}, warn() {}, error() {} },
    utils: { isRequestCancelled: () => false, isDownloadCancelled: () => false },
  });
  vm.runInContext(fs.readFileSync(
    path.join(__dirname, '../sources', provider, 'index.js'), 'utf8'
  ), context);
  return context;
}

function pageOf(from, count, total, makeItem) {
  return Array.from({ length: Math.min(count, total - from) }, (_, index) => makeItem(from + index));
}

test('Tidal reads all 2,000 songs in order and preserves repeated tracks', () => {
  const context = runtime('tidal-web');
  const calls = [];
  const playlistID = '10000000-0000-0000-0000-000000000001';
  const idAt = index => index === 800 ? 1 : index + 1;
  context.fetchPlaylist = () => ({ uuid: playlistID, title: 'Example playlist', numberOfTracks: 2000 });
  context.fetchPlaylistItemsPage = (id, offset, limit) => {
    assert.equal(id, playlistID);
    calls.push([offset, limit]);
    return {
      totalNumberOfItems: 2000,
      items: pageOf(offset, limit, 2000, index => ({
        type: 'track', item: { id: idAt(index), title: 'Example track' },
      })),
    };
  };
  const playlist = context.getPlaylist(playlistID);
  assert.equal(playlist.total_tracks, 2000);
  assert.deepEqual(Array.from(playlist.tracks, track => track.id),
    Array.from({ length: 2000 }, (_, index) => 'tidal:' + idAt(index)));
  assert.deepEqual(calls, Array.from({ length: 20 }, (_, index) => [index * 100, 100]));
});

test('Tidal advances past videos and short pages when only the track count is known', () => {
  const context = runtime('tidal-web');
  const playlistID = '10000000-0000-0000-0000-000000000001';
  const offsets = [];
  const items = [
    { type: 'track', item: { id: 1 } }, { type: 'video', item: { id: 2 } },
    { type: 'track', item: { id: 3 } },
  ];
  context.fetchPlaylist = () => ({ uuid: playlistID, numberOfTracks: 2 });
  context.fetchPlaylistItemsPage = (_id, offset) => {
    offsets.push(offset);
    return { items: items.slice(offset, offset + 2) };
  };
  const playlist = context.getPlaylist(playlistID);
  assert.deepEqual(Array.from(playlist.tracks, track => track.id), ['tidal:1', 'tidal:3']);
  assert.deepEqual(offsets, [0, 2, 3]);
});

test('Tidal stops requesting pages when the host cancels', () => {
  const context = runtime('tidal-web');
  const playlistID = '10000000-0000-0000-0000-000000000001';
  let calls = 0;
  context.fetchPlaylist = () => ({ uuid: playlistID, numberOfTracks: 2000 });
  context.utils.isRequestCancelled = () => calls > 0;
  context.fetchPlaylistItemsPage = () => {
    calls++;
    return { totalNumberOfItems: 2000, items: [{ type: 'track', item: { id: 1 } }] };
  };
  assert.equal(context.getPlaylist(playlistID), null);
  assert.equal(calls, 1);
});

test('Qobuz keeps loading a long playlist when the API serves short pages', () => {
  const context = runtime('qobuz-web');
  const offsets = [];
  context.fetchPlaylistPage = (_id, _limit, offset) => {
    offsets.push(offset);
    return {
      id: 25, name: 'Example playlist',
      tracks: { total: 2000, items: pageOf(offset, 30, 2000, index => ({
        id: index + 1, title: 'Example track', performer: { name: 'Example artist' },
      })) },
    };
  };
  const playlist = context.getPlaylist('25');
  assert.equal(playlist.total_tracks, 2000);
  assert.equal(playlist.tracks.length, 2000);
  assert.equal(playlist.tracks[0].id, 'qobuz:1');
  assert.equal(playlist.tracks[1999].id, 'qobuz:2000');
  assert.deepEqual(offsets, Array.from({ length: 67 }, (_, index) => index * 30));
});

test('Qobuz follows playlist pages without a total until the first empty page', () => {
  const context = runtime('qobuz-web');
  const offsets = [];
  context.fetchPlaylistPage = (_id, _limit, offset) => {
    offsets.push(offset);
    return { id: 25, tracks: { items: pageOf(offset, 2, 3, index => ({ id: index + 1 })) } };
  };
  const playlist = context.getPlaylist('25');
  assert.equal(playlist.total_tracks, 3);
  assert.equal(playlist.tracks.length, 3);
  assert.deepEqual(offsets, [0, 2, 3]);
});

function youtubeRuntime({ total, pageSize, repeat }) {
  const context = runtime('ytmusic-spotiflac');
  const requested = [];
  const itemsAt = offset => pageOf(offset, pageSize, total, index => ({
    id: 'track-' + (repeat && index >= 500 && index < 510 ? index - 500 : index),
  }));
  context.getRandomUserAgent = () => 'Example agent';
  context.fetch = () => ({ ok: true, json: () => ({}) });
  context.parseBrowseResponse = () => ({
    name: 'Example playlist', type: 'playlist', tracks: itemsAt(0), _continuationToken: String(pageSize),
  });
  context.fetchContinuationSync = token => {
    const offset = Number(token);
    requested.push(offset);
    return {
      tracks: itemsAt(offset),
      continuationToken: offset + pageSize < total ? String(offset + pageSize) : '',
    };
  };
  context.parseContinuationResponse = page => page;
  context.parseItemExtended = item => item;
  context.sanitizeTrackBeforeReturn = track => track;
  return { context, requested };
}

test('YouTube Music reads saved playlists past 50 continuation pages, including repeated songs', () => {
  const { context, requested } = youtubeRuntime({ total: 2000, pageSize: 10, repeat: true });
  const playlist = context.getPlaylist('PL-example');
  assert.equal(playlist.total_tracks, 2000);
  assert.equal(playlist.tracks[500].id, playlist.tracks[0].id);
  assert.equal(playlist.tracks[1999].id, 'track-1999');
  assert.deepEqual(requested, Array.from({ length: 199 }, (_, index) => (index + 1) * 10));
});

test('YouTube Music keeps the continuation cap for generated mixes', () => {
  const { context, requested } = youtubeRuntime({ total: 2000, pageSize: 10 });
  const playlist = context.getPlaylist('RDCLAK5uy_example');
  assert.equal(playlist.total_tracks, 510);
  assert.equal(requested.length, 50);
});
