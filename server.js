// server.js
import express from "express";
import axios from "axios";
import path from "path";
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SOURCE_URL = process.env.SOURCE_URL || "";
const CORS_PROXY = process.env.CORS_PROXY || "";

// ─── AUTO-INIT CONFIG (DEFAULT MATI) ───
// Semua harus di-set di .env untuk mengaktifkan
const AUTO_INIT_ENABLED = (process.env.AUTO_INIT_ENABLED || "false") === "true";
const INIT_DELAY_MS = parseInt(process.env.INIT_DELAY_MS || "0");
const MAX_INIT_RETRIES = parseInt(process.env.MAX_INIT_RETRIES || "0");

// Database 2 kategori: success, failed
let urlDatabase = {
  all: [],
  success: new Set(),
  failed: new Set(),
  pending: new Set()
};

let successDetails = new Map();
let failedDetails = new Map();
let domainResponseDetails = new Map();

let processingHistory = [];
const MAX_HISTORY = 1000;

let stats = {
  totalProcessed: 0,
  success: 0,
  failed: 0,
  directSuccess: 0,
  proxySuccess: 0,
  afterInitSuccess: 0,
  initAttempts: 0,
  initSuccess: 0,
  uniqueUrls: 0,
  startTime: new Date(),
  lastProcessed: null,
  successRate: 0
};

// ────────────── PARSER ──────────────
function parseList(txt) {
  return (txt || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

function extractDomain(url) {
  try {
    const urlObj = new URL(url);
    return urlObj.protocol + '//' + urlObj.hostname;
  } catch { return null; }
}

function isJson(body) {
  if (!body || typeof body !== 'string') return false;
  let clean = body.trim();
  if (clean.charCodeAt(0) === 0xFEFF) clean = clean.slice(1);
  try { JSON.parse(clean); return true; } catch { return false; }
}

function isCaptcha(body) {
  if (!body || typeof body !== 'string') return false;
  const t = body.toLowerCase();
  return t.includes("captcha") && 
    (t.includes("please") || t.includes("verify") || t.includes("human") || t.includes("robot"));
}

// ────────────── KLASIFIKASI ──────────────
function classifyResponse(body) {
  if (!body || typeof body !== 'string') return 'failed';
  
  let data;
  try {
    let clean = body.trim();
    if (clean.charCodeAt(0) === 0xFEFF) clean = clean.slice(1);
    data = JSON.parse(clean);
  } catch { return 'failed'; }
  
  if (!data || typeof data !== 'object') return 'failed';
  if (!data.results || typeof data.results !== 'object') return 'failed';
  
  const items = Object.values(data.results);
  if (items.length === 0) return 'failed';
  
  const allFalse = items.every(item => 
    item && typeof item === 'object' && item.ok === false
  );
  if (allFalse) return 'init';
  
  const anyTrue = items.some(item => 
    item && typeof item === 'object' && item.ok === true
  );
  if (anyTrue) return 'success';
  
  return 'failed';
}

function getResultsStats(body) {
  try {
    let clean = body.trim();
    if (clean.charCodeAt(0) === 0xFEFF) clean = clean.slice(1);
    const data = JSON.parse(clean);
    if (!data.results || typeof data.results !== 'object') return null;
    
    const items = Object.values(data.results);
    const okCount = items.filter(i => i?.ok === true).length;
    const failCount = items.filter(i => i?.ok === false).length;
    const errors = [];
    items.forEach(i => {
      if (i?.error && !errors.includes(i.error)) errors.push(i.error);
    });
    
    return {
      total: items.length,
      okCount,
      failCount,
      partial: failCount > 0 && okCount > 0,
      errors
    };
  } catch { return null; }
}

function buildInitUrl(verifyUrl) {
  try {
    const u = new URL(verifyUrl);
    u.searchParams.set("action", "init");
    return u.toString();
  } catch { return null; }
}

function isInitSuccess(body) {
  if (!body || typeof body !== 'string') return false;
  try {
    let clean = body.trim();
    if (clean.charCodeAt(0) === 0xFEFF) clean = clean.slice(1);
    const data = JSON.parse(clean);
    if (!data || typeof data !== 'object') return false;
    if (data.ok === true) return true;
    if (data.ok === undefined && !data.error) return true;
    return false;
  } catch { return false; }
}

const fetchText = async (url) => {
  try {
    const resp = await axios.get(url, {
      headers: { 
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
        "Cache-Control": "no-cache"
      },
      timeout: 30000,
      validateStatus: () => true,
      responseType: "text",
    });

    let responseText = typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data);
    responseText = responseText.trim();
    if (responseText.charCodeAt(0) === 0xFEFF) responseText = responseText.slice(1);

    return { ok: resp.status === 200, status: resp.status, text: responseText };
  } catch (e) {
    return { ok: false, error: e.message };
  }
};

const buildProxyUrl = (u) => {
  const baseUrl = CORS_PROXY.endsWith('/') ? CORS_PROXY.slice(0, -1) : CORS_PROXY;
  return `${baseUrl}/${u}`;
};

// ────────────── AUTO-INIT FUNCTION ──────────────
async function tryAutoInit(verifyUrl, useProxy = false) {
  const initUrl = buildInitUrl(verifyUrl);
  if (!initUrl) {
    return { initResult: { ok: false, error: "Cannot build init URL" }, retryResult: null, finalClassification: null, retryStats: null };
  }
  
  const method = useProxy ? 'proxy' : 'direct';
  const initTargetUrl = useProxy ? buildProxyUrl(initUrl) : initUrl;
  
  console.log(`  🔧 AUTO-INIT via ${method}: ${initUrl.substring(0, 120)}`);
  
  stats.initAttempts++;
  
  const initResp = await fetchText(initTargetUrl);
  const initOk = initResp.ok && isJson(initResp.text) && isInitSuccess(initResp.text);
  
  const initResult = {
    ok: initOk,
    status: initResp.status,
    error: initResp.error,
    method,
    initUrl,
    responsePreview: initResp.text ? initResp.text.substring(0, 200) : null
  };
  
  if (!initOk) {
    console.log(`  ❌ INIT gagal via ${method}: status=${initResp.status}`);
    return { initResult, retryResult: null, finalClassification: null, retryStats: null };
  }
  
  stats.initSuccess++;
  console.log(`  ✅ INIT sukses via ${method}, tunggu ${INIT_DELAY_MS}ms lalu retry verify...`);
  
  if (INIT_DELAY_MS > 0) {
    await new Promise(r => setTimeout(r, INIT_DELAY_MS));
  }
  
  const verifyTargetUrl = useProxy ? buildProxyUrl(verifyUrl) : verifyUrl;
  console.log(`  🔄 RETRY VERIFY via ${method}: ${verifyUrl.substring(0, 100)}...`);
  
  const retryResp = await fetchText(verifyTargetUrl);
  
  let retryClassification = 'failed';
  if (retryResp.ok && isJson(retryResp.text) && !isCaptcha(retryResp.text)) {
    retryClassification = classifyResponse(retryResp.text);
  }
  
  const retryStats = retryResp.text ? getResultsStats(retryResp.text) : null;
  
  const retryResult = {
    ok: retryClassification === 'success',
    status: retryResp.status,
    error: retryResp.error,
    classification: retryClassification,
    isJson: retryResp.text ? isJson(retryResp.text) : false,
    isCaptcha: retryResp.text ? isCaptcha(retryResp.text) : false,
    resultsStats: retryStats,
    responsePreview: retryResp.text ? retryResp.text.substring(0, 100) : null
  };
  
  console.log(`  ${retryClassification === 'success' ? '✅' : '❌'} RETRY VERIFY: ${retryClassification}`);
  
  return { initResult, retryResult, finalClassification: retryClassification, retryStats };
}

// ────────────── CEK DOMAIN ──────────────
async function checkDomain(url) {
  const domain = extractDomain(url);
  if (!domain) return null;
  
  console.log(`🌐 Checking domain: ${domain}`);
  
  let domainStatus = {
    domain, status: 'error', ok: false,
    timestamp: new Date().toISOString(),
    method: 'none', responsePreview: null
  };
  
  try {
    const directResult = await fetchText(domain);
    if (directResult.ok) {
      domainStatus = {
        domain, status: directResult.status || 'ok', ok: true,
        timestamp: new Date().toISOString(), method: 'direct',
        responsePreview: directResult.text ? directResult.text.substring(0, 200) : null
      };
      domainResponseDetails.set(domain, domainStatus);
      console.log(`  ✅ Domain ${domain} - Direct: ${directResult.status}`);
      return domainStatus;
    }
  } catch (error) {
    console.log(`  ❌ Domain ${domain} - Direct error: ${error.message}`);
  }
  
  try {
    const proxyUrl = buildProxyUrl(domain);
    const proxyResult = await fetchText(proxyUrl);
    domainStatus = {
      domain, status: proxyResult.status || 'error', ok: proxyResult.ok || false,
      timestamp: new Date().toISOString(), method: 'proxy',
      responsePreview: proxyResult.text ? proxyResult.text.substring(0, 200) : null
    };
    domainResponseDetails.set(domain, domainStatus);
    console.log(`  ✅ Domain ${domain} - Proxy: ${proxyResult.status}`);
    return domainStatus;
  } catch (error) {
    console.log(`  ❌ Domain ${domain} - Proxy error: ${error.message}`);
  }
  
  domainStatus = {
    domain, status: 'error', ok: false,
    timestamp: new Date().toISOString(), method: 'failed',
    responsePreview: null, error: 'Both direct and proxy failed'
  };
  domainResponseDetails.set(domain, domainStatus);
  return domainStatus;
}

// ────────────── LOGIKA UTAMA ──────────────
async function checkUrl(url) {
  urlDatabase.pending.add(url);
  
  const domainStatus = await checkDomain(url);
  
  const result = {
    url,
    direct: null,
    autoInit: null,
    proxy: null,
    proxyAutoInit: null,
    finalStatus: null,
    method: null,
    timestamp: new Date().toISOString(),
    domainStatus: domainStatus
  };

  // ─── LANGKAH 1: DIRECT VERIFY ───
  console.log(`🔄 Mencoba DIRECT: ${url.substring(0, 80)}...`);
  const direct = await fetchText(url);
  
  let directClassification = 'failed';
  if (direct.ok && isJson(direct.text) && !isCaptcha(direct.text)) {
    directClassification = classifyResponse(direct.text);
  }
  
  const directStats = direct.text ? getResultsStats(direct.text) : null;
  
  result.direct = {
    ok: directClassification === 'success',
    status: direct.status,
    error: direct.error,
    classification: directClassification,
    isJson: direct.text ? isJson(direct.text) : false,
    isCaptcha: direct.text ? isCaptcha(direct.text) : false,
    resultsStats: directStats,
    responsePreview: direct.text ? direct.text.substring(0, 100) : null
  };

  // 1a: DIRECT SUCCESS
  if (directClassification === 'success') {
    const partial = directStats?.partial || false;
    console.log(`✅ DIRECT SUCCESS${partial ? ' (PARTIAL)' : ''}: ${url.substring(0, 80)}...`);
    result.finalStatus = 'success';
    result.method = 'direct';
    addToDatabase(url, 'success', 'direct', {
      responseSize: direct.text.length,
      directStatus: direct.status,
      resultsStats: directStats,
      partial
    });
    return result;
  }
  
  // 1b: DIRECT INIT → AUTO-INIT (hanya jika enabled + maxRetries > 0)
  if (directClassification === 'init' && AUTO_INIT_ENABLED && MAX_INIT_RETRIES > 0) {
    console.log(`🔧 DIRECT menunjukkan INIT NEEDED, coba AUTO-INIT...`);
    const autoInitOutcome = await tryAutoInit(url, false);
    result.autoInit = autoInitOutcome;
    
    if (autoInitOutcome.finalClassification === 'success') {
      const partial = autoInitOutcome.retryStats?.partial || false;
      console.log(`✅ DIRECT-AFTER-INIT SUCCESS${partial ? ' (PARTIAL)' : ''}: ${url.substring(0, 80)}...`);
      result.finalStatus = 'success';
      result.method = 'direct-after-init';
      stats.afterInitSuccess++;
      addToDatabase(url, 'success', 'direct-after-init', {
        originalDirectStatus: direct.status,
        retryStatus: autoInitOutcome.retryResult.status,
        resultsStats: autoInitOutcome.retryStats,
        partial,
        initMethod: autoInitOutcome.initResult.method,
        initStatus: autoInitOutcome.initResult.status
      });
      return result;
    }
    console.log(`⚠️ AUTO-INIT direct tidak menghasilkan success, lanjut ke proxy`);
  }

  // ─── LANGKAH 2: PROXY VERIFY ───
  const proxyUrl = buildProxyUrl(url);
  console.log(`🔄 Mencoba PROXY: ${proxyUrl.substring(0, 80)}...`);
  
  const proxied = await fetchText(proxyUrl);
  
  let proxyClassification = 'failed';
  if (proxied.ok && isJson(proxied.text) && !isCaptcha(proxied.text)) {
    proxyClassification = classifyResponse(proxied.text);
  }
  
  const proxyStats = proxied.text ? getResultsStats(proxied.text) : null;
  
  result.proxy = {
    ok: proxyClassification === 'success',
    status: proxied.status,
    error: proxied.error,
    classification: proxyClassification,
    isJson: proxied.text ? isJson(proxied.text) : false,
    isCaptcha: proxied.text ? isCaptcha(proxied.text) : false,
    resultsStats: proxyStats,
    responsePreview: proxied.text ? proxied.text.substring(0, 100) : null
  };

  // 2a: PROXY SUCCESS
  if (proxyClassification === 'success') {
    const partial = proxyStats?.partial || false;
    console.log(`✅ PROXY SUCCESS${partial ? ' (PARTIAL)' : ''}: ${url.substring(0, 80)}...`);
    result.finalStatus = 'success';
    result.method = 'proxy';
    addToDatabase(url, 'success', 'proxy', {
      responseSize: proxied.text.length,
      directStatus: direct.status,
      proxyStatus: proxied.status,
      resultsStats: proxyStats,
      partial
    });
    return result;
  }
  
  // 2b: PROXY INIT → AUTO-INIT via proxy
  if (proxyClassification === 'init' && AUTO_INIT_ENABLED && MAX_INIT_RETRIES > 0) {
    console.log(`🔧 PROXY menunjukkan INIT NEEDED, coba AUTO-INIT via proxy...`);
    const autoInitOutcome = await tryAutoInit(url, true);
    result.proxyAutoInit = autoInitOutcome;
    
    if (autoInitOutcome.finalClassification === 'success') {
      const partial = autoInitOutcome.retryStats?.partial || false;
      console.log(`✅ PROXY-AFTER-INIT SUCCESS${partial ? ' (PARTIAL)' : ''}: ${url.substring(0, 80)}...`);
      result.finalStatus = 'success';
      result.method = 'proxy-after-init';
      stats.afterInitSuccess++;
      addToDatabase(url, 'success', 'proxy-after-init', {
        originalProxyStatus: proxied.status,
        retryStatus: autoInitOutcome.retryResult.status,
        resultsStats: autoInitOutcome.retryStats,
        partial,
        initMethod: autoInitOutcome.initResult.method,
        initStatus: autoInitOutcome.initResult.status
      });
      return result;
    }
    console.log(`⚠️ AUTO-INIT via proxy juga tidak menghasilkan success`);
  }

  // ─── GAGAL TOTAL → FAILED ───
  console.log(`❌ FAILED: ${url.substring(0, 80)}...`);
  result.finalStatus = 'failed';
  
  addToDatabase(url, 'failed', null, {
    directStatus: direct.status,
    proxyStatus: proxied.status,
    directClassification,
    proxyClassification,
    directPreview: direct.text?.substring(0, 200),
    proxyPreview: proxied.text?.substring(0, 200),
    directStats,
    proxyStats,
    autoInitAttempted: !!result.autoInit || !!result.proxyAutoInit,
    autoInitSucceeded: false
  });
  
  return result;
}

// ────────────── DATABASE MANAGEMENT ──────────────
function addToDatabase(url, status, method = null, details = {}) {
  const timestamp = new Date().toISOString();
  
  if (!urlDatabase.all.includes(url)) {
    urlDatabase.all.push(url);
    stats.uniqueUrls = urlDatabase.all.length;
  }
  
  urlDatabase.pending.delete(url);
  urlDatabase.success.delete(url);
  urlDatabase.failed.delete(url);
  successDetails.delete(url);
  failedDetails.delete(url);
  
  if (status === 'success') {
    urlDatabase.success.add(url);
    successDetails.set(url, { method, timestamp, ...details });
    if (method === 'direct') stats.directSuccess++;
    else if (method === 'proxy') stats.proxySuccess++;
    stats.success++;
    
  } else if (status === 'failed') {
    urlDatabase.failed.add(url);
    failedDetails.set(url, { method, timestamp, ...details });
    stats.failed++;
  }
  
  processingHistory.unshift({ url, status, method, timestamp, details });
  if (processingHistory.length > MAX_HISTORY) {
    processingHistory = processingHistory.slice(0, MAX_HISTORY);
  }
  
  stats.totalProcessed++;
  stats.lastProcessed = timestamp;
  const totalAttempts = stats.success + stats.failed;
  stats.successRate = totalAttempts > 0 ? ((stats.success / totalAttempts) * 100).toFixed(2) : 0;
}

function exportDatabase(format = 'json') {
  const directUrls = [], proxyUrls = [], afterInitUrls = [];
  
  for (const url of urlDatabase.success) {
    const d = successDetails.get(url);
    if (d?.method === 'direct') directUrls.push(url);
    else if (d?.method === 'proxy') proxyUrls.push(url);
    else if (d?.method === 'direct-after-init' || d?.method === 'proxy-after-init') afterInitUrls.push(url);
  }
  
  if (format === 'txt') {
    let domainSection = '\n## DOMAIN RESPONSES\n';
    const entries = Array.from(domainResponseDetails.entries());
    if (entries.length > 0) {
      entries.forEach(([domain, info]) => {
        const methodText = info.method === 'direct' ? 'Direct' : (info.method === 'proxy' ? 'Proxy' : 'Failed');
        domainSection += `# ${domain} - Status: ${info.status} (${methodText}) - ${info.timestamp}\n`;
      });
    } else {
      domainSection += '# No domain responses recorded\n';
    }
    
    return {
      success: Array.from(urlDatabase.success).join('\n'),
      direct: directUrls.join('\n'),
      proxy: proxyUrls.join('\n'),
      afterInit: afterInitUrls.join('\n'),
      failed: Array.from(urlDatabase.failed).join('\n'),
      all: urlDatabase.all.join('\n'),
      domains: domainSection
    };
  }
  
  return {
    stats,
    counts: {
      total: urlDatabase.all.length,
      success: urlDatabase.success.size,
      failed: urlDatabase.failed.size,
      pending: urlDatabase.pending.size,
      direct: directUrls.length,
      proxy: proxyUrls.length,
      afterInit: afterInitUrls.length
    },
    urls: {
      success: Array.from(urlDatabase.success),
      direct: directUrls,
      proxy: proxyUrls,
      afterInit: afterInitUrls,
      failed: Array.from(urlDatabase.failed),
      pending: Array.from(urlDatabase.pending)
    },
    successDetails: Object.fromEntries(successDetails),
    failedDetails: Object.fromEntries(failedDetails),
    domainResponseDetails: Object.fromEntries(domainResponseDetails),
    history: processingHistory.slice(0, 100)
  };
}

function resetDatabase() {
  urlDatabase = { all: [], success: new Set(), failed: new Set(), pending: new Set() };
  successDetails.clear();
  failedDetails.clear();
  domainResponseDetails.clear();
  processingHistory = [];
  
  stats = {
    totalProcessed: 0, success: 0, failed: 0,
    directSuccess: 0, proxySuccess: 0,
    afterInitSuccess: 0, initAttempts: 0, initSuccess: 0,
    uniqueUrls: 0, startTime: new Date(),
    lastProcessed: null, successRate: 0
  };
}

async function hitUrl(url) { return await checkUrl(url); }

// ────────────── PARALLEL WORKER ──────────────
async function mainLoop() {
  const WORKERS = 10;

  while (true) {
    try {
      const listResp = await fetchText(SOURCE_URL);
      const urls = listResp.ok ? parseList(listResp.text) : [];

      if (urls.length === 0) {
        console.log("❌ SOURCE kosong, ulangi…");
        await new Promise(r => setTimeout(r, 5000));
        continue;
      }

      console.log(`📌 Memuat ${urls.length} URL…`);
      console.log(`📊 Stat: Total=${stats.totalProcessed}, Success=${stats.success} (afterInit=${stats.afterInitSuccess}), Failed=${stats.failed}`);
      console.log(`🔧 AUTO_INIT=${AUTO_INIT_ENABLED}, DELAY=${INIT_DELAY_MS}ms, RETRIES=${MAX_INIT_RETRIES}`);

      let current = 0;
      async function worker() {
        while (true) {
          let u = urls[current++];
          if (!u) break;
          await hitUrl(u);
        }
      }

      const pool = [];
      for (let i = 0; i < WORKERS; i++) pool.push(worker());
      await Promise.all(pool);
      
      console.log(`⏸️ Selesai siklus, istirahat 5 detik...`);
      await new Promise(r => setTimeout(r, 5000));
      
    } catch (err) {
      console.log("❌ ERROR LOOP:", err.message);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

// ────────────── HTTP ENDPOINTS ──────────────
const app = express();
app.use(express.static('public'));

app.get("/api/stats", (req, res) => {
  let directCount = 0, proxyCount = 0, afterInitCount = 0, partialCount = 0;
  
  for (const [_, d] of successDetails) {
    if (d.method === 'direct') directCount++;
    else if (d.method === 'proxy') proxyCount++;
    else if (d.method === 'direct-after-init' || d.method === 'proxy-after-init') afterInitCount++;
    if (d.partial) partialCount++;
  }
  
  res.json({
    stats,
    autoInitConfig: {
      enabled: AUTO_INIT_ENABLED,
      delayMs: INIT_DELAY_MS,
      maxRetries: MAX_INIT_RETRIES
    },
    counts: {
      success: urlDatabase.success.size,
      failed: urlDatabase.failed.size,
      pending: urlDatabase.pending.size,
      total: urlDatabase.all.length,
      direct: directCount,
      proxy: proxyCount,
      afterInit: afterInitCount,
      partial: partialCount
    }
  });
});

app.get("/api/history", (req, res) => {
  const limit = parseInt(req.query.limit) || 100;
  const status = req.query.status;
  let history = processingHistory;
  if (status) history = history.filter(h => h.status === status);
  res.json(history.slice(0, limit));
});

app.get("/api/urls/:category", (req, res) => {
  const category = req.params.category;
  const format = req.query.format || 'json';
  
  let urls;
  let detailsMap = null;
  
  switch(category) {
    case 'success':
      urls = Array.from(urlDatabase.success);
      detailsMap = successDetails;
      break;
    case 'direct':
      urls = [];
      for (const url of urlDatabase.success) {
        if (successDetails.get(url)?.method === 'direct') urls.push(url);
      }
      detailsMap = successDetails;
      break;
    case 'proxy':
      urls = [];
      for (const url of urlDatabase.success) {
        if (successDetails.get(url)?.method === 'proxy') urls.push(url);
      }
      detailsMap = successDetails;
      break;
    case 'after-init':
    case 'afterInit':
      urls = [];
      for (const url of urlDatabase.success) {
        const m = successDetails.get(url)?.method;
        if (m === 'direct-after-init' || m === 'proxy-after-init') urls.push(url);
      }
      detailsMap = successDetails;
      break;
    case 'partial':
      urls = [];
      for (const url of urlDatabase.success) {
        if (successDetails.get(url)?.partial === true) urls.push(url);
      }
      detailsMap = successDetails;
      break;
    case 'failed':
      urls = Array.from(urlDatabase.failed);
      detailsMap = failedDetails;
      break;
    case 'pending':
      urls = Array.from(urlDatabase.pending);
      break;
    case 'all':
      urls = urlDatabase.all;
      break;
    default:
      return res.status(400).json({ 
        error: 'Invalid category',
        validCategories: ['success', 'direct', 'proxy', 'after-init', 'partial', 'failed', 'pending', 'all']
      });
  }
  
  if (format === 'txt') {
    res.setHeader('Content-Type', 'text/plain');
    res.send(urls.join('\n'));
  } else {
    res.json({ 
      category, count: urls.length, urls,
      details: detailsMap ? Object.fromEntries(
        urls.map(url => [url, detailsMap.get(url)])
      ) : null
    });
  }
});

app.get("/api/domain-responses", (req, res) => {
  const entries = Array.from(domainResponseDetails.entries());
  const sorted = entries.sort((a, b) => new Date(b[1].timestamp) - new Date(a[1].timestamp));
  res.json({ total: sorted.length, domains: Object.fromEntries(sorted) });
});

app.get("/api/url/:url", (req, res) => {
  const url = decodeURIComponent(req.params.url);
  const sD = successDetails.get(url);
  const fD = failedDetails.get(url);
  
  const isS = urlDatabase.success.has(url);
  const isF = urlDatabase.failed.has(url);
  const isP = urlDatabase.pending.has(url);
  
  const domain = extractDomain(url);
  const domainResp = domain ? domainResponseDetails.get(domain) : null;
  
  let status = 'unknown', details = null;
  if (isS) { status = 'success'; details = sD; }
  else if (isF) { status = 'failed'; details = fD; }
  else if (isP) { status = 'pending'; }
  
  res.json({
    url,
    exists: urlDatabase.all.includes(url),
    status,
    method: details?.method || null,
    partial: sD?.partial || false,
    details: details || null,
    domainResponse: domainResp || null
  });
});

app.get("/api/export/:format?", (req, res) => {
  const format = req.params.format || 'json';
  const data = exportDatabase(format);
  
  if (format === 'txt') {
    res.setHeader('Content-Type', 'text/plain');
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    
    const directCount = data.direct.split('\n').filter(Boolean).length;
    const proxyCount = data.proxy.split('\n').filter(Boolean).length;
    const afterInitCount = data.afterInit.split('\n').filter(Boolean).length;
    const failedCount = data.failed.split('\n').filter(Boolean).length;
    const successCount = data.success.split('\n').filter(Boolean).length;
    
    res.send(`
# URL DATABASE EXPORT - ${timestamp}
# =================================================

## STATISTIK
# Total Success: ${successCount} (Direct: ${directCount}, Proxy: ${proxyCount}, AfterInit: ${afterInitCount})
# Total Failed: ${failedCount}
# Total All: ${data.all.split('\n').filter(Boolean).length}

## DIRECT SUCCESS (${directCount} URLs)
${data.direct}

## PROXY SUCCESS (${proxyCount} URLs)
${data.proxy}

## AFTER-INIT SUCCESS (${afterInitCount} URLs)
${data.afterInit}

## FAILED (${failedCount} URLs)
${data.failed}

## ALL URLS (${data.all.split('\n').filter(Boolean).length} URLs)
${data.all}
${data.domains}
    `);
  } else {
    res.json(data);
  }
});

app.post("/api/reset", (req, res) => {
  resetDatabase();
  res.json({ message: 'Database reset successfully', stats });
});

app.get("/api/config", (req, res) => {
  res.json({
    sourceUrl: SOURCE_URL,
    corsProxy: CORS_PROXY,
    workers: 10,
    maxHistory: MAX_HISTORY,
    autoInit: {
      enabled: AUTO_INIT_ENABLED,
      delayMs: INIT_DELAY_MS,
      maxRetries: MAX_INIT_RETRIES
    },
    uptime: process.uptime()
  });
});

app.get("/api/test-semantic", (req, res) => {
  const sample = req.query.body;
  if (!sample) return res.json({ error: "Use ?body=JSON_STRING" });
  
  let parsed = null;
  try { parsed = JSON.parse(sample); } 
  catch (e) { return res.json({ error: "Invalid JSON", message: e.message }); }
  
  const testUrl = req.query.url || "https://contoh.pk/wp-admin/link-parse-opml.php?action=verify&key=sitecore&token=abc";
  
  res.json({
    isJson: isJson(sample),
    isCaptcha: isCaptcha(sample),
    classification: classifyResponse(sample),
    resultsStats: getResultsStats(sample),
    initUrlExample: buildInitUrl(testUrl),
    parsed
  });
});

app.get("/api/test-auto-init", async (req, res) => {
  const testUrl = req.query.url;
  if (!testUrl) return res.json({ error: "Use ?url=URL" });
  
  const useProxy = req.query.proxy === "true";
  
  try {
    const outcome = await tryAutoInit(testUrl, useProxy);
    res.json({
      testUrl,
      useProxy,
      initUrl: buildInitUrl(testUrl),
      outcome
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🌐 Web server OK on port ${PORT}`));

mainLoop();
