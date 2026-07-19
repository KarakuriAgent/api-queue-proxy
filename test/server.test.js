import http from 'node:http';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  RequestQueue,
  buildUpstreamUrl,
  createProxyServer,
  replaceAuthHeaders,
  resolveAuthScheme,
} from '../src/server.js';

const PROXY_API_KEY = 'proxy-test-key';
const UPSTREAM_API_KEY = 'upstream-test-key';

test('buildUpstreamUrl appends incoming paths and preserves queries', () => {
  assert.equal(
    buildUpstreamUrl('http://upstream.example/base/', '/v1/models?limit=2').toString(),
    'http://upstream.example/base/v1/models?limit=2',
  );
});

test('resolveAuthScheme accepts bearer and x-api-key, rejects the rest', () => {
  assert.equal(resolveAuthScheme({ authorization: `Bearer ${PROXY_API_KEY}` }, PROXY_API_KEY), 'bearer');
  assert.equal(resolveAuthScheme({ authorization: `bearer ${PROXY_API_KEY}` }, PROXY_API_KEY), 'bearer');
  assert.equal(resolveAuthScheme({ 'x-api-key': PROXY_API_KEY }, PROXY_API_KEY), 'x-api-key');
  assert.equal(resolveAuthScheme({}, PROXY_API_KEY), undefined);
  assert.equal(resolveAuthScheme({ authorization: 'Bearer wrong' }, PROXY_API_KEY), undefined);
  assert.equal(resolveAuthScheme({ authorization: PROXY_API_KEY }, PROXY_API_KEY), undefined);
  assert.equal(resolveAuthScheme({ 'x-api-key': 'wrong' }, PROXY_API_KEY), undefined);
});

test('replaceAuthHeaders swaps only the key while keeping the client scheme', () => {
  assert.deepEqual(
    replaceAuthHeaders({ authorization: `Bearer ${PROXY_API_KEY}`, accept: 'application/json' }, 'bearer', UPSTREAM_API_KEY),
    { authorization: `Bearer ${UPSTREAM_API_KEY}`, accept: 'application/json' },
  );
  assert.deepEqual(
    replaceAuthHeaders({ 'x-api-key': PROXY_API_KEY, accept: 'application/json' }, 'x-api-key', UPSTREAM_API_KEY),
    { 'x-api-key': UPSTREAM_API_KEY, accept: 'application/json' },
  );
});

test('RequestQueue grants slots in FIFO order', async () => {
  const queue = new RequestQueue(1);
  const order = [];

  const firstRelease = await queue.acquire();
  const second = queue.acquire().then((release) => {
    order.push('second');
    release();
  });
  const third = queue.acquire().then((release) => {
    order.push('third');
    release();
  });

  firstRelease();
  await Promise.all([second, third]);

  assert.deepEqual(order, ['second', 'third']);
});

test('proxy rejects requests without a valid api key before queueing', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('should not be reached');
  });
  const upstreamUrl = await listen(upstream);

  const proxy = createProxyServer({
    upstreamBaseUrl: upstreamUrl,
    proxyApiKey: PROXY_API_KEY,
    upstreamApiKey: UPSTREAM_API_KEY,
    maxConcurrency: 1,
  });
  const proxyUrl = await listen(proxy);

  try {
    const missing = await fetch(`${proxyUrl}/v1/models`);
    assert.equal(missing.status, 401);

    const wrong = await fetch(`${proxyUrl}/v1/models`, {
      headers: { authorization: 'Bearer wrong-key' },
    });
    assert.equal(wrong.status, 401);

    const wrongXApiKey = await fetch(`${proxyUrl}/v1/models`, {
      headers: { 'x-api-key': 'wrong-key' },
    });
    assert.equal(wrongXApiKey.status, 401);

    const body = await missing.json();
    assert.equal(body.error.type, 'authentication_error');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('proxy swaps the api key toward upstream in the same scheme as the client', async () => {
  const seen = [];

  const upstream = http.createServer((req, res) => {
    seen.push({
      authorization: req.headers.authorization,
      xApiKey: req.headers['x-api-key'],
    });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  const upstreamUrl = await listen(upstream);

  const proxy = createProxyServer({
    upstreamBaseUrl: upstreamUrl,
    proxyApiKey: PROXY_API_KEY,
    upstreamApiKey: UPSTREAM_API_KEY,
    maxConcurrency: 1,
  });
  const proxyUrl = await listen(proxy);

  try {
    const bearer = await fetch(`${proxyUrl}/v1/models`, {
      headers: { authorization: `Bearer ${PROXY_API_KEY}` },
    });
    assert.equal(bearer.status, 200);

    const xApiKey = await fetch(`${proxyUrl}/v1/models`, {
      headers: { 'x-api-key': PROXY_API_KEY },
    });
    assert.equal(xApiKey.status, 200);

    assert.deepEqual(seen, [
      { authorization: `Bearer ${UPSTREAM_API_KEY}`, xApiKey: undefined },
      { authorization: undefined, xApiKey: UPSTREAM_API_KEY },
    ]);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('proxy queues every path behind the same max concurrency', async () => {
  let active = 0;
  let maxActive = 0;

  const upstream = http.createServer(async (req, res) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await delay(50);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`${req.method} ${req.url}`);
    active -= 1;
  });
  const upstreamUrl = await listen(upstream);

  const proxy = createProxyServer({
    upstreamBaseUrl: upstreamUrl,
    proxyApiKey: PROXY_API_KEY,
    upstreamApiKey: UPSTREAM_API_KEY,
    maxConcurrency: 2,
  });
  const proxyUrl = await listen(proxy);
  const headers = { authorization: `Bearer ${PROXY_API_KEY}` };

  try {
    const responses = await Promise.all([
      fetch(`${proxyUrl}/api/jobs`, { method: 'POST', body: '{}', headers }),
      fetch(`${proxyUrl}/api/reports`, { method: 'POST', body: '{}', headers }),
      fetch(`${proxyUrl}/api/status`, { headers }),
      fetch(`${proxyUrl}/custom/path?x=1`, { headers }),
    ]);
    const bodies = await Promise.all(responses.map((response) => response.text()));

    assert.equal(maxActive, 2);
    assert.deepEqual(bodies.sort(), [
      'GET /api/status',
      'GET /custom/path?x=1',
      'POST /api/jobs',
      'POST /api/reports',
    ]);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('streaming responses keep their queue slot until the stream ends', async () => {
  const upstream = http.createServer(async (req, res) => {
    if (req.url === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: first\n\n');
      await delay(100);
      res.end('data: second\n\n');
      return;
    }

    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('after-stream');
  });
  const upstreamUrl = await listen(upstream);

  const proxy = createProxyServer({
    upstreamBaseUrl: upstreamUrl,
    proxyApiKey: PROXY_API_KEY,
    upstreamApiKey: UPSTREAM_API_KEY,
    maxConcurrency: 1,
  });
  const proxyUrl = await listen(proxy);
  const headers = { authorization: `Bearer ${PROXY_API_KEY}` };

  try {
    const streamResponse = await fetch(`${proxyUrl}/api/events`, {
      method: 'POST',
      body: '{}',
      headers,
    });
    const reader = streamResponse.body.getReader();
    const firstChunk = await reader.read();

    assert.equal(new TextDecoder().decode(firstChunk.value), 'data: first\n\n');

    let queuedRequestFinished = false;
    const queuedRequest = fetch(`${proxyUrl}/api/status`, { headers })
      .then((response) => response.text())
      .then((body) => {
        queuedRequestFinished = true;
        return body;
      });

    await delay(30);
    assert.equal(queuedRequestFinished, false);

    let streamBody = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      streamBody += new TextDecoder().decode(chunk.value);
    }

    assert.equal(streamBody, 'data: second\n\n');
    assert.equal(await queuedRequest, 'after-stream');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}
