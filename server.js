#!/usr/bin/env node
// GeoSim static server: serves the simulator UI from ./public and three.js from node_modules.
//   HOST (default 0.0.0.0) and PORT (default 8642) can be overridden by environment variables.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const THREE_DIR = path.join(ROOT, 'node_modules', 'three');
const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number.parseInt(process.env.PORT ?? '', 10) || 8642;
const QUIET = process.env.QUIET === '1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.bin': 'application/octet-stream',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.map', '.txt', '.md', '.svg', '.bin']);

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);
const compressedCache = new Map(); // key: file|mtime|encoding -> Buffer

/** Resolve a URL path inside root, or return null if it would escape root. */
function resolveInside(root, urlPath) {
  if (urlPath.includes('\0')) return null;
  const normalized = path.posix.normalize('/' + urlPath);
  const full = path.resolve(root, '.' + normalized);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

function mapRequestPath(pathname) {
  if (pathname.startsWith('/vendor/three/')) {
    const rest = pathname.slice('/vendor/three/'.length);
    if (!rest.startsWith('build/') && !rest.startsWith('examples/jsm/')) return null;
    return resolveInside(THREE_DIR, rest);
  }
  if (pathname === '/') return path.join(PUBLIC_DIR, 'index.html');
  return resolveInside(PUBLIC_DIR, pathname);
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function pickEncoding(acceptEncoding = '') {
  const ae = String(acceptEncoding);
  if (/\bbr\b/.test(ae)) return 'br';
  if (/\bgzip\b/.test(ae)) return 'gzip';
  return null;
}

async function serveFile(req, res, file) {
  let stat;
  try {
    stat = await fsp.stat(file);
    if (stat.isDirectory()) {
      file = path.join(file, 'index.html');
      stat = await fsp.stat(file);
    }
  } catch {
    return send(res, 404, 'Not found');
  }
  if (!stat.isFile()) return send(res, 404, 'Not found');

  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': type,
    'Cache-Control': 'no-cache',
    ETag: etag,
    'Last-Modified': stat.mtime.toUTCString(),
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Accept-Encoding',
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }

  const encoding = COMPRESSIBLE.has(ext) && stat.size > 1024 ? pickEncoding(req.headers['accept-encoding']) : null;
  if (encoding) {
    const key = `${file}|${stat.mtimeMs}|${encoding}`;
    let body = compressedCache.get(key);
    if (!body) {
      const raw = await fsp.readFile(file);
      body = encoding === 'br'
        ? await brotli(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
        : await gzip(raw, { level: 6 });
      for (const k of compressedCache.keys()) if (k.startsWith(`${file}|`)) compressedCache.delete(k);
      compressedCache.set(key, body);
    }
    res.writeHead(200, { ...headers, 'Content-Encoding': encoding, 'Content-Length': body.length });
    return res.end(req.method === 'HEAD' ? undefined : body);
  }

  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

const startedAt = Date.now();

const server = http.createServer(async (req, res) => {
  const t0 = performance.now();
  res.on('finish', () => {
    if (!QUIET && (res.statusCode >= 400 || req.url === '/')) {
      console.log(`${new Date().toISOString()} ${req.method} ${req.url} ${res.statusCode} ${(performance.now() - t0).toFixed(1)}ms`);
    }
  });
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
    }
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      return send(res, 400, 'Bad request');
    }
    if (pathname === '/api/health') {
      return send(res, 200, JSON.stringify({ ok: true, uptimeSec: Math.round((Date.now() - startedAt) / 1000) }), {
        'Content-Type': 'application/json; charset=utf-8',
      });
    }
    const file = mapRequestPath(pathname);
    if (!file) return send(res, 404, 'Not found');
    await serveFile(req, res, file);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, 500, 'Internal server error');
    else res.destroy();
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use on ${HOST}. Stop the other process or set PORT=<port>.`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`GeoSim server listening on http://${HOST}:${PORT}`);
  console.log(`  local:   http://localhost:${PORT}/`);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  network: http://${a.address}:${PORT}/`);
    }
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
