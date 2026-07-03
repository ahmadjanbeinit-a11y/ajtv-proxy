const express = require('express');
const http    = require('http');
const https   = require('https');
const { URL } = require('url');

const app  = express();
const PORT = process.env.PORT || 3000;

// ─── CORS — allow any browser origin ─────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ─── Health check (keeps Render free tier awake if you ping it) ──────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', server: 'AJTV Proxy', time: new Date().toISOString() });
});

// ─── Rewrite all segment/sub-playlist URLs in an m3u8 to go through this proxy ─
function rewriteM3U8(body, targetUrl, req) {
  const baseDir   = targetUrl.substring(0, targetUrl.lastIndexOf('/') + 1);
  const scheme    = req.headers['x-forwarded-proto'] || 'https';
  const host      = req.get('host');
  const proxyBase = `${scheme}://${host}/proxy?url=`;

  return body.split('\n').map(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;

    let absolute;
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      absolute = trimmed;
    } else if (trimmed.startsWith('//')) {
      absolute = 'http:' + trimmed;
    } else if (trimmed.startsWith('/')) {
      const base = new URL(targetUrl);
      absolute = `${base.protocol}//${base.host}${trimmed}`;
    } else {
      absolute = baseDir + trimmed;
    }
    return proxyBase + encodeURIComponent(absolute);
  }).join('\n');
}

// ─── Main proxy endpoint  GET /proxy?url=<encoded_url> ────────────────────────
app.get('/proxy', (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl) return res.status(400).json({ error: 'Missing ?url= parameter' });

  // Validate URL
  let parsed;
  try { parsed = new URL(targetUrl); }
  catch (e) { return res.status(400).json({ error: 'Invalid URL: ' + targetUrl }); }

  // Only allow http / https
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return res.status(400).json({ error: 'Only http/https URLs are supported' });
  }

  const transport = parsed.protocol === 'https:' ? https : http;

  const options = {
    hostname: parsed.hostname,
    port:     parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path:     parsed.pathname + parsed.search,
    method:   'GET',
    headers: {
      'User-Agent':      'Mozilla/5.0 (compatible; AJTVProxy/1.0)',
      'Accept':          '*/*',
      'Accept-Encoding': 'identity',   // no gzip — we need raw bytes for video
      'Connection':      'keep-alive',
    },
    timeout: 20000,
    // Allow self-signed certificates on stream servers
    rejectUnauthorized: false,
  };

  const proxyReq = transport.request(options, (upstream) => {
    const contentType = upstream.headers['content-type'] || '';

    // Detect m3u8 playlist either by Content-Type or URL extension
    const isPlaylistByHeader =
      contentType.toLowerCase().includes('mpegurl') ||
      contentType.toLowerCase().includes('x-mpegurl');
    const isPlaylistByUrl =
      targetUrl.includes('.m3u8') ||
      targetUrl.includes('/m3u');

    if (!isPlaylistByHeader && !isPlaylistByUrl) {
      // Unknown type — buffer first 16 bytes to sniff for #EXTM3U signature
      const chunks = [];
      let sniffed = false;
      let isPlaylist = false;

      upstream.on('data', chunk => {
        if (!sniffed) {
          chunks.push(chunk);
          const sniffBuf = Buffer.concat(chunks);
          if (sniffBuf.length >= 7) {
            sniffed = true;
            isPlaylist = sniffBuf.slice(0, 7).toString('utf8').startsWith('#EXTM3U');
            if (!isPlaylist) {
              // Not a playlist — stream what we buffered + rest directly
              if (upstream.headers['content-length']) {
                res.setHeader('Content-Length', upstream.headers['content-length']);
              }
              res.status(upstream.statusCode || 200);
              chunks.forEach(c => res.write(c));
              chunks.length = 0;
              upstream.pipe(res);
            }
          }
        } else if (!isPlaylist) {
          res.write(chunk);
        } else {
          chunks.push(chunk);
        }
      });

      upstream.on('end', () => {
        if (!isPlaylist) { if (!sniffed) res.end(); return; }
        // It IS a playlist — rewrite URLs now
        const body = Buffer.concat(chunks).toString('utf8');
        const rewritten = rewriteM3U8(body, targetUrl, req);
        res.removeHeader('Content-Length');
        res.status(upstream.statusCode || 200);
        res.end(rewritten);
      });
      return;
    }

    const isPlaylist = isPlaylistByHeader || isPlaylistByUrl;

    // Copy useful upstream headers
    const forwardHeaders = [
      'content-type', 'cache-control', 'expires',
      'last-modified', 'etag',
    ];
    forwardHeaders.forEach(h => {
      if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
    });
    res.setHeader('Access-Control-Allow-Origin', '*');

    // Non-playlist: stream bytes straight through (TS segments, MP4, etc.)
    if (!isPlaylist) {
      if (upstream.headers['content-length']) {
        res.setHeader('Content-Length', upstream.headers['content-length']);
      }
      res.status(upstream.statusCode || 200);
      upstream.pipe(res);
      return;
    }

    // ── Playlist: buffer → rewrite → send ────────────────────────────────────
    res.status(upstream.statusCode || 200);
    let body = '';
    upstream.setEncoding('utf8');
    upstream.on('data', chunk => body += chunk);
    upstream.on('end', () => {
      res.removeHeader('Content-Length');
      res.end(rewriteM3U8(body, targetUrl, req));
    });
  });

  proxyReq.on('timeout', () => {
    proxyReq.destroy();
    if (!res.headersSent) res.status(504).json({ error: 'Upstream timed out' });
  });

  proxyReq.on('error', err => {
    console.error('[proxy error]', err.message, '→', targetUrl);
    if (!res.headersSent) res.status(502).json({ error: 'Upstream error: ' + err.message });
  });

  proxyReq.end();
});

// ─── 404 for anything else ────────────────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.listen(PORT, () => console.log(`✅  AJTV Proxy listening on port ${PORT}`));
