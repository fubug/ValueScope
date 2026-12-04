#!/usr/bin/env node
/**
 * 规则引擎回归测试。
 *
 * 背景：rules.ts 2029 行、validate.mjs 868 行，此前零测试。规则是全部判定的唯一来源，
 * 一次看似局部的改动可能静默改变全池结论——2026-12 修隐含回报盲区时，
 * 如果没有测试，根本无法确认「只动了医疗和港股互联网两只」这件事。
 *
 * 用法：node --no-warnings --experimental-strip-types scripts/test-rules.mjs
 * 依赖：node:test（Node 22 内置），无第三方依赖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  impliedReturn,
  impliedReturnCheck,
  requiredReturnFor,
  entryAssessment,
  etfVerdict,
  etfScorecard,
  cycleGuard,
  marginOfSafety,
  distanceToBuy,
  threeLayer,
  IR_GATE_MODE,
  ETF_REQUIRED_RETURN,
} from '../src/lib/rules.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const etfsFile = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/etfs.json'), 'utf8'));
const stocksFile = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/stocks.json'), 'utf8'));

const rf = etfsFile.meta.riskFree?.value ?? null;
const idx = (id) => etfsFile.indices.find((i) => i.id === id);

/* ───────────── 隐含回报公式 ───────────── */

test('impliedReturn 走严格 Gordon 口径 (ROE−g)/PB+g，不是宽松的 ROE/PB+g', () => {
  // 医疗：ROE 12.19 / PB 3.36。严格口径 5.74%，宽松口径 6.63%
  const strict = impliedReturn(12.19, 3.36);
  assert.ok(Math.abs(strict - 5.74) < 0.01, `严格 IR 应为 5.74，实得 ${strict}`);
  assert.ok(strict < 12.19 / 3.36 + 3 - 0.5, '严格口径必须低于宽松口径');
});

test('impliedReturn 对无效 PB 返回 null，不返回 0 或 Infinity', () => {
  assert.equal(impliedReturn(10, 0), null);
  assert.equal(impliedReturn(10, -1), null);
});

/* ───────────── 利率分档门槛 ───────────── */

test('requiredReturnFor 随无风险利率分档，低利率下不再死守 8%', () => {
  assert.equal(requiredReturnFor(1.6), 7, '1.6% 利率应落到 7% 档');
  assert.equal(requiredReturnFor(1.99), 7);
  assert.equal(requiredReturnFor(2.5), 7.5, '2.5% 利率应落到 7.5% 档');
  assert.equal(requiredReturnFor(3.5), ETF_REQUIRED_RETURN, '3.5% 利率回到 8%');
  assert.equal(requiredReturnFor(null), ETF_REQUIRED_RETURN, '未知利率退回 8%，不改变旧行为');
  assert.equal(requiredReturnFor(0), ETF_REQUIRED_RETURN, '0 不是有效利率');
});

test('低利率下 8% 门槛意味着极端 ERP——这正是分档的理由', () => {
  const erpAt8 = ETF_REQUIRED_RETURN - 1.6;
  assert.ok(erpAt8 > 6, `1.6% 利率下 8% 门槛 = ${erpAt8}pct ERP，属历史极端`);
  assert.ok(requiredReturnFor(1.6) - 1.6 < erpAt8, '分档后 ERP 要求应下降');
});

/* ───────────── 盲区回归：非周期指数也必须过隐含回报校验 ───────────── */

test('中证医疗（非周期）必须拿到隐含回报校验——这是 2026-12 修复的盲区', () => {
  const m = idx('csi-medical');
  const ir = impliedReturnCheck(m, rf);
  assert.ok(ir, '非周期指数此前因 cycleGuard early return 完全跳过校验');
  assert.equal(ir.verdict, 'fail', '医疗 IR 5.74% 必须判不达标');
  assert.ok(Math.abs(ir.value - 5.74) < 0.01);
  // 修复前的行为：cycleGuard 对非周期直接返回 none
  const cg = cycleGuard(m);
  assert.equal(cg.normalized, null, '周期守卫仍不覆盖非周期——所以才需要独立函数');
});

test('entryAssessment 对非周期指数也要填充 ir 字段', () => {
  const ea = entryAssessment(idx('csi-medical'), rf);
  assert.ok(ea.ir, 'entryAssessment 必须携带 ir');
  assert.equal(ea.ir.verdict, 'fail');
});

test('全池每个有 ROE/PB 的非商品指数都必须拿到 IR 校验', () => {
  const skipped = [];
  for (const i of etfsFile.indices) {
    if (i.assetClass === 'commodity') continue;
    if (i.roe == null || i.pb == null || !(i.pb > 0)) continue;
    if (!impliedReturnCheck(i, rf)) skipped.push(i.id);
  }
  assert.deepEqual(skipped, [], `这些指数被漏掉了：${skipped.join('、')}`);
});

test('商品型资产不做 IR 校验（黄金没有盈利与净资产）', () => {
  const gold = etfsFile.indices.find((i) => i.assetClass === 'commodity');
  if (gold) assert.equal(impliedReturnCheck(gold, rf), null);
});

/* ───────────── advisory 模式不得静默改档 ───────────── */

test('默认 advisory 模式只提示不改档——档位必须与旧行为一致', () => {
  assert.equal(IR_GATE_MODE, 'advisory', '默认必须是 advisory，否则会静默改变用户决策');
  // 医疗分位读数便宜，advisory 下仍为 cheap
  const ea = entryAssessment(idx('csi-medical'), rf);
  assert.equal(ea.grade, 'cheap', 'advisory 不得压档');
  assert.ok(
    ea.notes.some((n) => n.includes('隐含回报未达门槛')),
    '但必须写入警示',
  );
});

test('advisory 下 ETF 判定分布不应因 IR 校验而改变', () => {
  const score = etfScorecard(etfsFile.etfs, etfsFile.indices, etfsFile.meta.snapshot, rf);
  const total = Object.values(score.count).reduce((a, b) => a + b, 0);
  assert.equal(total, etfsFile.etfs.length, '分布总数必须等于 ETF 总数');
  assert.equal(score.count.buy, 2, 'buy 数应保持 2（医疗 + 港股互联网），IR 校验不压档');
});

test('enforce 模式的影响面必须限定在 IR 不达标的 cheap 指数', () => {
  const ORDER = ['cheap', 'fair', 'expensive'];
  const affected = [];
  for (const i of etfsFile.indices) {
    const ea = entryAssessment(i, rf);
    if (!ea.ir || ea.grade === 'unclear') continue;
    const cap =
      ea.ir.value < ea.ir.threshold - 1.5
        ? 'expensive'
        : ea.ir.value < ea.ir.threshold
          ? 'fair'
          : 'cheap';
    if (ORDER.indexOf(ea.grade) < ORDER.indexOf(cap)) affected.push(i.id);
  }
  // 若哪天这个列表变长，说明 enforce 的影响面扩大了，需要重新评估
  assert.ok(
    affected.length <= 2,
    `enforce 会改动 ${affected.length} 个指数：${affected.join('、')}——影响面扩大需重新评估`,
  );
});

/* ───────────── 周期守卫仍需独立生效 ───────────── */

test('周期守卫对强周期指数仍返回正常化评估块', () => {
  const ship = idx('csi-logistics');
  const cg = cycleGuard(ship);
  assert.ok(cg.normalized, '强周期指数必须走 cycleGuard 的 PB-ROE 反推');
  // 正常化与否取决于「当期 ROE 是否高出正常化中枢 35%」，不是无条件替换
  const roeNow = ship.roe;
  const roeNorm = ship.cyclical?.normalizedRoe;
  const expectNorm = roeNorm != null && roeNow > roeNorm * 1.35;
  assert.equal(cg.normalized.roeSource, expectNorm ? '正常化' : '当期');
});

test('当期 ROE 高出正常化中枢 35% 时必须换正常化（构造用例验证规则本身）', () => {
  // 航运式情景：当期 ROE 11.6%、正常化 7% → 必须用正常化，否则把周期红利当永久盈利
  const fake = {
    ...idx('csi-logistics'),
    roe: 11.6,
    pb: 1.21,
    cyclical: { level: 'strong', driver: 'BDI', normalizedRoe: 7 },
  };
  const ir = impliedReturnCheck(fake, rf);
  assert.equal(ir.roeSource, '正常化', '周期顶部盈利必须被折算');
  // 用正常化 7% 算：3 + (7−3)/1.21 = 6.31%；若误用当期 11.6% 会得 10.1% 并判「很便宜」
  assert.ok(Math.abs(ir.value - 6.31) < 0.01, `应为 6.31，实得 ${ir.value}`);
  assert.equal(ir.verdict, 'fail');
});

test('周期指数的 IR 取正常化 ROE，与非周期取当期 ROE 区分', () => {
  const ship = idx('csi-logistics');
  const ir = impliedReturnCheck(ship, rf);
  const roeNow = ship.roe;
  const roeNorm = ship.cyclical?.normalizedRoe;
  const expectNorm = roeNorm != null && roeNow > roeNorm * 1.35;
  assert.equal(ir.roeSource, expectNorm ? '正常化' : '当期');
});

/* ───────────── 个股侧 ───────────── */

test('观察池个股全部未触发买入——这是结论不是漏项', () => {
  const rfS = stocksFile.meta.riskFree.value;
  const buys = stocksFile.stocks.filter((s) => threeLayer(s, rfS).every((l) => l.state === 'pass'));
  assert.equal(buys.length, 0, '当前无个股三层全过；若出现需人工复核');
});

test('个股价格新鲜度：全部 priceDate 在 5 天内', () => {
  const today = new Date();
  const stale = stocksFile.stocks.filter((s) => {
    const d = s.priceDate || s.priceAsOf;
    if (!d) return true;
    return Math.floor((today - new Date(d)) / 86400000) > 5;
  });
  assert.deepEqual(
    stale.map((s) => s.ticker),
    [],
    '有个股价格过期，说明推送可能失败',
  );
});

test('distanceToBuy 与 marginOfSafety 口径自洽', () => {
  for (const s of stocksFile.stocks) {
    const mos = marginOfSafety(s);
    const gap = distanceToBuy(s);
    if (mos == null || gap == null) continue;
    assert.ok(gap >= -1, `${s.ticker} 距买价不应小于 -100%`);
    assert.ok(mos <= 1, `${s.ticker} 安全边际不应超过 100%`);
  }
});

/* ───────────── 元数据一致性 ───────────── */

test('meta.snapshot 必须与条目最新日期一致', () => {
  for (const [name, file, arr] of [
    ['stocks', stocksFile, stocksFile.stocks],
    ['etfs', etfsFile, etfsFile.etfs],
  ]) {
    const ds = arr.map((x) => x.priceDate || x.priceAsOf).filter(Boolean).sort();
    const newest = ds[ds.length - 1];
    assert.equal(file.meta.snapshot, newest, `${name}.json 元数据滞后`);
  }
});

test('每只 ETF 的价格日期与净值日期必须同步（跨日溢价不是套利成本）', () => {
  const mismatched = etfsFile.etfs.filter(
    (e) => e.nav != null && e.navAsOf && (e.priceDate || e.priceAsOf) !== e.navAsOf,
  );
  assert.deepEqual(
    mismatched.map((e) => e.code),
    [],
    '价格与净值日期不同步，price/nav 算出的溢价含跨日波动',
  );
});

test('美股 QDII 溢价必须同口径记 0（IOPV 为 T-1 估值，不可直接比）', () => {
  const US_QDII = ['161125', '513500', '513100', '161130'];
  for (const code of US_QDII) {
    const e = etfsFile.etfs.find((x) => x.code === code);
    if (!e) continue;
    assert.equal(e.premium, 0, `${code} 美股 QDII 溢价应同口径记 0`);
    assert.ok(
      e.premiumNote.includes('T-1') || e.premiumNote.includes('时差'),
      `${code} 必须说明口径限制`,
    );
  }
});

test('etfVerdict 对每只 ETF 都给出合法动作', () => {
  const LEGAL = new Set(['buy', 'switch', 'wait', 'skip', 'avoid', 'probe']);
  for (const e of etfsFile.etfs) {
    const v = etfVerdict(e, idx(e.indexId), etfsFile.etfs, etfsFile.meta.snapshot, rf);
    assert.ok(LEGAL.has(v.action), `${e.code} 动作非法：${v.action}`);
    assert.ok(v.sentence && v.sentence.length > 5, `${e.code} 缺少结论句`);
  }
});
