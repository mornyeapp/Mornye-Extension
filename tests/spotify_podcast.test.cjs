const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const id = '6hkEJYGZrE5jpSEGAUK7Jy';
const page = 'https://open.spotify.com/show/' + id;
const episodeId = '1234567890abcdefghijkl';
const episodePage = 'https://open.spotify.com/episode/' + episodeId;
const item = { '@type': 'PodcastEpisode', url: episodePage, name: 'A conversation', datePublished: '2026-12-16' };
const source = fs.readFileSync(path.join(__dirname, '../sources/spotify-web/index.js'), 'utf8');
const rss = 'https://publisher.example/feed.xml';
const identity = { '@type': 'PodcastSeries', name: 'Example show', author: { name: 'Host ' }, inLanguage: 'es-MX' };
const entry = { collectionName: 'EXAMPLE SHOW', artistName: 'Host', feedUrl: rss };

function runtime({ show = identity, lookup = () => [entry], episode = item,
  links = '<a href="/show/' + id + '">Show</a>', short = page, episodes = () => [] } = {}) {
  let extension;
  const context = vm.createContext({
    registerExtension(value) { extension = value; },
    log: { info() {}, error() {} },
    http: {
      request: () => ({ url: short }),
      get(url) {
        if (url === episodePage) {
          return { statusCode: 200, body: '<script type="application/ld+json">' + JSON.stringify(episode) + '</script>' + links };
        }
        if (url === page) {
          return { statusCode: 200, body: '<script type="application/ld+json">' + JSON.stringify(show) + '</script>' };
        }
        const parsed = new URL(url);
        assert.equal(parsed.origin, 'https://itunes.apple.com');
        if (parsed.pathname === '/lookup') {
          assert.equal(parsed.searchParams.get('country'), 'mx');
          assert.equal(parsed.searchParams.get('entity'), 'podcastEpisode');
          assert.equal(parsed.searchParams.get('limit'), '2');
          return { statusCode: 200, body: JSON.stringify({ results: episodes(Number(parsed.searchParams.get('id'))) }) };
        }
        assert.equal(parsed.searchParams.get('term'), 'Example show');
        return { statusCode: 200, body: JSON.stringify({ results: lookup(parsed.searchParams.get('country')) }) };
      },
    },
  });
  vm.runInContext(source, context);
  return extension;
}

test('show links, including localized, embed, URI and short links, open the same podcast', () => {
  const extension = runtime();
  for (const link of [page, page + '?si=shared', 'spotify:show:' + id,
    'https://open.spotify.com/intl-es/embed/show/' + id, 'https://open.spotify.com/s/short']) {
    const result = extension.handleUrl(link);
    assert.equal(result.type, 'podcast');
    assert.equal(result.id, rss);
  }
});

test('episode links retain the precise title, date and listening page alongside the feed', () => {
  const extension = runtime({ short: episodePage });
  for (const link of [episodePage, episodePage + '?si=shared', 'spotify:episode:' + episodeId,
    'https://open.spotify.com/intl-es/embed/episode/' + episodeId, 'https://open.spotify.com/s/short']) {
    const result = extension.handleUrl(link);
    assert.equal(result.type, 'podcast_episode');
    assert.equal(result.id, rss);
    assert.equal(result.name, item.name);
    assert.equal(result.episode_date, item.datePublished);
    assert.equal(result.episode_url, episodePage);
  }
});

test('structured parent or repeated show anchors can identify an episode', () => {
  const episode = { '@graph': [identity, { ...item, partOfSeries: { '@id': page } }] };
  assert.equal(runtime({ episode, links: '' }).handleUrl(episodePage).id, rss);
  const links = '<a href="' + page + '"></a><a href="/intl-es/show/' + id + '?si=1"></a>';
  assert.equal(runtime({ links }).handleUrl(episodePage).id, rss);
});

test('a missing or ambiguous parent, different episode or absent feed keeps the original episode page', () => {
  for (const options of [{ links: '' }, { lookup: () => [] },
    { episode: { ...item, url: episodePage.replace(episodeId, id) } },
    { links: '<a href="/show/' + id + '"></a><a href="/show/' + episodeId + '"></a>' }]) {
    const result = runtime(options).handleUrl(episodePage);
    assert.equal(result.type, 'podcast_website');
    assert.equal(result.id, episodePage);
    assert.equal(result.name, item.name);
  }
});

test('malformed IDs and different hosts are not imported as shows or episodes', () => {
  const extension = runtime();
  for (const link of [episodePage + '/more', 'spotify:episode:bad', episodePage + '1', page + '/more',
    'spotify:show:bad', page.replace('open.spotify.com', 'example.com')]) {
    assert.equal(extension.handleUrl(link).success, false);
  }
});

test('a feed advertised by the publisher skips the directory', () => {
  const extension = runtime({ show: { ...identity, webFeed: { url: rss } }, lookup: () => assert.fail() });
  assert.equal(extension.handleUrl(page).id, rss);
});

test('falls back to the US directory when the regional store lacks this publisher', () => {
  const stores = [];
  const extension = runtime({ lookup(country) {
    stores.push(country);
    return country === 'us' ? [entry] : [{ ...entry, artistName: 'Someone else' }];
  } });
  assert.equal(extension.handleUrl(page).id, rss);
  assert.deepEqual(stores, ['mx', 'us']);
});

test('no matching feed and ambiguous matches both preserve the listening page', () => {
  for (const rows of [[], [{ ...entry, artistName: 'Other' }], [entry, { ...entry, feedUrl: rss + '/2' }]]) {
    const result = runtime({ lookup: () => rows }).handleUrl(page);
    assert.equal(result.type, 'podcast_website');
    assert.equal(result.id, page);
    assert.equal(result.name, identity.name);
  }
});

test('a directory outage is retryable', () => {
  const extension = runtime({ lookup() { throw new Error('offline'); } });
  assert.throws(() => extension.handleUrl(page), /offline/);
});

test('only verified duplicates with identical recent audio can select the sole HTTPS feed', () => {
  const lookup = () => [
    { ...entry, collectionId: 1, feedUrl: 'http://archive.example/feed' },
    { ...entry, collectionId: 2 },
    { ...entry, collectionId: 3, feedUrl: 'http://legacy.example/feed' },
  ];
  const episodes = collectionId => [1, 2].map(n => ({
    collectionId, kind: 'podcast-episode', episodeContentType: 'audio',
    episodeGuid: 'guid-' + n, episodeUrl: 'https://cdn.example/' + n + '.mp3',
  }));
  assert.equal(runtime({ lookup, episodes }).handleUrl(page).id, rss);
  for (const change of [{ episodeGuid: 'other' }, { episodeUrl: 'https://cdn.example/other.mp3' },
    { episodeContentType: 'video' }]) {
    const extension = runtime({ lookup, episodes(id) {
      const rows = episodes(id);
      if (id === 3) Object.assign(rows[1], change);
      return rows;
    } });
    assert.equal(extension.handleUrl(page).type, 'podcast_website');
  }
  assert.equal(runtime({ lookup }).handleUrl(page).type, 'podcast_website');
});
