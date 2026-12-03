const {test} = require('node:test');
const assert = require('node:assert/strict');
const {mask} = require('./smoke.cjs');

test('startup output shown on failure never carries a runtime value', () => {
  const values = {ADMIN_PASSWORD: 'p'.repeat(48), SESSION_SECRET: 'abcdef0123456789'.repeat(4), TOKENS_JSON: '{}',
    DEVICEYARD_CUSTOMER_ID: 'smoke-customer'};
  const out = mask(`login ${values.ADMIN_PASSWORD} secret=${values.SESSION_SECRET} for smoke-customer {} ok`, values);
  assert.equal(out, 'login [masked] secret=[masked] for [masked] {} ok');
});

test('values from earlier env files are masked too', () => {
  assert.equal(mask('old secret-one new secret-two', ['secret-one', 'secret-two']), 'old [masked] new [masked]');
});

test('long hex runs are masked even when they are not a known value', () => {
  assert.equal(mask('key 0123456789abcdef0123456789abcdef done', {}), 'key [masked] done');
  assert.equal(mask('port 8080 pid 1234', {}), 'port 8080 pid 1234');
});
