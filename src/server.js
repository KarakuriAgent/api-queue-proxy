import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

export class RequestQueue {
  constructor(maxConcurrency) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new Error('maxConcurrency must be a positive integer');
    }

    this.maxConcurrency = maxConcurrency;
    this.active = 0;
    this.pending = [];
  }

  acquire(signal) {
    if (signal?.aborted) {
      return Promise.reject(new Error('request aborted'));
    }

    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return Promise.resolve(this.#makeRelease());
    }

    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, onAbort: undefined };

      entry.onAbort = () => {
        const index = this.pending.indexOf(entry);
        if (index !== -1) {
          this.pending.splice(index, 1);
        }
        reject(new Error('request aborted'));
      };

      signal?.addEventListener('abort', entry.onAbort, { once: true });
      this.pending.push(entry);
    });
  }

  #makeRelease() {
    let released = false;

    return () => {
      if (released) {
        return;
      }

      released = true;
      this.active -= 1;
      this.#drain();
    };
  }

  #drain() {
    while (this.active < this.maxConcurrency && this.pending.length > 0) {
      const entry = this.pending.shift();

      if (entry.signal?.aborted) {
        entry.reject(new Error('request aborted'));
        continue;
      }

      entry.signal?.removeEventListener('abort', entry.onAbort);
      this.active += 1;
      entry.resolve(this.#makeRelease());
      return;
    }
  }
}

export function buildUpstreamUrl(upstreamBaseUrl, incomingUrl = '/') {
  const base = new URL(upstreamBaseUrl);
  const incoming = new URL(incomingUrl, 'http://api-queue-proxy.local');
  const basePath = base.pathname === '/' ? '' : base.pathname.replace(/\/+$/, '');
  const incomingPath = incoming.pathname.startsWith('/')
    ? incoming.pathname
    : `/${incoming.pathname}`;

  base.pathname = `${basePath}${incomingPath}`;
  base.search = incoming.search;
  base.hash = '';

  return base;
}

export function createProxyServer(options = {}) {
  const upstreamBaseUrl = options.upstreamBaseUrl ?? readRequiredEnv('UPSTREAM_BASE_URL');
  const proxyApiKey = options.proxyApiKey ?? readRequiredEnv('PROXY_API_KEY');
  const upstreamApiKey = options.upstreamApiKey ?? readRequiredEnv('UPSTREAM_API_KEY');
  const maxConcurrency = options.maxConcurrency ?? readPositiveIntegerEnv('MAX_CONCURRENCY', 1);
  const queue = options.queue ?? new RequestQueue(maxConcurrency);

  return http.createServer((req, res) => {
    void handleRequest(req, res, { queue, upstreamBaseUrl, proxyApiKey, upstreamApiKey });
  });
}

export function resolveAuthScheme(headers, proxyApiKey) {
  const authorization = headers.authorization;

  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());

    if (match && match[1] === proxyApiKey) {
      return 'bearer';
    }
  }

  if (headers['x-api-key'] === proxyApiKey) {
    return 'x-api-key';
  }

  return undefined;
}

async function handleRequest(req, res, { queue, upstreamBaseUrl, proxyApiKey, upstreamApiKey }) {
  const authScheme = resolveAuthScheme(req.headers, proxyApiKey);

  if (!authScheme) {
    res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: 'invalid api key', type: 'authentication_error' } }));
    return;
  }

  const abortController = new AbortController();

  req.on('aborted', () => abortController.abort());
  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  let release;

  try {
    release = await queue.acquire(abortController.signal);
  } catch {
    if (!res.destroyed && !res.writableEnded) {
      res.destroy();
    }
    return;
  }

  try {
    await proxyRequest(req, res, { upstreamBaseUrl, upstreamApiKey, authScheme }, abortController.signal);
  } finally {
    release();
  }
}

function proxyRequest(req, res, { upstreamBaseUrl, upstreamApiKey, authScheme }, signal) {
  return new Promise((resolve) => {
    const upstreamUrl = buildUpstreamUrl(upstreamBaseUrl, req.url);
    const transport = upstreamUrl.protocol === 'https:' ? https : http;
    const headers = replaceAuthHeaders(filterHeaders(req.headers), authScheme, upstreamApiKey);
    let settled = false;

    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    const upstreamReq = transport.request(
      upstreamUrl,
      {
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(
          upstreamRes.statusCode ?? 502,
          upstreamRes.statusMessage,
          filterHeaders(upstreamRes.headers),
        );

        pipeline(upstreamRes, res)
          .catch((error) => {
            if (!res.destroyed) {
              res.destroy(error);
            }
          })
          .finally(finish);
      },
    );

    const abortUpstream = () => upstreamReq.destroy(new Error('client aborted'));

    signal.addEventListener('abort', abortUpstream, { once: true });
    upstreamReq.on('close', () => signal.removeEventListener('abort', abortUpstream));

    upstreamReq.on('error', (error) => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`Bad Gateway: ${error.message}`);
      } else if (!res.destroyed) {
        res.destroy(error);
      }

      finish();
    });

    if (hasRequestBody(req.method)) {
      pipeline(req, upstreamReq).catch((error) => {
        upstreamReq.destroy(error);
      });
    } else {
      upstreamReq.end();
    }
  });
}

export function replaceAuthHeaders(headers, authScheme, upstreamApiKey) {
  const replaced = { ...headers };

  delete replaced.authorization;
  delete replaced['x-api-key'];

  if (authScheme === 'x-api-key') {
    replaced['x-api-key'] = upstreamApiKey;
  } else {
    replaced.authorization = `Bearer ${upstreamApiKey}`;
  }

  return replaced;
}

function hasRequestBody(method = 'GET') {
  return !['GET', 'HEAD'].includes(method.toUpperCase());
}

function filterHeaders(headers) {
  const filtered = {};

  for (const [name, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase()) && value !== undefined) {
      filtered[name] = value;
    }
  }

  return filtered;
}

function readRequiredEnv(name) {
  const value = process.env[name];

  if (!value) {
    throw new Error(`${name} is required`);
  }

  return value;
}

function readPositiveIntegerEnv(name, fallback) {
  const rawValue = process.env[name];

  if (!rawValue) {
    return fallback;
  }

  const value = Number.parseInt(rawValue, 10);

  if (!Number.isInteger(value) || value < 1 || String(value) !== rawValue) {
    throw new Error(`${name} must be a positive integer`);
  }

  return value;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = readPositiveIntegerEnv('PORT', 3000);
  const host = process.env.HOST ?? '0.0.0.0';
  const server = createProxyServer();

  server.listen(port, host, () => {
    console.log(
      `api-queue-proxy listening on http://${host}:${port} with MAX_CONCURRENCY=${
        process.env.MAX_CONCURRENCY ?? '1'
      }`,
    );
  });
}
