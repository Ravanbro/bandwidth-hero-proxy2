import sharp from 'sharp';

/**
 * Bandwidth Hero Proxy Handler for Vercel Serverless Functions
 * Supports parameters:
 * - url: Image URL to compress (required)
 * - jpeg: 1 or true for JPEG output, 0 for WebP (default: WebP)
 * - bw: 1 or true for grayscale (default: 0)
 * - quality / l: Compression quality (1-100, default: 40)
 * - max_width: Downscale image if width exceeds max_width (optional)
 */
export default async function handler(req, res) {
  // Enable CORS for extension requests
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Extract query parameters
  const { url, jpeg, bw, quality: rawQuality, l, max_width } = req.query;

  // Health check / Service verification endpoint
  if (!url) {
    return res.status(200).send('bandwidth-hero-proxy');
  }

  // Parse processing options
  const isJpeg = jpeg === '1' || jpeg === 'true';
  const isBw = bw === '1' || bw === 'true';
  const parsedQuality = parseInt(rawQuality || l || '40', 10);
  const quality = Math.min(100, Math.max(1, isNaN(parsedQuality) ? 40 : parsedQuality));
  const maxWidth = max_width ? parseInt(max_width, 10) : null;

  try {
    // Forward standard browser headers to bypass origin blocks
    const headersToForward = [
      'user-agent',
      'accept',
      'accept-language',
      'cookie',
      'dnt',
      'referer'
    ];

    const fetchHeaders = {};
    headersToForward.forEach((header) => {
      if (req.headers[header]) {
        fetchHeaders[header] = req.headers[header];
      }
    });

    // Fetch the original image
    const response = await fetch(url, {
      headers: fetchHeaders,
      redirect: 'follow'
    });

    if (!response.ok) {
      return res.status(response.status).send(`Failed to fetch original image: ${response.statusText}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    const inputBuffer = Buffer.from(arrayBuffer);

    // Process image using Sharp
    let transform = sharp(inputBuffer);

    // Resize if max_width is specified
    if (maxWidth && !isNaN(maxWidth) && maxWidth > 0) {
      transform = transform.resize({
        width: maxWidth,
        withoutEnlargement: true
      });
    }

    // Convert to grayscale if requested
    if (isBw) {
      transform = transform.grayscale();
    }

    let outputBuffer;
    let contentType;

    if (isJpeg) {
      outputBuffer = await transform
        .jpeg({ quality, progressive: true })
        .toBuffer();
      contentType = 'image/jpeg';
    } else {
      outputBuffer = await transform
        .webp({ quality })
        .toBuffer();
      contentType = 'image/webp';
    }

    // Calculate bandwidth saving metrics
    const originalSize = inputBuffer.length;
    const compressedSize = outputBuffer.length;
    const bytesSaved = Math.max(0, originalSize - compressedSize);

    // Set output headers
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', compressedSize.toString());
    res.setHeader('x-original-size', originalSize.toString());
    res.setHeader('x-bytes-saved', bytesSaved.toString());
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

    return res.status(200).send(outputBuffer);
  } catch (err) {
    console.error('Error compressing image:', err);
    return res.status(500).send(`Image processing error: ${err.message}`);
  }
}
