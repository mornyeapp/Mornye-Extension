const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dir = path.join(__dirname, '../sources/apple-music');
const script = fs.readFileSync(path.join(dir, 'index.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const job = 'fixture_job_1234567';
const media = 'https://media.zarz.moe/m/' + 'f'.repeat(48) + '?token=fixture';
const ok = value => ({ statusCode: 200, body: JSON.stringify(value) });

function fixture(reply) {
  const calls = [];
  const files = [];
  const store = new Map();
  const waits = [];
  let extension;
  vm.runInNewContext(script, {
    log: { info() {}, warn() {}, debug() {}, error() {} },
    registerExtension(value) { extension = value; },
    storage: { get: key => store.get(key), set: (key, value) => store.set(key, value) },
    utils: {
      sha256: () => 'a'.repeat(64),
      sleep(ms) { waits.push(ms); return true; }
    },
    file: { download(url, output) { files.push(url); return { success: true, path: output }; } },
    session: {
      signedFetch(method, url, body, headers) {
        calls.push(url);
        if (url === manifest.signedSession.endpoints.tickets) {
          assert.equal(method, 'POST');
          assert.equal(body.provider, 'app');
          assert.equal(body.capability, 'download_ticket');
          return ok({ ticket_id: 'local-reference' });
        }
        if (url === '/dl/app/download') {
          assert.equal(headers['X-Zarz-Ticket'], 'local-reference');
        } else {
          assert.equal(method, 'GET');
          assert.equal(url, '/dl/app/status/' + job);
          assert.equal(headers['X-Zarz-Ticket'], undefined);
        }
        return reply(url, body);
      }
    }
  });
  return {
    calls, files, waits,
    run(quality) {
      return extension.download('123', quality, 'track.m4a', null, {
        preparedContext: { track: { name: 'Example', url: 'https://music.apple.com/us/song/123' } }
      });
    }
  };
}

test('Apple Music uses a single host ticket for direct lossless and for each lossy job', () => {
  assert.equal(manifest.signedSession.sharedDeviceVerification, true);
  for (const [quality, codec] of [['ALAC_LOSSLESS', 'alac'], ['AAC_256', 'aac'],
    ['DOLBY_ATMOS', 'atmos'], ['DOLBY_DIGITAL', 'ac3']]) {
    const app = fixture((url, body) => {
      if (url === '/dl/app/download') {
        assert.equal(body.codec, codec);
        return codec === 'alac'
          ? ok({ codec, requested_codec: codec, delivery: 'direct_stream', download_url: media })
          : ok({ job_id: job });
      }
      return ok({ status: 'completed', codec, download_url: media });
    });
    assert.equal(app.run(quality).success, true);
    const expected = ['/tickets', '/dl/app/download'];
    if (codec !== 'alac') expected.push('/dl/app/status/' + job);
    assert.deepEqual(app.calls, expected);
    assert.deepEqual(app.files, [media]);
  }
});

test('only an explicit supporter requirement selects AAC instead of lossless', () => {
  const app = fixture((url, body) => {
    if (url !== '/dl/app/download') return ok({ status: 'completed', codec: 'aac', download_url: media });
    return body.codec === 'alac'
      ? { statusCode: 403, code: 'SUPPORTER_REQUIRED' }
      : ok({ job_id: job });
  });
  assert.equal(app.run('ALAC_LOSSLESS').audio_codec, 'aac');
  assert.equal(app.files.length, 1);
  for (const [response, type] of [
    [{ statusCode: 429, code: 'V2_BUSY', retryAfterSeconds: 12 }, 'server_busy'],
    [{ statusCode: 429, code: 'QUOTA_EXCEEDED' }, 'rate_limited'],
    [{ needsVerification: true }, 'verification_required'],
    [{ statusCode: 403, code: 'FORBIDDEN' }, 'runtime_error']
  ]) {
    const blocked = fixture(() => response);
    const result = blocked.run('ALAC_LOSSLESS');
    assert.equal(result.error_type, type);
    assert.equal(result.retry_after_seconds, response.retryAfterSeconds || 0);
    assert.deepEqual(blocked.calls, ['/tickets', '/dl/app/download']);
    assert.equal(blocked.files.length, 0);
  }
});

test('a failed poll retains the job and respects the gateway retry decision', () => {
  for (const failure of [
    { statusCode: 503, retryable: true, retryMode: 'none' },
    { statusCode: 503, retryable: true, retryMode: 'same_operation', retryHandled: true },
    { statusCode: 503, retryable: true, retryMode: 'same_operation', retryAfterSeconds: 60 },
    { statusCode: 429, body: JSON.stringify({ code: 'V2_BUSY', retry_after: 4 }) },
    { error: 'Connection reset' }
  ]) {
    let count = 0;
    const app = fixture(url => {
      if (url === '/dl/app/download') return ok({ job_id: job });
      if (++count === 1) return failure;
      return ok({ status: 'completed', codec: 'aac', download_url: media });
    });
    assert.equal(app.run('AAC_256').success, false);
    assert.equal(app.waits.length, 0);
    assert.equal(app.run('AAC_256').success, true);
    assert.equal(app.calls.filter(url => url === '/tickets').length, 1);
    assert.equal(app.files.length, 1);
  }
});

test('status polling retries at most twice for the same job and respects the wait', () => {
  const app = fixture(url => url === '/dl/app/download'
    ? ok({ job_id: job })
    : { statusCode: 503, retryable: true, retryMode: 'same_operation', retryAfterSeconds: 3 });
  const result = app.run('AAC_256');
  assert.equal(result.success, false);
  assert.equal(result.retry_after_seconds, 3);
  assert.equal(app.waits.reduce((a, b) => a + b, 0), 6000);
  assert.equal(app.calls.filter(url => url === '/tickets').length, 1);
  assert.equal(app.calls.filter(url => url === '/dl/app/status/' + job).length, 3);
  assert.deepEqual(app.files, []);
});
