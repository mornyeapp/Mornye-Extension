const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const id = '6hkEJYGZrE5jpSEGAUK7Jy';
const page = 'https://open.spotify.com/show/' + id;
const source = fs.readFileSync(path.join(__dirname, '../sources/spotify-web/index.js'), 'utf8');
const rss = 'https://publisher.example/feed.xml';
const identity = { '@type': 'PodcastSeries', name: 'Example show', author: { name: 'Host ' }, inLanguage: 'es-MX' };
const entry = { collectionName: 'EXAMPLE SHOW', artistName: 'Host', feedUrl: rss };

function runtime({ show = identity, lookup = () => [entry] } = {}) {
  let extension;
  const context = vm.createContext({
    registerExtension(value) { extension = value; },
    log: { info() {}, error() {} },
    http: {
      request: () => ({ url: page }),
      get(url) {
        if (url === page) {
          return { statusCode: 200, body: '<script type="application/ld+json">' + JSON.stringify(show) + '</script>' };
        }
        const parsed = new URL(url);
        assert.equal(parsed.origin, 'https://itunes.apple.com');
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

test('an episode, a malformed ID and a different host are not imported as shows', () => {
  const extension = runtime();
  for (const link of [page.replace('/show/', '/episode/'), page + '/more',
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
