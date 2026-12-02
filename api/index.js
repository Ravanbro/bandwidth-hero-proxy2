'use strict';

const dns = require('node:dns/promises');
const net = require('node:net');
const sharp = require('sharp');

const MAX_BYTES = 15 * 1024 * 1024;
const MIN_COMPRESS_BYTES = 2048;
const FETCH_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;

function firstParam(value) {
  return Array.isArray(value) ? value[0] : value;
}

function parseBool(value, defaultValue = false) {
  const v = firstParam(value);
  if (v === undefined) return defaultValue;
  return v === '1' || v === 'true';
}

function parseIntClamped(value, fallback, min, max) {
  const num = Number.parseInt(firstParam(value), 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(num, min), max);
}

function isPrivateIP(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase();
    return (
      normalized === '::1' ||
      normalized === '::' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe80:') ||
      normalized.startsWith('::ffff:127.') ||
      normalized.startsWith('::ffff:10.') ||
      normalized.startsWith('::ffff:192.168.') ||
      normalized.startsWith('::ffff:169.254.')
    );
  }
  return true;
}

async function validatePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.local')) {
    return null;
  }

  if (net.isIP(hostname)) {
    return isPrivateIP(hostname) ? null : parsed;
  }

  try {
    const records = await dns.lookup(hostname, { all: true });
    if (!records.length || records.some((r) => isPrivateIP(r.address))) {
      return null;
    }
  } catch {
    return null;
  }

  return parsed;
}

async function fetchSafeImage(initialUrl, headers) {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(currentUrl.toString(), {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location || hop === MAX_REDIRECTS) {
        return { response: null, finalUrl: currentUrl };
      }
      const nextUrl = await validatePublicUrl(new URL(location, currentUrl).toString());
      if (!nextUrl) {
        throw new Error('Blocked redirect to disallowed host');
      }
      currentUrl = nextUrl;
      continue;
    }

    return { response, finalUrl: currentUrl };
  }

  return { response: null, finalUrl: currentUrl };
}

async function readBodyWithLimit(response, maxBytes) {
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > maxBytes) {
    throw new Error('Response exceeds max allowed size');
  }

  const reader = response.body?.getReader();
  if (!reader) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('Response exceeds max allowed size');
    return buf;
  }

  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await [invalid URL]();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error('Response exceeds max allowed size');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

function sendOriginal(res, buffer, contentType, cacheHeader) {
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', String(buffer.length));
  res.setHeader('Cache-Control', cacheHeader);
  res.setHeader('X-Original-Size', String(buffer.length));
  res.setHeader('X-Bytes-Saved', '0');
  return res.status(200).send(buffer);
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).send('Method Not Allowed');
  }

  const rawUrl = firstParam(req.query.url) || firstParam([invalid URL]_url);
  if (!rawUrl) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.status(200).send('bandwidth-hero-proxy2 is running. Pass ?url=<image_url>.');
  }

  const targetUrl = await validatePublicUrl(rawUrl);
  if (!targetUrl) {
    return res.status(400).send('Invalid or disallowed URL');
  }

  const useJpeg = parseBool(req.query.jpeg ?? req.query.jpg, false);
  const grayscale = parseBool(
    [invalid URL] ?? req.query.grayscale ?? [invalid URL]_grayscale,
    true
  );
  const quality = parseIntClamped(
    req.query.quality ?? req.query.l ?? [invalid URL]_quality,
    40,
    10,
    100
  );
  const maxWidth = req.query.max_width
    ? parseIntClamped(req.query.max_width, 0, 16, 8192)
    : 0;

  const forwardHeaders = {
    'User-Agent': req.headers['user-agent'] || 'Bandwidth-Hero-Proxy',
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
  };
  const hasAuthContext = Boolean(req.headers.cookie || req.headers.authorization);
  if (req.headers.cookie) forwardHeaders.Cookie = req.headers.cookie;
  if (req.headers.referer) forwardHeaders.Referer = req.headers.referer;

  const cacheHeader = hasAuthContext
    ? 'private, no-store'
    : 'public, max-age=31536000, immutable';

  try {
    const { response: upstream, finalUrl } = await fetchSafeImage(targetUrl, forwardHeaders);
    if (!upstream || !upstream.ok) {
      return res.redirect(302, finalUrl.toString());
    }

    const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
    if (!contentType.startsWith('image/') || contentType.includes('svg')) {
      return res.redirect(302, [invalid URL]String());
    }

    const originBuffer = await readBodyWithLimit(upstream, MAX_BYTES);
    if (originBuffer.length < MIN_COMPRESS_BYTES) {
      return sendOriginal(res, originBuffer, contentType, cacheHeader);
    }

    const input = sharp(originBuffer, {
      limitInputPixels: 268402689,
      failOn: 'none',
    });

    const meta = await input.metadata();
    if (meta.pages && meta.pages > 1) {
      return sendOriginal(res, originBuffer, contentType, cacheHeader);
    }

    let pipeline = input.rotate();
    if (maxWidth > 0) {
      pipeline = pipeline.resize({ width: maxWidth, withoutEnlargement: true });
    }
    if (grayscale) {
      pipeline = pipeline.grayscale();
    }

    const format = useJpeg ? 'jpeg' : 'webp';
    const { [invalid URL] compressedBuffer, info } = await pipeline
      [format](useJpeg ? { quality, mozjpeg: true } : { quality, effort: 4 })
      .toBuffer({ resolveWithObject: true });

    if (compressedBuffer.length >= originBuffer.length) {
      return sendOriginal(res, originBuffer, contentType, cacheHeader);
    }

    res.setHeader('Content-Type', `image/${info.format}`);
    res.setHeader('Content-Length', String(compressedBuffer.length));
    res.setHeader('Cache-Control', cacheHeader);
    res.setHeader('X-Original-Size', String(originBuffer.length));
    res.setHeader('X-Bytes-Saved', String(originBuffer.length - compressedBuffer.length));
    return res.status(200).send(compressedBuffer);
  } catch (err) {
    if (err.message === 'Blocked redirect to disallowed host') {
      return res.status(400).send('Invalid or disallowed redirect target');
    }
    return res.redirect(302, targetUrl.toString());
  }
};
