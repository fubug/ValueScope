#!/usr/bin/env node
/**
 * ETF 行情批量更新：代码一一映射，杜绝手工抄录串价。
 *
 * 背景：2026-12-03/04 连续两次把 513770 的报价误抄进 520910（校验器 price/nav=-45% 抓出）。
 * 根因是手工录入价格表。本脚本改为：按 exchange 字段自动构造查询前缀 → 按 code 精确映射回写
 * → 用腾讯返回的证券简称与本地 name 交叉验证 → 任何不一致直接报错中止，不静默跳过。
 *
 * 用法：
 *   node scripts/update-etf-quotes.mjs --dry-run          # 只看改动，不落盘
 *   node scripts/update-etf-quotes.mjs                    # 写入 data/etfs.json
 *   node scripts/update-etf-quotes.mjs --date=2026-12-04  # 指定快照日期（默认北京时间今天）
 *   node scripts/update-etf-quotes.mjs --no-iopv          # 只更新价格，跳过净值/溢价
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ETF_PATH = path.join(ROOT, 'data/etfs.json');

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const NO_IOPV = args.includes('--no-iopv');
const dateArg = args.find((a) => a.startsWith('--date='));
// 默认取北京时间日期
const SNAPSHOT = dateArg
  ? dateArg.split('=')[1]
  : new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

// 美股 QDII：官方 IOPV 以 T-1 美股收盘+汇率为基准（时间戳约 05:04），
// 与 A 股盘中价隔约 10 小时，直接相除会把隔夜美股涨跌算成「溢价」，非真实套利空间。
// 故价格与净值同口径记 0，premiumNote 说明口径限制。
const US_QDII = new Set(['161125', '513500', '513100', '161130']);

const SINA_HEADERS = {
  Referer: 'https://finance.sina.com.cn',
  'User-Agent': 'Mozilla/5.0',
};

const errors = [];
const warnings = [];
const changes = [];

async function fetchTencent(codes) {
  // 按 exchange 字段构造前缀，不靠人工判断
  const query = codes.map((c) => c.prefix + c.code).join(',');
  const res = await fetch(`https://qt.gtimg.cn/q=${query}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`腾讯行情 HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  const text = new TextDecoder('gbk').decode(buf);

  const map = new Map();
  for (const line of text.split('\n')) {
    if (!line.includes('~')) continue;
    const f = line.split('~');
    if (f.length < 34) continue;
    // f[1]=简称 f[2]=代码 f[3]=现价 f[4]=昨收 f[32]=涨跌幅%
    const code = f[2];
    if (!code) continue;
    map.set(code, {
      name: f[1],
      price: parseFloat(f[3]),
      prevClose: parseFloat(f[4]),
      changePct: parseFloat(f[32]),
    });
  }
  return map;
}

async function fetchIopv(code) {
  const res = await fetch(`https://hq.sinajs.cn/list=fu_${code}`, {
    headers: SINA_HEADERS,
  });
  if (!res.ok) return null;
  const text = new TextDecoder('gbk').decode(await res.arrayBuffer());
  const m = text.match(/"([^"]*)"/);
  if (!m || m[1].length <= 10) return null;
  const p = m[1].split(',');
  const iopv = parseFloat(p[2]);
  if (!Number.isFinite(iopv) || iopv <= 0) return null;
  return { iopv, time: p[1] || '', date: p[7] || SNAPSHOT };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const data = JSON.parse(fs.readFileSync(ETF_PATH, 'utf8'));
  const etfs = data.etfs;

  // 1. 构造查询列表，校验 exchange 字段存在
  const targets = [];
  for (const et of etfs) {
    if (!et.exchange) {
      errors.push(`etf[${et.code}] 缺少 exchange 字段，无法自动构造查询前缀`);
      continue;
    }
    const prefix = et.exchange.toLowerCase();
    if (prefix !== 'sh' && prefix !== 'sz') {
      errors.push(`etf[${et.code}] exchange=${et.exchange} 非 sh/sz`);
      continue;
    }
    targets.push({ code: et.code, prefix, et });
  }
  if (errors.length) {
    console.error('✗ 前置检查失败：\n' + errors.map((e) => '  · ' + e).join('\n'));
    process.exit(1);
  }

  // 2. 批量拉腾讯行情（分批避免 URL 过长）
  const quotes = new Map();
  const BATCH = 20;
  for (let i = 0; i < targets.length; i += BATCH) {
    const batch = targets.slice(i, i + BATCH);
    const got = await fetchTencent(batch);
    for (const [code, q] of got) quotes.set(code, q);
    await sleep(150);
  }

  // 3. 按 code 精确映射回写 + 名称交叉验证
  for (const { code, et } of targets) {
    const q = quotes.get(code);
    if (!q) {
      errors.push(`etf[${code}] ${et.name} 行情缺失（prefix=${et.exchange}）——请核对 exchange 字段`);
      continue;
    }
    if (!Number.isFinite(q.price) || q.price <= 0) {
      errors.push(`etf[${code}] ${et.name} 价格异常：${q.price}`);
      continue;
    }
    // 名称交叉验证：防止张冠李戴（串价的最后一道闸门）。
    // 注意不能严格比对简称——同一指数各家简称写法不一（如「港股互联网ETF华宝」vs
    // 「港股通互联网ETF华宝」，fullName 均为「中证港股通互联网」）。故做归一化后
    // 双向包含比对：去掉「通」「ETF」「LOF」等虚词再比，核心标识不同即判失败。
    const norm = (s) =>
      (s || '').replace(/\s+/g, '').replace(/ETF|LOF|通|基金|指数|证券|投资|开放式|交易型/g, '');
    const local = norm(et.name);
    const remote = norm(q.name);
    if (local && remote && !remote.includes(local) && !local.includes(remote)) {
      errors.push(
        `etf[${code}] 名称不匹配：本地「${et.name}」vs 腾讯「${q.name}」——疑似串码，终止`,
      );
      continue;
    }

    const oldPrice = et.price;
    const oldPrem = et.premium;
    et.price = q.price;
    et.priceAsOf = SNAPSHOT;
    et.priceDate = SNAPSHOT;

    // 4. 净值与溢价
    let premNote = '';
    if (US_QDII.has(code)) {
      et.nav = q.price;
      et.navAsOf = SNAPSHOT;
      et.premium = 0;
      premNote =
        `美股 QDII 的官方 IOPV 以 T-1 美股收盘价+汇率为基准（时间戳约 05:04），与 A 股 15:00 盘中价存在约 10 小时时差，` +
        `直接相除会把隔夜美股涨跌算成「溢价」，非真实套利空间。故以当日场内价 ${q.price} 同时代价格与净值，折溢价同口径记 0。` +
        `真实场内溢价需在上交所/深交所官网核对当日 IOPV 与实时成交价，下单前务必确认。`;
      if (!NO_IOPV) {
        // 仍拉一次 IOPV 用于记录时间戳
        const iv = await fetchIopv(code);
        if (iv) premNote = premNote.replace('（时间戳约 05:04）', `（时间戳 ${iv.time}）`);
      }
    } else if (!NO_IOPV) {
      const iv = await fetchIopv(code);
      if (!iv) {
        warnings.push(`etf[${code}] ${et.name} IOPV 缺失，nav/premium 未更新`);
      } else {
        const prem = Math.round((q.price / iv.iopv - 1) * 100 * 100) / 100;
        et.nav = iv.iopv;
        et.navAsOf = iv.date || SNAPSHOT;
        et.premium = prem;
        premNote =
          `以 ${iv.date || SNAPSHOT} ${iv.time} 场内实时 IOPV ${iv.iopv.toFixed(4)} 为分母，` +
          `对当日场内价 ${q.price} 计算折溢价 ${prem.toFixed(2)}%。IOPV 与盘中价同步、口径可比。`;
        if (Math.abs(prem) > 1) {
          premNote +=
            `⚠ 该折溢价超 1% 容忍度。注意：若方向为正且标的为商品型（黄金等），` +
            `需先判断是否为「场内价滞后于现货」——现货已跌而场内未跟上时，溢价意味着补跌压力而非套利成本。`;
        }
      }
      await sleep(60);
    }
    if (premNote) et.premiumNote = premNote;

    changes.push({
      code,
      name: et.name,
      oldPrice,
      newPrice: q.price,
      changePct: q.changePct,
      oldPrem,
      newPrem: et.premium,
    });
  }

  // 5. 异常检测：单日涨跌幅超 20% 大概率是串码或数据源错误
  for (const c of changes) {
    if (Number.isFinite(c.changePct) && Math.abs(c.changePct) > 20) {
      warnings.push(
        `etf[${c.code}] ${c.name} 单日涨跌 ${c.changePct}% 超 20%，请人工复核是否串码或数据源异常`,
      );
    }
  }

  // 6. 输出
  console.log('─'.repeat(64));
  console.log(`ETF 行情更新 · 快照日期 ${SNAPSHOT}${DRY_RUN ? ' · DRY-RUN（不落盘）' : ''}`);
  console.log('─'.repeat(64));
  console.log(
    '代码      名称                    旧价→新价      涨跌%   溢价%',
  );
  for (const c of changes) {
    const px = `${c.oldPrice ?? '—'}→${c.newPrice}`;
    const prem = `${c.oldPrem ?? '—'}→${c.newPrem ?? '—'}`;
    console.log(
      `${c.code.padEnd(9)} ${String(c.name).padEnd(22)} ${px.padEnd(14)} ${String(c.changePct).padStart(6)}  ${prem}`,
    );
  }
  console.log('─'.repeat(64));
  console.log(`更新 ${changes.length} / ${etfs.length} 只`);

  if (warnings.length) {
    console.log(`\n⚠ 警告 ${warnings.length} 条：`);
    for (const w of warnings) console.log('  · ' + w);
  }
  if (errors.length) {
    console.error(`\n✗ 错误 ${errors.length} 条（未落盘）：`);
    for (const e of errors) console.error('  · ' + e);
    process.exit(1);
  }

  if (DRY_RUN) {
    console.log('\nDRY-RUN 结束，数据未写入。去掉 --dry-run 正式落盘。');
    return;
  }

  // meta.snapshot 与条目内的 priceDate 同步，避免「元数据停在旧日期、内容已是今天」
  if (data.meta) data.meta.snapshot = SNAPSHOT;
  fs.writeFileSync(ETF_PATH, JSON.stringify(data, null, 2));
  console.log(`\n✓ 已写入 ${path.relative(ROOT, ETF_PATH)}`);
  console.log('下一步：node --no-warnings --experimental-strip-types scripts/validate.mjs');
}
main().catch((e) => {
  console.error('✗ 脚本异常：', e.message);
  process.exit(1);
});
