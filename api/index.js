'use strict';

const dns = require('node:dns/promises');
const crypto = require('node:crypto');
const net = require('node:net');
const sharp = require('sharp');

const MAX_INPUT_BYTES = 12 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
const MIN_COMPRESS_BYTES = 2048;
const FETCH_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;
const MAX_WIDTH = 4096;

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
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && b === 18) ||
      (a === 198 && b === 19)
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
      normalized.startsWith('::ffff:169.254.') ||
      normalized.startsWith('::ffff:172.')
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

  parsed.username = '';
  parsed.password = '';

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');

  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local')
  ) {
    return null;
  }

  if (net.isIP(hostname)) {
    return isPrivateIP(hostname) ? null : parsed;
  }

  try {
    const records = await dns.lookup(hostname, {
      all: true,
      verbatim: true,
    });

    if (!records.length || records.some(({ address }) => isPrivateIP(address))) {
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

      const nextUrl = await validatePublicUrl(
        new URL(location, currentUrl).toString()
      );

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
  const contentLength = Number(
    response.headers.get('content-length') || 0
  );

  if (contentLength > maxBytes) {
    throw new Error('Response exceeds max allowed size');
  }

  const reader = response.body?.getReader();

  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer());

    if (buffer.length > maxBytes) {
      throw new Error('Response exceeds max allowed size');
    }

    return buffer;
  }

  const chunks = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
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

function createCacheKey(req) {
  const url = firstParam(req.query.url);
  const useJpeg = parseBool(req.query.jpeg ?? req.query.jpg, false);
  const grayscale = parseBool(
    req.query.bw ?? req.query.grayscale ?? req.query.b,
    true
  );
  const quality = parseIntClamped(
    req.query.quality ?? req.query.l ?? req.query.q,
    40,
    10,
    100
  );
  const maxWidth = req.query.max_width
    ? parseIntClamped(req.query.max_width, 0, 16, MAX_WIDTH)
    : 0;

  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        url,
        useJpeg,
        grayscale,
        quality,
        maxWidth,
      })
    )
    .digest('hex');
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET, HEAD, OPTIONS'
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization'
    );
    return res.status(204).end();
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).send('Method Not Allowed');
  }

  const rawUrl =
    firstParam(req.query.url) || firstParam(req.query.source);

  if (!rawUrl) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res
      .status(200)
      .send(
        'bandwidth-hero-proxy2 is running. Pass ?url=<image_url>.'
      );
  }

  const targetUrl = await validatePublicUrl(rawUrl);

  if (!targetUrl) {
    return res.status(400).send('Invalid or disallowed URL');
  }

  const useJpeg = parseBool(req.query.jpeg ?? req.query.jpg, false);
  const grayscale = parseBool(
    req.query.bw ?? req.query.grayscale ?? req.query.b,
    true
  );
  const quality = parseIntClamped(
    req.query.quality ?? req.query.l ?? req.query.q,
    40,
    10,
    100
  );
  const maxWidth = req.query.max_width
    ? parseIntClamped(req.query.max_width, 0, 16, MAX_WIDTH)
    : 0;

  const cacheKey = createCacheKey(req);
  const hasAuthContext = Boolean(
    req.headers.cookie || req.headers.authorization
  );

  res.setHeader('X-Cache-Key', cacheKey);
  res.setHeader('Vary', 'Accept-Encoding');

  const cacheHeader = hasAuthContext
    ? 'private, no-store'
    : 'public, max-age=86400, s-maxage=31536000, stale-while-revalidate=604800';

  res.setHeader('Access-Control-Allow-Origin', '*');

  try {
    const forwardHeaders = {
      'User-Agent':
        req.headers['user-agent'] || 'Bandwidth-Hero-Proxy',
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    };

    // Do not forward cookies or authorization by default.
    const { response: upstream, finalUrl } =
      await fetchSafeImage(targetUrl, forwardHeaders);

    if (!upstream || !upstream.ok) {
      return res.redirect(302, finalUrl.toString());
    }

    const contentType = (
      upstream.headers.get('content-type') || ''
    ).toLowerCase();

    if (
      !contentType.startsWith('image/') ||
      contentType.includes('svg')
    ) {
      return res.redirect(302, finalUrl.toString());
    }

    if (req.method === 'HEAD') {
      res.setHeader(
        'Content-Length',
        upstream.headers.get('content-length') || '0'
      );
      res.setHeader('Cache-Control', cacheHeader);
      res.setHeader('Content-Type', contentType);
      return res.status(200).end();
    }

    const originBuffer = await readBodyWithLimit(
      upstream,
      MAX_INPUT_BYTES
    );

    if (originBuffer.length < MIN_COMPRESS_BYTES) {
      return sendOriginal(
        res,
        originBuffer,
        contentType,
        cacheHeader
      );
    }

    // Already-efficient formats need no processing unless transformations are requested.
    if (
      (contentType.includes('image/webp') ||
        contentType.includes('image/avif')) &&
      !grayscale &&
      maxWidth === 0
    ) {
      return sendOriginal(
        res,
        originBuffer,
        contentType,
        cacheHeader
      );
    }

    const input = sharp(originBuffer, {
      limitInputPixels: MAX_PIXELS,
      failOn: 'none',
      animated: false,
    });

    const meta = await input.metadata();

    if (
      (meta.pages && meta.pages > 1) ||
      ((meta.width || 0) * (meta.height || 0) > MAX_PIXELS)
    ) {
      return sendOriginal(
        res,
        originBuffer,
        contentType,
        cacheHeader
      );
    }

    let pipeline = input.rotate();

    if (maxWidth > 0) {
      pipeline = pipeline.resize({
        width: maxWidth,
        withoutEnlargement: true,
        fastShrinkOnLoad: true,
      });
    }

    if (grayscale) {
      pipeline = pipeline.grayscale();
    }

    const format = useJpeg ? 'jpeg' : 'webp';

    const { data: compressedBuffer, info } = await pipeline[
      format
    ](
      useJpeg
        ? {
            quality,
            mozjpeg: true,
            chromaSubsampling: '4:2:0',
          }
        : {
            quality,
            effort: 3,
            smartSubsample: true,
          }
    ).toBuffer({ resolveWithObject: true });

    if (compressedBuffer.length >= originBuffer.length) {
      return sendOriginal(
        res,
        originBuffer,
        contentType,
        cacheHeader
      );
    }

    res.setHeader('Content-Type', `image/${info.format}`);
    res.setHeader(
      'Content-Length',
      String(compressedBuffer.length)
    );
    res.setHeader('Cache-Control', cacheHeader);
    res.setHeader(
      'CDN-Cache-Control',
      hasAuthContext
        ? 'private, no-store'
        : 'public, max-age=31536000, s-maxage=31536000'
    );
    res.setHeader(
      'X-Original-Size',
      String(originBuffer.length)
    );
    res.setHeader(
      'X-Bytes-Saved',
      String(originBuffer.length - compressedBuffer.length)
    );

    return res.status(200).send(compressedBuffer);
  } catch (error) {
    if (error.message === 'Blocked redirect to disallowed host') {
      return res
        .status(400)
        .send('Invalid or disallowed redirect target');
    }

    if (
      error.message === 'Response exceeds max allowed size'
    ) {
      return res.status(413).send('Image is too large');
    }

    return res.redirect(302, targetUrl.toString());
  }
};