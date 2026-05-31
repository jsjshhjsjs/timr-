const http = require('http');
const https = require('https');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;

// Baidu OCR credentials (AI Cloud console)
const BAIDU_OCR_API_KEY = process.env.BAIDU_OCR_API_KEY || 'BeTQNThlYxA1RWfo4XepUwL9';
const BAIDU_OCR_SECRET_KEY = process.env.BAIDU_OCR_SECRET_KEY || 'FunBNufg5GdyarS7fvI3AzEpLX63jZua';

// Baidu Translate credentials (api.fanyi.baidu.com, separate platform)
const BAIDU_TRANSLATE_APP_ID = process.env.BAIDU_TRANSLATE_APP_ID || '20260527002620738';
const BAIDU_TRANSLATE_SECRET = process.env.BAIDU_TRANSLATE_SECRET || 'daefggB97o2_DWyg4dOJ';

// Cached Baidu access token (valid 30 days)
let baiduToken = null;
let baiduTokenExpiry = 0;

// ── helpers ──────────────────────────────────────────────────

function getBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function json(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(obj));
}

function httpsJSON(urlOrOpts, body) {
  return new Promise((resolve, reject) => {
    const isURL = typeof urlOrOpts === 'string';
    const url = isURL ? new URL(urlOrOpts) : null;
    const opts = isURL ? {
      hostname: url.hostname,
      path: url.pathname + url.search,
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
    } : urlOrOpts;

    const r = https.request(opts, res => {
      let d = '';
      res.on('data', c => { d += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(d)); }
        catch (e) { reject(e); }
      });
    });
    r.on('error', reject);
    if (body) r.write(typeof body === 'string' ? body : JSON.stringify(body));
    r.end();
  });
}

function httpsForm(urlStr, params) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const formBody = Object.entries(params)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');

    const opts = {
      hostname: url.hostname,
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(formBody),
      },
    };

    const r = https.request(opts, res => {
      let d = '';
      res.on('data', c => { d += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(d)); }
        catch (e) { reject(e); }
      });
    });
    r.on('error', reject);
    r.write(formBody);
    r.end();
  });
}

// ── Baidu OCR (OAuth2) ────────────────────────────────────

async function getBaiduAccessToken() {
  if (baiduToken && Date.now() < baiduTokenExpiry) return baiduToken;

  const resp = await httpsJSON(
    `https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials&client_id=${BAIDU_OCR_API_KEY}&client_secret=${BAIDU_OCR_SECRET_KEY}`
  );

  if (resp.error) throw new Error(`Baidu auth: ${resp.error_description || resp.error}`);

  baiduToken = resp.access_token;
  baiduTokenExpiry = Date.now() + (resp.expires_in - 3600) * 1000; // refresh 1h early
  return baiduToken;
}

// Merge consecutive OCR lines that belong to the same sentence.
// If a line doesn't end with sentence-ending punctuation, it continues on the next line.
function mergeLines(rawLines) {
  if (rawLines.length <= 1) return rawLines;

  const merged = [];
  let group = null;

  for (const line of rawLines) {
    if (!group) {
      group = { ...line, words: [...line.words] };
    } else if (/[.!?]$/.test(group.text.trim())) {
      // Previous group ended with sentence punctuation — push and start new
      merged.push(group);
      group = { ...line, words: [...line.words] };
    } else {
      // Continuation — merge into current group
      group.text += ' ' + line.text;
      const gR = group.bbox.x + group.bbox.width;
      const gB = group.bbox.y + group.bbox.height;
      const lR = line.bbox.x + line.bbox.width;
      const lB = line.bbox.y + line.bbox.height;
      group.bbox.x = Math.min(group.bbox.x, line.bbox.x);
      group.bbox.y = Math.min(group.bbox.y, line.bbox.y);
      group.bbox.width = Math.max(gR, lR) - group.bbox.x;
      group.bbox.height = Math.max(gB, lB) - group.bbox.y;
      group.words = group.words.concat(line.words);
    }
  }
  if (group) merged.push(group);
  return merged;
}

async function recognizeText(imageBase64) {
  const token = await getBaiduAccessToken();
  const resp = await httpsForm(
    `https://aip.baidubce.com/rest/2.0/ocr/v1/general?access_token=${token}`,
    { image: imageBase64, vertexes_location: 'true', recognize_granularity: 'big' }
  );

  if (resp.error_code) throw new Error(resp.error_msg || `Baidu OCR error ${resp.error_code}`);

  const rawLines = [];
  if (resp.words_result) {
    for (const item of resp.words_result) {
      const verts = item.vertexes_location || [];
      const bbox = verts.length === 4
        ? { x: verts[0].x, y: verts[0].y, width: verts[1].x - verts[0].x, height: verts[2].y - verts[1].y }
        : { x: 0, y: 0, width: 0, height: 0 };

      // Normalize: ensure space after/before punctuation
      const text = item.words.replace(/([.!?])([A-Za-z])/g, '$1 $2');
      const words = estimateWordPositions(text, bbox);
      rawLines.push({ text, confidence: 0, bbox, words });
    }
  }
  // Filter Chinese-only lines before merging (they don't need translation)
  const engLines = rawLines.filter(l => /[a-zA-Z]/.test(l.text));
  return mergeLines(engLines);
}

function estimateWordPositions(lineText, lineBbox) {
  const tokens = lineText.split(/\s+/).filter(t => t.length > 0);
  const totalChars = tokens.reduce((s, t) => s + t.length, 0);
  if (totalChars === 0 || tokens.length === 0) return [];

  let cx = lineBbox.x;
  const charW = lineBbox.width / totalChars;

  return tokens.map(token => {
    const w = token.length * charW;
    const bbox = {
      x: Math.round(cx),
      y: lineBbox.y,
      width: Math.round(w),
      height: lineBbox.height,
    };
    cx += w;
    return { text: token, confidence: 0, bbox, translation: '', phonetic: '', example: '', exampleTranslation: '' };
  });
}

// ── Baidu Translation ─────────────────────────────────────

// ── Rate-limited translation queue (Baidu free tier: 1 QPS) ──

let _translateQueue = Promise.resolve();

function translateText(text, source = 'en', target = 'zh') {
  const task = _translateQueue.then(() => _translateOne(text, source, target));
  _translateQueue = task.catch(() => {});
  return task;
}

// Batch-translate multiple texts in one API call
function translateBatch(texts, source = 'en', target = 'zh') {
  if (!texts.length) return Promise.resolve([]);
  const task = _translateQueue.then(() => _translateBatch(texts, source, target));
  _translateQueue = task.catch(() => {});
  return task;
}

async function _translateOne(text, source, target) {
  await new Promise(r => setTimeout(r, 100));

  const salt = String(Math.floor(Math.random() * 100000));
  const sign = crypto.createHash('md5')
    .update(BAIDU_TRANSLATE_APP_ID + text + salt + BAIDU_TRANSLATE_SECRET)
    .digest('hex');

  const resp = await httpsJSON(
    `https://fanyi-api.baidu.com/api/trans/vip/translate?q=${encodeURIComponent(text)}&from=${source}&to=${target}&appid=${BAIDU_TRANSLATE_APP_ID}&salt=${salt}&sign=${sign}`
  );

  if (resp.error_code) {
    console.error(`[translate] "${text.substring(0,30)}" → ERROR ${resp.error_code}: ${resp.error_msg}`);
    throw new Error(resp.error_msg || `Baidu translate error ${resp.error_code}`);
  }

  const dst = (resp.trans_result && resp.trans_result[0] && resp.trans_result[0].dst) || '';
  if (!dst) console.warn(`[translate] "${text.substring(0,30)}" → empty result`);
  return dst;
}

async function _translateBatch(texts, source, target) {
  await new Promise(r => setTimeout(r, 100));

  const joined = texts.join('\n');
  const salt = String(Math.floor(Math.random() * 100000));
  const sign = crypto.createHash('md5')
    .update(BAIDU_TRANSLATE_APP_ID + joined + salt + BAIDU_TRANSLATE_SECRET)
    .digest('hex');

  const resp = await httpsJSON(
    `https://fanyi-api.baidu.com/api/trans/vip/translate?q=${encodeURIComponent(joined)}&from=${source}&to=${target}&appid=${BAIDU_TRANSLATE_APP_ID}&salt=${salt}&sign=${sign}`
  );

  if (resp.error_code) {
    console.error(`[translate batch] ${texts.length} texts → ERROR ${resp.error_code}: ${resp.error_msg}`);
    throw new Error(resp.error_msg || `Baidu translate error ${resp.error_code}`);
  }

  const results = (resp.trans_result || []).map(r => r.dst || '');
  // Pad with empty strings if response is short
  while (results.length < texts.length) results.push('');
  return results;
}

// ── Word dictionary (free API) ──────────────────────────────

function lookupWord(word) {
  return new Promise(resolve => {
    const clean = word.replace(/[^a-zA-Z]/g, '').toLowerCase();
    const empty = { translation: '', phonetic: '', example: '', exampleTranslation: '' };
    if (!clean || clean.length < 2) return resolve(empty);

    const r = https.get(
      `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(clean)}`,
      { headers: { 'User-Agent': 'TIMR-Translate/1.0' }, timeout: 1500 },
      res => {
        let d = '';
        res.on('data', c => { d += c; });
        res.on('end', () => {
          try {
            const result = JSON.parse(d);
            if (!Array.isArray(result) || !result.length) return resolve(empty);
            const entry = result[0];
            const phon = entry.phonetics?.find(p => p.text)?.text || entry.phonetic || '';
            const def = entry.meanings?.[0]?.definitions?.[0];
            resolve({
              translation: def?.definition || '',
              phonetic: phon,
              example: def?.example || '',
              exampleTranslation: '',
            });
          } catch { resolve(empty); }
        });
      }
    );
    r.on('error', () => resolve(empty));
    r.on('timeout', () => { r.destroy(); resolve(empty); });
  });
}

// ── Main route ───────────────────────────────────────────────

async function handleTranslate(req, res) {
  try {
    const body = await getBody(req);
    const image = body.image || '';
    if (!image) return json(res, 400, { error: 'Missing image field' });

    const b64 = image.replace(/^data:image\/\w+;base64,/, '');

    // 1. Baidu OCR
    const lines = await recognizeText(b64);

    // 2. Translate lines + words (batched per line for QPS efficiency)
    await Promise.all(lines.map(async line => {
      const hasEng = /[a-zA-Z]/.test(line.text);
      if (hasEng) {
        try { line.translation = await translateText(line.text); }
        catch (e) {
          console.error(`[line] "${line.text.substring(0,40)}" translation failed:`, e.message);
          line.translation = '';
        }
      } else {
        line.translation = '';
      }

      if (line.words.length > 0) {
        // Phase 1: Batch-translate all words in this line (one API call)
        const engWords = line.words.filter(w => /[a-zA-Z]/.test(w.text));
        if (engWords.length > 0) {
          try {
            const translations = await translateBatch(engWords.map(w => w.text));
            engWords.forEach((w, i) => { w.translation = translations[i] || ''; });
          } catch (e) {
            console.error(`[words batch] line translation failed:`, e.message);
            engWords.forEach(w => { w.translation = ''; });
          }
        }

        // Phase 2: Dictionary lookups in parallel (fast-fail, blocked in China)
        await Promise.all(line.words.map(async w => {
          if (/[a-zA-Z]/.test(w.text)) {
            try {
              const dict = await lookupWord(w.text);
              w.phonetic = dict.phonetic;
              w.example = dict.example;
              if (dict.example) {
                try { w.exampleTranslation = await translateText(dict.example); }
                catch { w.exampleTranslation = ''; }
              }
            } catch { /* keep defaults */ }
          }
        }));
      }
    }));

    json(res, 200, { lines });
  } catch (e) {
    console.error('Translate error:', e.message);
    json(res, 500, { error: e.message });
  }
}

// ── Server ────────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  if (req.method === 'GET' && req.url === '/api/health') {
    return json(res, 200, { ok: true, time: Date.now() });
  }

  if (req.method === 'POST' && req.url === '/api/translate') {
    return handleTranslate(req, res);
  }

  json(res, 404, { error: 'Not found' });
});

server.listen(PORT, () => {
  console.log(`TIMR Translate API running on port ${PORT}`);
});
