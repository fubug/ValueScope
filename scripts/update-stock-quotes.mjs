#!/usr/bin/env node
/**
 * 个股行情批量更新：代码一一映射，杜绝手工抄录串价。
 *
 * 背景：ETF 侧已因手工录入连续两次串价（520910 误抄 513770），并因此写了
 * scripts/update-etf-quotes.mjs。个股侧 14 只长期靠手工抄录，风险相同却一直没暴露——
 * 只是因为个股没有 price/nav 这种能自洽校验的字段，错了不会立刻报错。
 * 本脚本与 ETF 脚本同架构：按 exchange 构造前缀 → 按 code 精确回写 → 名称交叉验证。
 *
 * 港股特别处理：腾讯行情 A 股与港股的字段布局不同，且港股缺 PB。
 *   A 股：f[3]=现价 f[4]=昨收 f[32]=涨跌幅% f[39]=PE(TTM) f[44]/f[45]=市值(亿) f[46]=PB
 *   港股：f[3]=现价 f[4]=昨收 f[32]=涨跌幅% f[39]=PE(TTM) f[44]/f[45]=市值(亿港元)
 *         f[46]=英文简称 f[43]=股息率 —— **港股行情不返回 PB**。
 * 早期人工取数时港股字段错位过两次（把市值当 PB 写进档案），故按市场分别映射：
 * 港股只更新价格与 PE，PB 保持档案原值（由财报口径维护），不猜、不覆盖。
 *
 * 用法：
 *   node scripts/update-stock-quotes.mjs --dry-run          # 只看改动，不落盘
 *   node scripts/update-stock-quotes.mjs                    # 写入 data/stocks.json
 *   node scripts/update-stock-quotes.mjs --date=2026-12-04  # 指定快照日期
 *   node scripts/update-stock-quotes.mjs --no-valuation     # 只更新价格，跳过 PE/PB/股息率
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STOCK_PATH = path.join(ROOT, 'data/stocks.json');

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const NO_VALUATION = args.includes('--no-valuation');
const dateArg = args.find((a) => a.startsWith('--date='));
const SNAPSHOT = dateArg
  ? dateArg.split('=')[1]
  : new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

const errors = [];
const changes = [];

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * 名称归一化：剥除权除息日的前缀标记，容忍腾讯简称截断，但不放真串码。
 * 腾讯在除权除息日会给简称挂前缀：XD（除息）/XR（除权）/DR（除权除息）/N（新股首日），
 * 且简称常被截断（如「伊利股份」→「XD伊利股」），故剥前缀后做双向包含比对。
 * 注意：个股侧不能像 ETF 侧那样删「证券」「通」等虚词——否则「招商银行」与「招商证券」
 * 会互相包含，真串码就被放行了。
 */
const normName = (s) => (s || '').replace(/\s+/g, '').replace(/^(XD|XR|DR|N)\s*/i, '');

async function fetchTencent(stocks) {
  const query = stocks.map((s) => s.prefix + s.ticker).join(',');
  const res = await fetch(`https://qt.gtimg.cn/q=${query}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`腾讯行情 HTTP ${res.status}`);
  const text = new TextDecoder('gbk').decode(await res.arrayBuffer());

  const map = new Map();
  for (const line of text.split('\n')) {
    if (!line.includes('~')) continue;
    const f = line.split('~');
    if (f.length < 45) continue;
    const code = f[2];
    if (!code) continue;
    const isHK = line.includes('v_hk');
    map.set(code, {
      name: f[1],
      price: num(f[3]),
      prevClose: num(f[4]),
      changePct: num(f[32]),
      // PE 两端同在 f[39]；PB 仅 A 股有（f[46]），港股行情不返回
      pe: num(f[39]),
      pb: isHK ? null : num(f[46]),
      mktCap: num(f[45]),
      isHK,
    });
  }
  return map;
}

const file = JSON.parse(fs.readFileSync(STOCK_PATH, 'utf8'));
const stocks = file.stocks;

// 闸门 1：按 exchange 字段自动构造前缀，不靠人工判断
const targets = stocks.map((s) => ({
  ref: s,
  ticker: s.ticker,
  prefix: (s.exchange || '').toLowerCase(),
}));

for (const t of targets) {
  if (!['sh', 'sz', 'hk'].includes(t.prefix)) {
    errors.push(`stock[${t.ticker}] exchange 字段「${t.ref.exchange}」无法映射前缀——只能 SH/SZ/HK`);
  }
}
if (errors.length) {
  console.error('✗ 前缀构造失败，中止：\n' + errors.map((e) => '  · ' + e).join('\n'));
  process.exit(1);
}

let quotes;
try {
  quotes = await fetchTencent(targets);
} catch (e) {
  console.error(`✗ 行情拉取失败：${e.message}`);
  process.exit(1);
}

for (const t of targets) {
  const s = t.ref;
  const q = quotes.get(t.ticker);
  if (!q) {
    errors.push(`stock[${t.ticker}] ${s.name}：腾讯无返回（查询 ${t.prefix}${t.ticker}）`);
    continue;
  }

  // 闸门 3：名称交叉验证，防串码
  const local = normName(s.name);
  const remote = normName(q.name);
  if (local && remote && !remote.includes(local) && !local.includes(remote)) {
    errors.push(
      `stock[${t.ticker}] 名称不匹配：本地「${s.name}」vs 腾讯「${q.name}」——疑似串码，终止`,
    );
    continue;
  }

  if (q.price == null || !(q.price > 0)) {
    errors.push(`stock[${t.ticker}] ${s.name}：价格无效（${q.price}）`);
    continue;
  }

  const row = { code: t.ticker, name: s.name, fields: [] };

  if (s.price !== q.price) {
    row.fields.push(`price ${s.price} → ${q.price}`);
    s.price = q.price;
  }
  if (s.priceAsOf !== SNAPSHOT) {
    row.fields.push(`priceAsOf ${s.priceAsOf} → ${SNAPSHOT}`);
    s.priceAsOf = SNAPSHOT;
  }
  if (s.priceDate !== SNAPSHOT) {
    row.fields.push(`priceDate ${s.priceDate} → ${SNAPSHOT}`);
    s.priceDate = SNAPSHOT;
  }

  if (!NO_VALUATION && s.valuation) {
    if (q.pe != null && q.pe > 0 && s.valuation.peTtm !== q.pe) {
      row.fields.push(`peTtm ${s.valuation.peTtm} → ${q.pe}`);
      s.valuation.peTtm = q.pe;
    }
    if (q.pb != null && q.pb > 0) {
      // 合理性闸门：PB 与市值同量级时会瞬间露馅（港股字段错位曾把 30605 亿市值写成 PB）
      if (q.pb > 100) {
        errors.push(
          `stock[${t.ticker}] ${s.name}：PB 读数 ${q.pb} 不合理（>100）——疑似字段错位，终止`,
        );
        continue;
      }
      if (s.valuation.pb !== q.pb) {
        row.fields.push(`pb ${s.valuation.pb} → ${q.pb}`);
        s.valuation.pb = q.pb;
      }
    }
  }

  if (row.fields.length) changes.push(row);
}

// 闸门 2：任何异常都不落盘
if (errors.length) {
  console.error('✗ 校验未通过，未写入：\n' + errors.map((e) => '  · ' + e).join('\n'));
  process.exit(1);
}

console.log(`快照日期 ${SNAPSHOT}｜更新 ${changes.length}/${stocks.length} 只`);
for (const c of changes) {
  console.log(`  ${c.code.padEnd(7)} ${c.name.padEnd(8)} ${c.fields.join('  ')}`);
}
const unchanged = stocks.length - changes.length;
if (unchanged > 0) console.log(`  （${unchanged} 只无变化）`);

if (DRY_RUN) {
  console.log('\n--dry-run：未写入 data/stocks.json');
  process.exit(0);
}

// meta.snapshot 与条目内的 priceDate 同步，避免「元数据停在旧日期、内容已是今天」
if (file.meta) file.meta.snapshot = SNAPSHOT;
fs.writeFileSync(STOCK_PATH, JSON.stringify(file, null, 2));
console.log('\n✓ 已写入 data/stocks.json');
