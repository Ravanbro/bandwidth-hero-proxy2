const sharp = require('sharp');
const axios = require('axios');

module.exports = async (req, res) => {
  // CORS setup
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Extract query params (supports both standard and extension parameters)
  const url = req.query.url || req.query.bw_url;
  const quality = parseInt(req.query.quality || req.query.bw_quality || '40', 10);
  const isGrayscale = (req.query.grayscale || req.query.bw_grayscale) === '1' || (req.query.grayscale || req.query.bw_grayscale) === 'true';
  const forceJpg = (req.query.jpg || req.query.jpeg) === '1' || (req.query.jpg || req.query.jpeg) === 'true';

  // Return diagnostic web dashboard if accessed without parameters
  if (!url) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Bandwidth Hero Proxy — Vercel Instance</title>
        <script src="https://cdn.tailwindcss.com"></script>
      </head>
      <body class="bg-slate-900 text-slate-100 min-h-screen flex items-center justify-center p-4">
        <div class="max-w-xl w-full bg-slate-800 rounded-2xl border border-slate-700 shadow-2xl p-6 sm:p-8 space-y-6">
          <div class="flex items-center space-x-3">
            <div class="p-3 bg-emerald-500/10 text-emerald-400 rounded-xl">
              <svg class="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/>
              </svg>
            </div>
            <div>
              <h1 class="text-xl font-bold text-white">Bandwidth Hero Proxy</h1>
              <p class="text-xs text-emerald-400 font-semibold flex items-center gap-1.5">
                <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
                Active on Vercel Serverless
              </p>
            </div>
          </div>

          <p class="text-slate-300 text-sm leading-relaxed">
            Your data compression service is running successfully! Copy the endpoint below and paste it into your <strong>Bandwidth Hero Browser Extension</strong> settings.
          </p>

          <div class="space-y-2">
            <label class="text-xs font-semibold uppercase tracking-wider text-slate-400">Data Compression Service URL</label>
            <div class="flex items-center gap-2 bg-slate-950 p-3 rounded-xl border border-slate-800">
              <code id="endpoint" class="text-xs sm:text-sm font-mono text-emerald-300 truncate flex-1">https://${req.headers.host || 'your-app.vercel.app'}</code>
              <button onclick="navigator.clipboard.writeText(document.getElementById('endpoint').innerText); alert('URL copied to clipboard!')" class="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs font-medium text-white rounded-lg transition-colors border border-slate-700">
                Copy
              </button>
            </div>
          </div>

          <div class="p-4 bg-slate-900/60 rounded-xl border border-slate-800 text-xs space-y-2">
            <h3 class="font-semibold text-slate-200">Extension Setup:</h3>
            <ol class="list-decimal list-inside space-y-1 text-slate-400">
              <li>Open Bandwidth Hero Extension in Chrome / Firefox</li>
              <li>Go to <strong>Settings</strong> &rarr; <strong>Data Compression Service</strong></li>
              <li>Paste the URL above into the service address field</li>
              <li>Save and test browsing!</li>
            </ol>
          </div>
        </div>
      </body>
      </html>
    `);
  }

  try {
    // Forward headers to mimic standard browser requests
    const headers = {
      'user-agent': req.headers['user-agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      'accept': req.headers['accept'] || 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      'accept-language': req.headers['accept-language'] || 'en-US,en;q=0.9',
      'dnt': '1'
    };

    if (req.headers['cookie']) headers['cookie'] = req.headers['cookie'];
    if (req.headers['referer']) headers['referer'] = req.headers['referer'];

    // Download original image
    const response = await axios.get(url, {
      responseType: 'arraybuffer',
      headers,
      timeout: 8000,
      maxRedirects: 5,
      validateStatus: (status) => status >= 200 && status < 300
    });

    const originBuffer = Buffer.from(response.data);
    const originSize = originBuffer.length;

    // Process image with Sharp
    let transform = sharp(originBuffer);

    if (isGrayscale) {
      transform = transform.grayscale();
    }

    let compressedBuffer;
    let contentType;

    const clampQuality = Math.min(Math.max(quality, 10), 100);

    if (forceJpg) {
      compressedBuffer = await transform
        .jpeg({ quality: clampQuality, progressive: true, force: true })
        .toBuffer();
      contentType = 'image/jpeg';
    } else {
      compressedBuffer = await transform
        .webp({ quality: clampQuality, effort: 4, force: true })
        .toBuffer();
      contentType = 'image/webp';
    }

    const compressedSize = compressedBuffer.length;

    // If compression didn't shrink size, serve original buffer
    const finalBuffer = (compressedSize < originSize) ? compressedBuffer : originBuffer;
    const finalType = (compressedSize < originSize) ? contentType : (response.headers['content-type'] || 'image/jpeg');

    res.setHeader('Content-Type', finalType);
    res.setHeader('Content-Length', finalBuffer.length);
    res.setHeader('X-Original-Size', originSize);
    res.setHeader('X-Compressed-Size', finalBuffer.length);
    res.setHeader('X-Bytes-Saved', Math.max(0, originSize - finalBuffer.length));
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

    return res.status(200).send(finalBuffer);

  } catch (error) {
    // If fetching or processing fails, redirect directly to origin image
    return res.redirect(302, url);
  }
};
