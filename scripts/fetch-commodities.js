// 抓取东方财富黄金/原油 K 线，生成 data/commodities.json
// 由 GitHub Actions 定时执行：服务端请求不受浏览器 CORS 限制
const https = require('https');
const fs = require('fs');
const path = require('path');

const COMMODITIES = {
  XAU: '113.aum',   // 沪金主连（人民币/克）
  OIL: '102.CL00Y'  // NYMEX 原油 WTI（美元/桶）
};
const FULL_LMT = 3650; // 首次全量（约 10 年）
const INCR_LMT = 20;   // 已有历史时只补最近数据
const OUT_FILE = path.join(__dirname, '..', 'data', 'commodities.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function fetchJSON(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': UA, 'Referer': 'https://quote.eastmoney.com/' }
    }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error('HTTP ' + res.statusCode));
        res.resume();
        return;
      }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('bad json')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('timeout')));
  });
}

async function fetchKlines(secid, lmt) {
  const url = 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
    + `?secid=${secid}&fields1=f1,f2,f3&fields2=f51,f53&klt=101&fqt=0&end=20500101&lmt=${lmt}`;
  const j = await fetchJSON(url);
  const k = j && j.data && j.data.klines;
  if (!Array.isArray(k) || !k.length) throw new Error('no klines for ' + secid);
  return k;
}

// ['2026-12-03,775.36', ...] -> { '2026-12-03': 775.36 }
function toMap(klines) {
  const out = {};
  for (const line of klines) {
    const parts = String(line).split(',');
    const d = parts[0], n = Number(parts[1]);
    if (d && n > 0) out[d] = n;
  }
  return out;
}

(async () => {
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8')); } catch (e) { /* 首次运行 */ }

  const result = { updated: new Date().toISOString() };
  let failed = 0;
  const total = Object.keys(COMMODITIES).length;

  for (const [code, secid] of Object.entries(COMMODITIES)) {
    const oldHist = (prev[code] && prev[code].history) || {};
    // 已有足够历史 → 只增量补齐；否则全量抓取
    const hasHistory = Object.keys(oldHist).length > 100;
    try {
      const fresh = toMap(await fetchKlines(secid, hasHistory ? INCR_LMT : FULL_LMT));
      const merged = hasHistory ? Object.assign({}, oldHist, fresh) : fresh;
      const days = Object.keys(merged).sort();
      const lastDay = days[days.length - 1];
      result[code] = { date: lastDay, price: merged[lastDay], history: merged };
      console.log(`${code}: +${Object.keys(fresh).length} 条, 共 ${days.length} 条, 最新 ${lastDay} = ${result[code].price}`);
    } catch (e) {
      failed++;
      console.error(`${code}: 抓取失败 ${e.message}`);
      // 单品种失败时保留旧数据，避免线上变空
      if (prev[code]) result[code] = prev[code];
    }
  }

  if (failed === total) {
    console.error('全部品种抓取失败，保留原文件不动');
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  // 不缩进，控制体积
  fs.writeFileSync(OUT_FILE, JSON.stringify(result));
  console.log('已写入', OUT_FILE);
})();
