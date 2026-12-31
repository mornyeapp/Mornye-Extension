const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const artwork = {
  dictionary: { url: 'https://example.test/art/{w}x{h}{c}.{f}' },
  cropStyle: 'sr',
};
function item(kind, id, extra = {}) {
  return {
    title: 'Example music', artwork,
    contentDescriptor: {
      kind, identifiers: { storeAdamID: id },
      url: `https://music.apple.com/us/album/example/123?i=${id}`,
    },
    ...extra,
  };
}
function page(sections) {
  return `<script type="application/json" id="serialized-server-data">${JSON.stringify({
    data: [{ data: { sections } }],
  })}</script>`;
}
function runtime(body) {
  const calls = [];
  let registered;
  const context = vm.createContext({
    registerExtension(value) { registered = value; },
    log: { info() {}, debug() {}, warn() {} },
    storage: { get() {}, set() {} },
    utils: { randomUserAgent() { return 'test'; } },
    http: { get(url) { calls.push(url); return { statusCode: 200, body }; } },
  });
  vm.runInContext(fs.readFileSync(
    path.join(__dirname, '../sources/apple-music/index.js'), 'utf8'
  ), context);
  return { context, calls, registered };
}

test('public New feed keeps hero first and maps supported music without extra requests', () => {
  const body = page([
    { id: 'hero', itemKind: 'flowcaseLockup', items: [item('playlist', 'pl.example', {
      heading: 'UPDATED PLAYLIST', subtitle: 'Curator', description: 'Editorial description',
      coverArtwork: { dictionary: { url: 'https://example.test/cover/{w}x{h}{c}.{f}' } },
    })] },
    { id: 'songs', header: { item: { titleLink: { title: 'New songs' } } }, items: [
      item('song', '456', { artistName: 'Artist' }), item('song', '456'),
      item('station', 'radio'), item('music-video', 'video'), null,
    ] },
    { id: 'albums', items: [item('album', '123', {
      title: undefined, titleLinks: [{ title: 'Album title' }],
      subtitleLinks: [{ title: 'Artist one' }, { title: 'Artist two' }],
    })] },
  ]);
  const { registered, calls } = runtime(body);
  const result = registered.getHomeFeed();
  assert.equal(result.success, true);
  assert.equal(result.sections.length, 3);
  assert.equal(result.sections[0].layout, 'featured');
  const hero = result.sections[0].items[0];
  assert.equal(hero.id, 'pl.example');
  assert.equal(hero.cover_url, 'https://example.test/cover/600x600sr.jpg');
  assert.equal(hero.featured_cover_url, 'https://example.test/art/960x640sr.jpg');
  assert.equal(hero.heading, 'UPDATED PLAYLIST');
  assert.equal(result.sections[1].items.length, 1);
  assert.equal(result.sections[1].items[0].type, 'track');
  assert.equal(result.sections[1].items[0].album_id, '123');
  assert.equal(result.sections[2].items[0].name, 'Album title');
  assert.equal(result.sections[2].items[0].artists, 'Artist one, Artist two');
  registered.getHomeFeed();
  assert.deepEqual(calls, ['https://music.apple.com/us/new']);
});

test('storefront changes fetch an independent feed without authentication', () => {
  const { registered, calls } = runtime(page([{ items: [item('album', '123')] }]));
  registered.initialize({ storefront: 'jp' });
  assert.equal(registered.getHomeFeed().success, true);
  registered.initialize({ storefront: 'gb' });
  registered.getHomeFeed();
  assert.deepEqual(calls, ['https://music.apple.com/jp/new', 'https://music.apple.com/gb/new']);
});

test('explicit flags reach songs, albums and matching heroes without treating unknown as clean', () => {
  const { registered } = runtime(page([
    { itemKind: 'flowcaseLockup', items: [item('album', '123'), item('playlist', 'pl.unknown')] },
    { items: [
      item('album', '123', { showExplicitBadge: true }),
      item('song', 'explicit', { showExplicitBadge: true }),
      item('song', 'clean', { showExplicitBadge: false }),
    ] },
  ]));
  const sections = registered.getHomeFeed().sections;
  assert.equal(sections[0].items[0].explicit, true);
  assert.equal(sections[0].items[1].explicit, null);
  assert.equal(sections[1].items[1].explicit, true);
  assert.equal(sections[1].items[2].explicit, false);
});

const colored = (bgColor) => ({ dictionary: { url: 'https://example.test/{w}x{h}{c}.{f}', bgColor } });
const roomHeader = (id, kind = 'RoomPageIntent') => ({ item: { titleLink: {
  title: 'Example shelf', segue: { destination: { intent: { id, $kind: kind } } },
} } });

test('sections carry artwork colours, song rows and the id of their full list', () => {
  const { registered } = runtime(page([
    { itemKind: 'flowcaseLockup', items: [item('album', '1', {
      artwork: colored('AABBCC'), coverArtwork: colored('010203'),
    })] },
    { itemKind: 'trackLockup', header: roomHeader('42'), items: [
      item('song', '2', { artwork: colored('0a0b0c') }), item('song', '3', { artwork: colored('none') }),
    ] },
    { itemKind: 'squareLockup', header: roomHeader('../new'), items: [item('album', '4')] },
    { itemKind: 'squareLockup', header: roomHeader('43', 'OtherIntent'), items: [item('album', '5')] },
  ]));
  const [hero, songs, malformed, other] = registered.getHomeFeed().sections;
  assert.equal(hero.items[0].color, '#aabbcc');
  assert.equal(songs.layout, 'quick-picks');
  assert.equal(songs.more, 'room:42');
  assert.ok(!('ranked' in songs));
  assert.equal(songs.items[0].color, '#0a0b0c');
  assert.ok(!('color' in songs.items[1]));
  assert.equal(malformed.layout, 'shelf');
  assert.ok(!('more' in malformed) && !('more' in other));
});

test('a room page returns up to 100 entries and is cached per storefront', () => {
  const body = page([{ itemKind: 'trackLockup', items: Array.from({ length: 120 }, (_, n) => item('song', String(n + 1))) }])
    .replace('{"sections"', '{"header":{"title":"All songs"},"sections"');
  const { registered, calls } = runtime(body);
  const result = registered.getHomeFeed({ section: 'room:42' });
  assert.equal(result.success, true);
  assert.equal(result.sections[0].title, 'All songs');
  assert.equal(result.sections[0].layout, 'quick-picks');
  assert.equal(result.sections[0].items.length, 100);
  assert.ok(!('more' in result.sections[0]));
  registered.getHomeFeed({ section: 'room:42' });
  registered.getHomeFeed();
  registered.initialize({ storefront: 'jp' });
  registered.getHomeFeed({ section: 'room:42' });
  assert.deepEqual(calls, ['https://music.apple.com/us/room/42', 'https://music.apple.com/us/new',
    'https://music.apple.com/jp/room/42']);
});

test('unknown section ids fail without a request', () => {
  const { registered, calls } = runtime(page([{ items: [item('album', '1')] }]));
  for (const section of ['', '42', 'room:', 'room:42/../new', 'room:abc', 'https://example.test/room/42']) {
    const result = registered.getHomeFeed({ section });
    assert.equal(result.success, false, section);
    assert.equal(result.sections.length, 0);
  }
  assert.equal(calls.length, 0);
});

for (const body of ['<html>Unavailable</html>', page([]),
  '<script id="serialized-server-data">invalid</script>']) {
  test(`invalid feed returns a recoverable error: ${body.slice(0, 30)}`, () => {
    const { registered, calls } = runtime(body);
    assert.equal(registered.getHomeFeed().success, false);
    assert.equal(registered.getHomeFeed().success, false);
    assert.equal(calls.length, 2, 'errors must not poison the cache');
  });
}
