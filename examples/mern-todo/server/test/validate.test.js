const test = require('node:test');
const assert = require('node:assert');
const { cleanTitle } = require('../lib/validate');

test('cleanTitle trims', () => assert.strictEqual(cleanTitle('  buy milk '), 'buy milk'));
test('cleanTitle rejects empty and non-strings', () => {
  assert.strictEqual(cleanTitle('   '), null);
  assert.strictEqual(cleanTitle(42), null);
});
test('cleanTitle rejects titles over 200 chars', () => assert.strictEqual(cleanTitle('x'.repeat(201)), null));
