import http from 'node:http';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { RequestQueue, buildUpstreamUrl, createProxyServer } from '../src/server.js';

test('buildUpstreamUrl appends incoming paths and preserves queries', () => {
  assert.equal(
    buildUpstreamUrl('http://upstream.example/base/', '/v1/models?limit=2').toString(),
    'http://upstream.example/base/v1/models?limit=2',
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
    maxConcurrency: 2,
  });
  const proxyUrl = await listen(proxy);

  try {
    const responses = await Promise.all([
      fetch(`${proxyUrl}/api/jobs`, { method: 'POST', body: '{}' }),
      fetch(`${proxyUrl}/api/reports`, { method: 'POST', body: '{}' }),
      fetch(`${proxyUrl}/api/status`),
      fetch(`${proxyUrl}/custom/path?x=1`),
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
    maxConcurrency: 1,
  });
  const proxyUrl = await listen(proxy);

  try {
    const streamResponse = await fetch(`${proxyUrl}/api/events`, {
      method: 'POST',
      body: '{}',
    });
    const reader = streamResponse.body.getReader();
    const firstChunk = await reader.read();

    assert.equal(new TextDecoder().decode(firstChunk.value), 'data: first\n\n');

    let queuedRequestFinished = false;
    const queuedRequest = fetch(`${proxyUrl}/api/status`)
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

test('embedding requests go to the embedding upstream and share the same queue', async () => {
  let active = 0;
  let maxActive = 0;

  const makeUpstream = (name) =>
    http.createServer(async (req, res) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await delay(30);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${name} ${req.method} ${req.url}`);
      active -= 1;
    });

  const textUpstream = makeUpstream('text');
  const embeddingUpstream = makeUpstream('embedding');
  const textUrl = await listen(textUpstream);
  const embeddingUrl = await listen(embeddingUpstream);

  const proxy = createProxyServer({
    upstreamBaseUrl: textUrl,
    embeddingUpstreamBaseUrl: embeddingUrl,
    maxConcurrency: 1,
  });
  const proxyUrl = await listen(proxy);

  try {
    const responses = await Promise.all([
      fetch(`${proxyUrl}/v1/chat/completions`, { method: 'POST', body: '{}' }),
      fetch(`${proxyUrl}/v1/embeddings`, { method: 'POST', body: '{}' }),
      fetch(`${proxyUrl}/v1/embeddings?x=1`, { method: 'POST', body: '{}' }),
    ]);
    const bodies = await Promise.all(responses.map((response) => response.text()));

    assert.equal(maxActive, 1);
    assert.deepEqual(bodies.sort(), [
      'embedding POST /v1/embeddings',
      'embedding POST /v1/embeddings?x=1',
      'text POST /v1/chat/completions',
    ]);
  } finally {
    await close(proxy);
    await close(textUpstream);
    await close(embeddingUpstream);
  }
});

test('embedding requests use the regular upstream when no embedding upstream is set', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`${req.method} ${req.url}`);
  });
  const upstreamUrl = await listen(upstream);

  const proxy = createProxyServer({
    upstreamBaseUrl: upstreamUrl,
    maxConcurrency: 1,
  });
  const proxyUrl = await listen(proxy);

  try {
    const response = await fetch(`${proxyUrl}/v1/embeddings`, { method: 'POST', body: '{}' });

    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'POST /v1/embeddings');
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
