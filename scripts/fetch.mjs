// 경기도 부동산 거래내역: 국토교통부 실거래가 API에서 데이터를 받아 요약 파일을 만듭니다.
// 실행: SERVICE_KEY=발급받은키 node scripts/fetch.mjs
// GitHub Actions가 매일 새벽 자동으로 실행합니다.

import fs from 'node:fs/promises';
import path from 'node:path';

// 인증키: 포털에 보이는 "일반 인증키"를 그대로 넣으면 됩니다.
// 이미 %2B 같은 형태로 바뀐 키(Encoding 키)를 넣어도 여기서 원래 모양으로 되돌린 뒤 한 번만 변환합니다.
const KEY = (() => {
  const k = (process.env.SERVICE_KEY || '').trim();
  try { return /%[0-9A-Fa-f]{2}/.test(k) ? decodeURIComponent(k) : k; } catch { return k; }
})();
const MONTHS = Number(process.env.MONTHS_BACK || 60);   // 몇 달치를 모을지 (60 = 5년)
const REFRESH = 3;                                        // 최근 몇 달은 매번 다시 받을지 (늦은 신고·취소 반영)
const MAX_CALLS = Number(process.env.MAX_CALLS || 900);   // 한 번 실행에 API를 몇 번까지 부를지
const MOCK = process.env.MOCK === '1';                    // 테스트용 가짜 데이터 모드

const API = {
  sale: 'https://apis.data.go.kr/1613000/RTMSDataSvcAptTradeDev/getRTMSDataSvcAptTradeDev',
  rent: 'https://apis.data.go.kr/1613000/RTMSDataSvcAptRent/getRTMSDataSvcAptRent',
};

const regions = JSON.parse(await fs.readFile('data/regions.json', 'utf8'));

// ---------- 날짜 ----------
const nowKst = new Date(Date.now() + 9 * 3600e3);
const months = [];
for (let i = MONTHS - 1; i >= 0; i--) {
  const d = new Date(Date.UTC(nowKst.getUTCFullYear(), nowKst.getUTCMonth() - i, 1));
  months.push(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
}

// ---------- XML 읽기 (외부 라이브러리 없이) ----------
const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? m[1].trim() : '';
};
const items = xml => [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => m[1]);
const num = v => Number(String(v).replace(/[,\s]/g, '')) || 0;
const bucket = ar => (ar >= 55 && ar < 66 ? '59' : ar >= 80 && ar < 90 ? '84' : null);   // 전용 59㎡형, 84㎡형

// ---------- API 호출 ----------
let calls = 0;
async function getPage(kind, code, ym, page) {
  calls++;
  if (MOCK) return mockXml(kind, code, ym, page);
  const url = `${API[kind]}?serviceKey=${encodeURIComponent(KEY)}&LAWD_CD=${code}&DEAL_YMD=${ym}&pageNo=${page}&numOfRows=1000`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      return text;
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
}

function checkResult(xml) {
  const auth = tag(xml, 'returnAuthMsg') || tag(xml, 'errMsg');
  if (auth && auth !== 'NORMAL SERVICE') throw new Error(`API 오류: ${auth} (${tag(xml, 'returnReasonCode')})`);
  const code = tag(xml, 'resultCode');
  if (code && !['00', '000'].includes(code)) throw new Error(`API 오류 ${code}: ${tag(xml, 'resultMsg')}`);
}

async function fetchMonth(kind, code, ym) {
  const rows = [];
  let page = 1, total = 0;
  do {
    const xml = await getPage(kind, code, ym, page);
    checkResult(xml);
    total = num(tag(xml, 'totalCount'));
    for (const it of items(xml)) {
      const row = kind === 'sale' ? saleRow(it) : rentRow(it);
      if (bucket(row.ar)) rows.push(row);                 // 59㎡·84㎡ 근처만 보관 (용량 절약)
    }
    page++;
  } while ((page - 1) * 1000 < total && page < 20);
  return rows;
}

// 필요한 칸만 남깁니다.
function base(it) {
  return {
    a: tag(it, 'aptNm'), u: tag(it, 'umdNm'), b: num(tag(it, 'buildYear')),
    d: num(tag(it, 'dealDay')), ar: num(tag(it, 'excluUseAr')), f: num(tag(it, 'floor')),
  };
}
function saleRow(it) {
  const r = base(it);
  r.p = num(tag(it, 'dealAmount'));
  r.c = (tag(it, 'cdealType') || tag(it, 'cdealDay')) ? 1 : 0;   // 해제(취소)된 거래
  r.x = tag(it, 'dealingGbn').includes('직거래') ? 1 : 0;          // 직거래
  return r;
}
function rentRow(it) {
  const r = base(it);
  r.dep = num(tag(it, 'deposit'));
  r.mr = num(tag(it, 'monthlyRent'));
  r.t = tag(it, 'contractType');                                    // 신규 / 갱신
  return r;
}

// ---------- 1) 원본 데이터 모으기 ----------
const rawPath = (code, ym, kind) => path.join('data', 'raw', code, `${ym}-${kind}.json`);
const exists = async p => !!(await fs.stat(p).catch(() => null));

const jobs = [];
for (const ym of [...months].reverse()) {                  // 최근 달부터
  const fresh = months.indexOf(ym) >= months.length - REFRESH;
  for (const r of regions) for (const code of r.codes) for (const kind of ['sale', 'rent']) {
    if (fresh || !(await exists(rawPath(code, ym, kind)))) jobs.push({ r, code, ym, kind });
  }
}
let done = 0, firstError = '';
for (const j of jobs) {
  if (calls >= MAX_CALLS) break;
  try {
    const rows = await fetchMonth(j.kind, j.code, j.ym);
    const file = rawPath(j.code, j.ym, j.kind), text = JSON.stringify(rows);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const before = await fs.readFile(file, 'utf8').catch(() => '');
    if (before !== text) await fs.writeFile(file, text);  // 바뀐 게 있을 때만 저장
    done++;
  } catch (e) {
    firstError ||= `${j.r.name} ${j.ym} ${j.kind}: ${e.message}`;
    console.error('실패', j.r.name, j.ym, j.kind, e.message);
    if (/SERVICE_KEY|LIMITED_NUMBER|SERVICE_ACCESS_DENIED|DEADLINE/.test(e.message)) break;  // 키·한도 문제면 멈춤
  }
}
const left = jobs.length - done;
console.log(`API 호출 ${calls}회, 받은 달 ${done}개, 남은 달 ${left}개`);
if (firstError) console.log('첫 번째 오류:', firstError);
if (done === 0 && firstError) {                            // 하나도 못 받았으면 실패로 표시 (빨간 X)
  console.error('데이터를 하나도 받지 못했습니다. 가이드의 "막혔을 때 해결법"을 확인하세요.');
  process.exit(1);
}

// ---------- 2) 요약 만들기 ----------
// 시 → 동 → 단지 세 단계로 묶습니다.
//   data/summary/{시}.json          : 시 전체·동별 월별 흐름 + 시 전체 최근 거래
//   data/summary/{시}/{동번호}.json  : 그 동에 속한 단지별 월별 흐름 + 최근 거래
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
const newSer = () => ({ v: {}, dep: {} });
const pushVal = (ser, ym, v, dep) => { (ser.v[ym] ||= []).push(v); if (dep != null) (ser.dep[ym] ||= []).push(dep); };
const finish = ser => ({
  v: months.map(m => median(ser.v[m] || [])),
  n: months.map(m => (ser.v[m] || []).length),
  ...(Object.keys(ser.dep).length ? { dep: months.map(m => median(ser.dep[m] || [])) } : {}),
});
const finishAll = obj => Object.fromEntries(Object.entries(obj).map(([k, ser]) => [k, finish(ser)]));
const dateKey = t => t.ym + String(t.d).padStart(2, '0');
const recentRows = (all, key, name) => all.slice(-10).reverse().map(t => {
  let tag = t.c ? '취소' : t.x ? '직거래' : key.startsWith('sale') ? '중개' : (t.t || '');
  if (t.hi) tag = '신고가';
  return [`${t.ym.slice(2, 4)}.${t.ym.slice(4)}.${String(t.d).padStart(2, '0')}`, t.v, t.f, tag, t.dep ?? null, name ?? null];
});

const overview = { updated: nowKst.toISOString().slice(0, 10), months, regions: [] };
for (const r of regions) {
  const cx = new Map(), dongSer = {}, regionSer = {}, regionTrades = {};
  for (const code of r.codes) for (const ym of months) for (const kind of ['sale', 'rent']) {
    const p = rawPath(code, ym, kind);
    if (!(await exists(p))) continue;
    for (const row of JSON.parse(await fs.readFile(p, 'utf8'))) {
      const bk = bucket(row.ar); if (!bk || !row.a) continue;
      const ck = `${row.u}|${row.a}`;
      if (!cx.has(ck)) cx.set(ck, { name: row.a, dong: row.u, build: row.b, total: 0, ser: {}, trades: {} });
      const c = cx.get(ck); c.total++;
      const deal = kind === 'sale' ? 'sale' : row.mr > 0 ? 'rent' : 'jeonse';
      const key = `${deal}-${bk}`;
      const value = deal === 'sale' ? row.p : deal === 'rent' ? row.mr : row.dep;
      const dep = deal === 'rent' ? row.dep : null;
      const t = { ym, d: row.d, v: value, dep: dep ?? undefined, f: row.f, c: row.c, x: row.x, t: row.t, name: row.a };
      (c.trades[key] ||= []).push(t);
      (regionTrades[key] ||= []).push(t);
      if (row.c) continue;                                   // 취소 거래는 통계에서 뺌
      c.ser[key] ||= newSer(); pushVal(c.ser[key], ym, value, dep);
      dongSer[row.u] ||= {}; dongSer[row.u][key] ||= newSer(); pushVal(dongSer[row.u][key], ym, value, dep);
      regionSer[key] ||= newSer(); pushVal(regionSer[key], ym, value, dep);
    }
  }
  // 신고가 표시: 같은 단지·면적에서 직전 3년 최고가보다 높으면 신고가
  for (const c of cx.values()) for (const [key, all] of Object.entries(c.trades)) {
    all.sort((a, b) => dateKey(a).localeCompare(dateKey(b)));
    if (!key.startsWith('sale')) continue;
    let prior = [];
    for (const t of all) {
      const ymNum = Number(t.ym);
      prior = prior.filter(p => ymNum - Number(p.ym) <= 300);
      if (!t.c && prior.length >= 3 && t.v > Math.max(...prior.map(p => p.v))) t.hi = true;
      if (!t.c) prior.push(t);
    }
  }
  // 동 목록 (거래 많은 순이 아니라 가나다순)
  const dongNames = [...new Set([...cx.values()].map(c => c.dong))].sort((a, b) => a.localeCompare(b, 'ko'));
  await fs.rm(`data/summary/${r.id}`, { recursive: true, force: true });
  await fs.mkdir(`data/summary/${r.id}`, { recursive: true });
  const dongs = [];
  for (const [i, dong] of dongNames.entries()) {
    const list = [...cx.values()].filter(c => c.dong === dong && c.total >= 3).sort((a, b) => b.total - a.total).slice(0, 200);
    const complexes = list.map(c => ({
      name: c.name, build: c.build, total: c.total,
      deals: Object.fromEntries(Object.keys(c.trades).map(key => [key, { ...(c.ser[key] ? finish(c.ser[key]) : { v: months.map(() => null), n: months.map(() => 0) }), recent: recentRows(c.trades[key], key) }])),
    }));
    await fs.writeFile(`data/summary/${r.id}/${i}.json`, JSON.stringify({ dong, complexes }));
    dongs.push({ name: dong, file: i, total: list.reduce((s, c) => s + c.total, 0), complexes: complexes.length, series: finishAll(dongSer[dong] || {}) });
  }
  const recent = Object.fromEntries(Object.entries(regionTrades).map(([key, all]) => [key, recentRows(all.sort((a, b) => dateKey(a).localeCompare(dateKey(b))), key, null).map((row, k) => { row[5] = all.at(-1 - k).name; return row; })]));
  await fs.writeFile(`data/summary/${r.id}.json`, JSON.stringify({ id: r.id, name: r.name, updated: overview.updated, months, region: finishAll(regionSer), recent, dongs }));
  overview.regions.push({ id: r.id, name: r.name, series: Object.fromEntries(Object.entries(finishAll(regionSer)).filter(([k]) => k.endsWith('-84'))) });
  console.log(`${r.name}: 동 ${dongs.length}개, 단지 ${dongs.reduce((s, d) => s + d.complexes, 0)}개`);
}
// 목록에서 빠진 지역의 옛 요약 파일 정리
for (const f of await fs.readdir('data/summary').catch(() => [])) {
  const id = f.replace(/\.json$/, '');
  if (!regions.some(r => r.id === id)) await fs.rm(path.join('data/summary', f), { recursive: true, force: true });
}
overview.status = { calls, monthsLeft: left, firstError };
await fs.writeFile('data/overview.json', JSON.stringify(overview));
console.log('완료');

// ---------- 테스트용 가짜 응답 ----------
function mockXml(kind, code, ym, page) {
  let seed = [...(code + ym + kind)].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  const t = months.indexOf(ym) / 59, base = 30000 + (Number(code) % 97) * 600;
  const shape = 1 - 0.18 * Math.sin(Math.PI * Math.min(1, t * 1.6)) + 0.1 * t;
  const DONGS = { 41281: ['화정동', '행신동', '삼송동'], 41285: ['백석동', '마두동', '장항동'], 41287: ['대화동', '주엽동', '탄현동'], 41480: ['목동동', '야당동', '와동동'], 41570: ['장기동', '구래동', '풍무동'], 41360: ['다산동', '별내동', '호평동'], 41390: ['배곧동', '정왕동', '장곡동'], 41310: ['인창동', '갈매동', '수택동'], 41150: ['민락동', '신곡동', '용현동'] }[code] || ['가동', '나동', '다동'];
  const names = [[0, 'A'], [0, 'B'], [1, 'A'], [1, 'B'], [1, 'C'], [2, 'A']].map(([i, k]) => [DONGS[i], `${DONGS[i]} 예시${k}단지`]);
  const lastDay = ym === months.at(-1) ? Math.max(1, nowKst.getUTCDate() - 1) : 28;
  const n = page > 1 ? 0 : 20 + Math.floor(rnd() * 25);
  let body = '';
  for (let i = 0; i < n; i++) {
    const [u, a] = names[Math.floor(rnd() * names.length)];
    const ar = rnd() < 0.5 ? 59.97 : 84.93, f = 1 + Math.floor(rnd() * 20), d = 1 + Math.floor(rnd() * lastDay);
    const price = Math.round(base * shape * (ar < 70 ? 0.78 : 1) * (1 + (rnd() - 0.5) * 0.08));
    const common = `<aptNm>${a}</aptNm><umdNm>${u}</umdNm><buildYear>1995</buildYear><dealYear>${ym.slice(0, 4)}</dealYear><dealMonth>${Number(ym.slice(4))}</dealMonth><dealDay>${d}</dealDay><excluUseAr>${ar}</excluUseAr><floor>${f}</floor>`;
    if (kind === 'sale') body += `<item>${common}<dealAmount>${price.toLocaleString('en-US')}</dealAmount><cdealType>${rnd() < 0.04 ? 'O' : ''}</cdealType><dealingGbn>${rnd() < 0.1 ? '직거래' : '중개거래'}</dealingGbn></item>`;
    else {
      const monthly = rnd() < 0.45;
      const dep = monthly ? 5000 : Math.round(price * 0.58);
      const mr = monthly ? Math.round(price * 0.0021) : 0;
      body += `<item>${common}<deposit>${dep.toLocaleString('en-US')}</deposit><monthlyRent>${mr}</monthlyRent><contractType>${rnd() < 0.6 ? '신규' : '갱신'}</contractType></item>`;
    }
  }
  return `<response><header><resultCode>000</resultCode><resultMsg>OK</resultMsg></header><body><items>${body}</items><numOfRows>1000</numOfRows><pageNo>${page}</pageNo><totalCount>${n}</totalCount></body></response>`;
}
