// 抓取黄金/原油行情，生成 data/commodities.json
// 主源：新浪财经（日K历史 + 实时价），备源：东方财富 K 线
// 由 GitHub Actions 定时执行：服务端请求不受浏览器 CORS 限制
const https = require('https');
const fs = require('fs');
const path = require('path');

const OUT_FILE = path.join(__dirname, '..', 'data', 'commodities.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const COMMODITIES = {
  XAU: {
    secid: '113.aum',          // 东财备源：沪金主连（人民币/克）
    sinaSymbol: 'nf_AU0',      // 新浪：沪金连续
    sinaHistory: 'https://stock.finance.sina.com.cn/futures/api/jsonp.php/var%20_AU0=/InnerFuturesNewService.getDailyKLine?symbol=AU0',
    dateKey: 'd',
    closeKey: 'c'
  },
  OIL: {
    secid: '102.CL00Y',        // 东财备源：NYMEX 原油 WTI（美元/桶）
    sinaSymbol: 'hf_CL',       // 新浪：纽约原油
    sinaHistory: 'https://stock.finance.sina.com.cn/futures/api/jsonp.php/var%20_CL=/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=CL',
    dateKey: 'date',
    closeKey: 'close'
  }
};

// 发请求并返回原始文本（只需 ASCII 字段，latin1 可保持字节原样）
function request(url, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': UA, 'Referer': 'https://finance.sina.com.cn/', 'Accept': '*/*' }
    }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error('HTTP ' + res.statusCode));
        res.resume();
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
  });
}

async function retry(fn, times = 2) {
  let lastErr;
  for (let i = 0; i < times; i++) {
    try { return await fn(); } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

// 新浪日K：var _AU0=([{"d":"2026-12-04","c":"784.260"},...])
function parseSinaHistory(text, dateKey, closeKey) {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end < 0) throw new Error('bad history jsonp');
  const arr = JSON.parse(text.slice(start, end + 1));
  const out = {};
  arr.forEach((item) => {
    const d = item && item[dateKey];
    const c = Number(item && item[closeKey]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d || '') && c > 0) out[d] = c;
  });
  if (!Object.keys(out).length) throw new Error('empty history');
  return out;
}

// 新浪实时：var hq_str_nf_AU0="黄金连续,113000,...,最新价,..,日期,..."
function parseSinaRealtime(text, symbol) {
  const m = text.match(new RegExp('hq_str_' + symbol + '="([^"]*)"'));
  if (!m) throw new Error('bad realtime');
  const f = m[1].split(',');
  const isGlobal = symbol.indexOf('hf_') === 0;
  const price = Number(isGlobal ? f[0] : f[8]);
  const date = (isGlobal ? f[12] : f[17]) || '';
  if (!(price > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('bad realtime fields');
  return { date, price };
}

// 东财备源：返回 { 'YYYY-MM-DD': 收盘价 }
async function fetchEastmoney(code) {
  const cfg = COMMODITIES[code];
  const url = 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
    + `?secid=${cfg.secid}&fields1=f1,f2,f3&fields2=f51,f53&klt=101&fqt=0&end=20500101&lmt=20`;
  const j = JSON.parse(await request(url, 15000));
  const k = j && j.data && j.data.klines;
  if (!Array.isArray(k) || !k.length) throw new Error('no klines');
  const out = {};
  k.forEach((line) => {
    const parts = String(line).split(',');
    const d = parts[0], n = Number(parts[1]);
    if (d && n > 0) out[d] = n;
  });
  return out;
}

(async () => {
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8')); } catch (e) { /* 首次运行 */ }

  const result = { updated: new Date().toISOString() };
  let ok = 0;

  for (const code of Object.keys(COMMODITIES)) {
    const cfg = COMMODITIES[code];
    const oldHist = (prev[code] && prev[code].history) || {};
    let merged = null;
    let source = '';

    try {
      const hist = parseSinaHistory(await retry(() => request(cfg.sinaHistory)), cfg.dateKey, cfg.closeKey);
      const rt = parseSinaRealtime(await retry(() => request('https://hq.sinajs.cn/list=' + cfg.sinaSymbol)), cfg.sinaSymbol);
      hist[rt.date] = rt.price;   // 用实时价覆盖/补齐当天
      merged = Object.assign({}, oldHist, hist);
      source = 'sina';
    } catch (e) {
      console.error(`${code}: 新浪失败 ${e.message}，尝试东财`);
      try {
        merged = Object.assign({}, oldHist, await fetchEastmoney(code));
        source = 'eastmoney';
      } catch (e2) {
        console.error(`${code}: 东财也失败 ${e2.message}，保留旧数据`);
      }
    }

    if (!merged) {
      if (prev[code]) result[code] = prev[code];
      continue;
    }
    const days = Object.keys(merged).sort();
    const lastDay = days[days.length - 1];
    result[code] = { date: lastDay, price: merged[lastDay], history: merged };
    ok++;
    console.log(`${code}(${source}): 共 ${days.length} 条, 最新 ${lastDay} = ${merged[lastDay]}`);
  }

  if (!ok) {
    console.error('全部品种抓取失败，保留原文件不动');
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  // 不缩进，控制体积
  fs.writeFileSync(OUT_FILE, JSON.stringify(result));
  console.log('已写入', OUT_FILE);
})();
