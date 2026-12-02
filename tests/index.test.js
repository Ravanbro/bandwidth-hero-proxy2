'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const handler = require('../api/index');

function createMockRes() {
  const headers = {};
  return {
    statusCode: 200,
    body: null,
    redirectUrl: null,
    headers,
    setHeader(key, value) {
      headers[key.toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
    redirect(code, url) {
      this.statusCode = code;
      this.redirectUrl = url;
      return this;
    },
    end() {
      return this;
    },
  };
}

test('returns 200 health message when url is missing', async () => {
  const req = { method: 'GET', query: {}, headers: {} };
  const res = createMockRes();
  await handler(req, res);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /running/);
});

test('blocks private and non-http URLs', async () => {
  for (const url of [
    'http://127.0.0.1/secret.png',
    'http://169.254.169.254/latest/meta-data/',
    'file:///etc/passwd',
  ]) {
    const req = { method: 'GET', query: { url }, headers: {} };
    const res = createMockRes();
    await handler(req, res);
    assert.equal(res.statusCode, 400);
  }
});

test('rejects non-GET/HEAD methods', async () => {
  const req = { method: 'POST', query: {}, headers: {} };
  const res = createMockRes();
  await handler(req, res);
  assert.equal(res.statusCode, 405);
});
