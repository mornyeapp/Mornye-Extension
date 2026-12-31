const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sources = path.join(__dirname, '../sources');
for (const entry of fs.readdirSync(sources, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const manifest = JSON.parse(fs.readFileSync(path.join(sources, entry.name, 'manifest.json'), 'utf8'));
  if (!manifest.signedSession) continue;
  test(`${manifest.name} verification returns through the host application's callback`, () => {
    assert.equal(manifest.signedSession.callbackUrl, undefined,
      'A fixed callback can open a different app when Mornye and an older host build are both installed');
  });

  test(`${manifest.name} can finish a browser sign-in without starting a search or download`, () => {
    let extension;
    let completions = 0;
    const result = { success: true };
    const file = path.join(sources, entry.name, 'index.js');
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
      log: { info() {}, debug() {}, warn() {}, error() {} },
      registerExtension(value) { extension = value; },
      session: {
        completeGrant() {
          completions++;
          return result;
        },
      },
    }, { filename: file });
    assert.equal(completions, 0);
    assert.equal(extension.completeGrant(), result);
    assert.equal(completions, 1);
  });
}
