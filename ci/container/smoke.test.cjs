const {test} = require('node:test');
const assert = require('node:assert/strict');
const {mask, agentNetwork, dashboardUrl} = require('./smoke.cjs');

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

test('inside a container the smoke joins the first agent network that has an address', () => {
  const inspect = JSON.stringify({a_unaddressed: {IPAddress: ''}, compose_default: {IPAddress: '172.18.0.2'}, other: {IPAddress: '10.0.0.2'}});
  assert.equal(agentNetwork(inspect), 'compose_default');
});

test('without a usable agent network the published loopback port is kept', () => {
  assert.equal(agentNetwork('{}'), null);
  assert.equal(agentNetwork(JSON.stringify({host: {IPAddress: ''}})), null);
  assert.equal(agentNetwork(JSON.stringify({none: {IPAddress: ''}})), null);
  assert.equal(agentNetwork(JSON.stringify({bridge: {IPAddress: ''}})), null);
});

test('the dashboard is reached on the shared network, or else on the published loopback port', () => {
  assert.equal(dashboardUrl({network: 'compose_default', networks: {compose_default: {IPAddress: '172.18.0.5'}}}),
    'http://172.18.0.5:8080');
  assert.throws(() => dashboardUrl({network: 'compose_default', networks: {}}), /no address/);
  assert.equal(dashboardUrl({ports: {'8080/tcp': [{HostIp: '127.0.0.1', HostPort: '49153'}]}}), 'http://127.0.0.1:49153');
});
