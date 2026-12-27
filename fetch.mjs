// 경기도 부동산 거래내역: 실거래가(국토교통부)·청약 일정(청약홈)·은행 금리(금융감독원)를 받아 요약 파일을 만듭니다.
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
const MAX_CALLS = Number(process.env.MAX_CALLS || 1200);   // 한 번 실행에 API를 몇 번까지 부를지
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
// 전용면적 묶음: 시·구·동 화면에서 씁니다. 단지 화면은 묶지 않고 실제 면적(59, 74, 84, 101…)을 그대로 씁니다.
const BANDS = [['39', 40], ['49', 55], ['59', 66], ['74', 80], ['84', 90], ['101', 110], ['114', 130], ['135', Infinity]];
const bandOf = ar => BANDS.find(([, max]) => ar < max)[0];
const PY = 3.3058;                                        // 1평 = 3.3058㎡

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
      if (row.ar > 0 && row.a) rows.push(row);            // 모든 면적을 보관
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
const rawPath = (code, ym, kind) => path.join('data', 'raw-all', code, `${ym}-${kind}.json`);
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

await fs.rm('data/raw', { recursive: true, force: true });   // 예전 버전(59·84㎡만 모은 파일) 정리

// ---------- 2) 요약 만들기 ----------
// 시 → 구 → 동 → 단지로 묶습니다.
//   data/summary/{시}.json          : 시·구 월별 흐름, 동 목록과 동별 비교 숫자, 시 전체 최근 거래
//   data/summary/{시}/{동번호}.json  : 그 동의 월별 흐름, 단지별·면적별 월별 흐름과 최근 거래
// 월별 흐름은 거래가 있는 달만 [달 번호, 중위값, 건수, 보증금 중위값]으로 적어 용량을 줄입니다.
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const round1 = v => v == null ? null : Math.round(v * 10) / 10;
const add = (box, key, i, v, dep) => { const m = ((box[key] ||= {})[i] ||= { v: [], d: [] }); m.v.push(v); if (dep != null) m.d.push(dep); };
const pack = box => Object.fromEntries(Object.entries(box).map(([k, ser]) => [k, Object.entries(ser).map(([i, m]) => {
  const row = [Number(i), round1(median(m.v)), m.v.length]; if (m.d.length) row.push(Math.round(median(m.d))); return row;
}).sort((a, b) => a[0] - b[0])]));
const dateKey = t => t.ym + String(t.d).padStart(2, '0');
const byDate = (a, b) => dateKey(a).localeCompare(dateKey(b));
const recentRows = (all, key, n = 10) => all.slice(-n).reverse().map(t => [
  `${t.ym.slice(2, 4)}.${t.ym.slice(4)}.${String(t.d).padStart(2, '0')}`, t.v, t.f,
  t.hi ? '신고가' : t.c ? '취소' : t.x ? '직거래' : key.startsWith('sale') ? '중개' : (t.t || ''), t.dep ?? null, Math.floor(t.ar), t.name]);
const pct = (a, b) => (a && b ? Math.round((a / b - 1) * 1000) / 10 : null);
const L = months.length;

const overview = { updated: nowKst.toISOString().slice(0, 10), months, regions: [] };
if (MOCK) overview.mock = true;
for (const r of regions) {
  const cx = new Map(), dongs = new Map(), city = {}, gus = {}, guTrades = {}, cityTrades = {};
  for (const code of r.codes) for (const [mi, ym] of months.entries()) for (const kind of ['sale', 'rent']) {
    const text = await fs.readFile(rawPath(code, ym, kind), 'utf8').catch(() => null);
    if (!text) continue;
    const gu = r.gu?.[code] || null;
    for (const row of JSON.parse(text)) {
      const dk = `${code}|${row.u}`, ck = `${dk}|${row.a}`, type = String(Math.floor(row.ar)), band = bandOf(row.ar);
      if (!dongs.has(dk)) dongs.set(dk, { name: row.u, gu, ser: {}, trades: {}, pp: [[], []], n12: 0, list: [] });
      const D = dongs.get(dk);
      if (!cx.has(ck)) { const c = { name: row.a, build: row.b, total: 0, ser: {}, trades: {} }; cx.set(ck, c); D.list.push(c); }
      const c = cx.get(ck); c.total++;
      const deal = kind === 'sale' ? 'sale' : row.mr > 0 ? 'rent' : 'jeonse';
      const value = deal === 'sale' ? row.p : deal === 'rent' ? row.mr : row.dep, dep = deal === 'rent' ? row.dep : null;
      const t = { ym, d: row.d, v: value, dep, f: row.f, c: row.c, x: row.x, t: row.t, ar: row.ar, name: row.a };
      (c.trades[`${deal}-${type}`] ||= []).push(t);
      for (const box of [D.trades, cityTrades, ...(gu ? [guTrades[gu] ||= {}] : [])]) for (const k of [`${deal}-${band}`, `${deal}-all`]) (box[k] ||= []).push(t);
      if (row.c) continue;                                 // 취소 거래는 통계에서 뺌
      add(c.ser, `${deal}-${type}`, mi, value, dep);
      // 면적을 섞은 'all'은 큰 집·작은 집이 섞여도 비교되도록 전용 3.3㎡당 값으로 저장 (월세는 월세 그대로)
      const per = deal === 'rent' ? value : value / row.ar * PY;
      for (const box of [D.ser, city, ...(gu ? [gus[gu] ||= {}] : [])]) { add(box, `${deal}-${band}`, mi, value, dep); add(box, `${deal}-all`, mi, per, dep); }
      if (deal === 'sale') { if (mi >= L - 12) { D.pp[1].push(per); D.n12++; } else if (mi >= L - 24) D.pp[0].push(per); }
    }
  }
  // 신고가: 같은 단지·면적에서 직전 3년 최고가보다 높은 거래
  for (const c of cx.values()) for (const [key, all] of Object.entries(c.trades)) {
    all.sort(byDate);
    if (!key.startsWith('sale')) continue;
    let prior = [];
    for (const t of all) {
      prior = prior.filter(p => Number(t.ym) - Number(p.ym) <= 300);
      if (!t.c && prior.length >= 3 && t.v > Math.max(...prior.map(p => p.v))) t.hi = true;
      if (!t.c) prior.push(t);
    }
  }
  await fs.rm(`data/summary/${r.id}`, { recursive: true, force: true });
  await fs.mkdir(`data/summary/${r.id}`, { recursive: true });
  const sorted = [...dongs.values()].sort((a, b) => (a.gu || '').localeCompare(b.gu || '', 'ko') || a.name.localeCompare(b.name, 'ko'));
  const recentOf = box => Object.fromEntries(Object.entries(box).map(([k, all]) => [k, recentRows(all.sort(byDate), k)]));
  const list = [];
  for (const [i, D] of sorted.entries()) {
    const complexes = D.list.filter(c => c.total >= 3).sort((a, b) => b.total - a.total).slice(0, 200)
      .map(c => ({ name: c.name, build: c.build, total: c.total, ser: pack(c.ser), recent: Object.fromEntries(Object.entries(c.trades).map(([k, all]) => [k, recentRows(all, k)])) }));
    await fs.writeFile(`data/summary/${r.id}/${i}.json`, JSON.stringify({ dong: D.name, gu: D.gu, ser: pack(D.ser), recent: recentOf(D.trades), complexes }));
    const pp = round1(median(D.pp[1]));
    list.push({ name: D.name, gu: D.gu, file: i, complexes: complexes.length, n12: D.n12, pp: pp && Math.round(pp), y: D.pp[0].length >= 5 && D.pp[1].length >= 5 ? pct(median(D.pp[1]), median(D.pp[0])) : null });
  }
  await fs.writeFile(`data/summary/${r.id}.json`, JSON.stringify({ id: r.id, name: r.name, months, ser: pack(city), gus: Object.fromEntries(Object.entries(gus).map(([g, box]) => [g, pack(box)])), recent: recentOf(cityTrades), guRecent: Object.fromEntries(Object.entries(guTrades).map(([g, box]) => [g, recentOf(box)])), dongs: list }));
  overview.regions.push({ id: r.id, name: r.name, ser: pack(city) });
  console.log(`${r.name}: 동 ${list.length}개, 단지 ${list.reduce((s, d) => s + d.complexes, 0)}개`);
}
for (const f of await fs.readdir('data/summary').catch(() => [])) {   // 목록에서 빠진 지역 정리
  if (!regions.some(r => r.id === f.replace(/\.json$/, ''))) await fs.rm(path.join('data/summary', f), { recursive: true, force: true });
}

// ---------- 3) 청약 일정 (한국부동산원 청약홈 API) ----------
// 실패해도 실거래가는 그대로 저장되고, 청약은 마지막으로 받은 내용을 유지합니다.
const readJSON = async p => JSON.parse(await fs.readFile(p, 'utf8').catch(() => 'null'));
const ymd = v => { const s = String(v || '').replace(/\D/g, ''); return s.length >= 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null; };
function subArea(addr, name) {                             // 7개 시와 인천 검단만
  const c = regions.find(r => addr.includes(r.name));
  if (c && addr.includes('경기')) return c.name;
  return addr.includes('인천') && /검단/.test(addr + name) ? '인천 검단' : null;
}
async function applyhome(op, params) {
  const q = new URLSearchParams({ page: '1', perPage: '500', ...params });
  const res = await fetch(`https://api.odcloud.kr/api/ApplyhomeInfoDetailSvc/v1/${op}?${q}&serviceKey=${encodeURIComponent(KEY)}`, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} (청약홈 API 활용신청을 했는지 확인하세요)`);
  return (await res.json()).data || [];
}
async function updateSubs() {
  const since = new Date(nowKst.getTime() - 75 * 86400e3).toISOString().slice(0, 10);
  const sets = [['getAPTLttotPblancDetail', 'getAPTLttotPblancMdl', '민영', since], ['getRemndrLttotPblancDetail', 'getRemndrLttotPblancMdl', '무순위·잔여', since], ['getOPTLttotPblancDetail', 'getOPTLttotPblancMdl', '임의공급', since.replace(/-/g, '')]];
  const list = [];
  for (const [op, mdl, kind, from] of sets) for (const x of await applyhome(op, { 'cond[RCRIT_PBLANC_DE::GTE]': from })) {
    const area = subArea(x.HSSPLY_ADRES || '', x.HOUSE_NM || ''); if (!area) continue;
    // 공공분양 제외: 국민주택(03), 공공주택 특별법 적용, 임대, 사업주체가 공사인 곳
    if (kind === '민영' && (x.HOUSE_DTL_SECD !== '01' || x.RENT_SECD === '1' || x.PUBLIC_HOUSE_SPCLW_APPLC_AT === 'Y')) continue;
    if (/토지주택공사|주택도시공사|도시공사|도시개발공사/.test(x.BSNS_MBY_NM || '')) continue;
    const types = await applyhome(mdl, { 'cond[HOUSE_MANAGE_NO::EQ]': x.HOUSE_MANAGE_NO, 'cond[PBLANC_NO::EQ]': x.PBLANC_NO }).catch(() => []);
    const prices = types.filter(t => t.PBLANC_NO === x.PBLANC_NO).map(t => num(t.LTTOT_TOP_AMOUNT)).filter(Boolean);
    const areas = [...new Set(types.filter(t => t.PBLANC_NO === x.PBLANC_NO).map(t => Math.floor(parseFloat(t.HOUSE_TY))).filter(Boolean))].sort((a, b) => a - b);
    const span = (a, b) => { const s = ymd(a), e = ymd(b) || s; return s ? [s, e] : undefined; };
    const start = ymd(x.RCEPT_BGNDE || x.SUBSCRPT_RCEPT_BGNDE || x.GNRL_RCEPT_BGNDE), end = ymd(x.RCEPT_ENDDE || x.SUBSCRPT_RCEPT_ENDDE || x.GNRL_RCEPT_ENDDE) || start;
    if (!start) continue;
    const mv = String(x.MVN_PREARNGE_YM || '').replace(/\D/g, '');
    list.push({ id: x.PBLANC_NO, name: x.HOUSE_NM, area, addr: x.HSSPLY_ADRES, kind, units: num(x.TOT_SUPLY_HSHLDCO),
      sizes: areas.length ? (areas.length > 1 ? `${areas[0]}~${areas.at(-1)}㎡` : `${areas[0]}㎡`) : undefined,
      min: prices.length ? Math.min(...prices) : undefined, max: prices.length ? Math.max(...prices) : undefined,
      special: span(x.SPSPLY_RCEPT_BGNDE, x.SPSPLY_RCEPT_ENDDE), rank1: span(x.GNRL_RNK1_CRSPAREA_RCPTDE, x.GNRL_RNK1_ETC_AREA_ENDDE || x.GNRL_RNK1_CRSPAREA_ENDDE), rank2: span(x.GNRL_RNK2_CRSPAREA_RCPTDE, x.GNRL_RNK2_ETC_AREA_ENDDE || x.GNRL_RNK2_CRSPAREA_ENDDE),
      start, end, win: ymd(x.PRZWNER_PRESNATN_DE) || undefined, contract: span(x.CNTRCT_CNCLS_BGNDE, x.CNTRCT_CNCLS_ENDDE),
      move: mv.length >= 6 ? `${mv.slice(0, 4)}-${mv.slice(4, 6)}` : undefined, url: x.PBLANC_URL || 'https://www.applyhome.co.kr' });
  }
  list.sort((a, b) => a.start.localeCompare(b.start));
  await fs.writeFile('data/subs.json', JSON.stringify({ updated: overview.updated, source: '한국부동산원 청약홈', list }, null, 1));
  return list.length;
}

// ---------- 4) 은행 금리 (금융감독원 금융상품한눈에 API, 인증키가 있을 때만) ----------
const BANKS = [[/국민은행/, 'KB국민은행'], [/신한은행/, '신한은행'], [/하나은행/, '하나은행'], [/우리은행/, '우리은행'], [/농협은행/, 'NH농협은행'], [/중소기업은행|기업은행/, 'IBK기업은행'], [/카카오뱅크/, '카카오뱅크'], [/케이뱅크/, '케이뱅크'], [/토스뱅크/, '토스뱅크']];
async function updateRates() {
  const auth = (process.env.FINLIFE_KEY || '').trim(), base = [], opts = [];
  for (let page = 1, max = 1; page <= max && page < 20; page++) {
    const res = await fetch(`https://finlife.fss.or.kr/finlifeapi/mortgageLoanProductsSearch.json?auth=${encodeURIComponent(auth)}&topFinGrpNo=020000&pageNo=${page}`, { signal: AbortSignal.timeout(30000) });
    const { result } = await res.json();
    if (result.err_cd !== '000') throw new Error(`${result.err_cd} ${result.err_msg}`);
    max = Number(result.max_page_no) || 1; base.push(...result.baseList); opts.push(...result.optionList);
  }
  const cur = await readJSON('data/rates.json'), found = [];
  for (const [re, bank] of BANKS) for (const type of ['F', 'C']) {   // 은행·금리유형마다 한 상품: 지금 쓰는 상품이 있으면 그대로, 없으면 최저금리 상품
    const cand = base.filter(b => re.test(b.kor_co_nm)).flatMap(b => opts.filter(o => o.fin_co_no === b.fin_co_no && o.fin_prdt_cd === b.fin_prdt_cd && o.mrtg_type === 'A' && o.rpay_type === 'D' && o.lend_rate_type === type && Number(o.lend_rate_min) > 0)
      .map(o => ({ bank, name: b.fin_prdt_nm.trim(), type, min: Number(o.lend_rate_min), max: Number(o.lend_rate_max), avg: Number(o.lend_rate_avg) || null })));
    const keep = cur.products.find(p => p.bank === bank && p.type === type);
    const pick = cand.find(c => keep && c.name.replace(/\s/g, '') === keep.name.replace(/\s/g, '')) || cand.sort((a, b) => a.min - b.min)[0];
    if (pick) found.push(pick);
  }
  if (found.length < 6) throw new Error('받은 상품 수가 너무 적음');
  await fs.writeFile('data/rates.json', JSON.stringify({ ...cur, updated: overview.updated, products: found }, null, 1));
  return found.length;
}
if (!MOCK) {
  try { console.log(`청약 일정 ${await updateSubs()}건`); } catch (e) { overview.subsError = e.message; console.log('청약 일정은 건너뜀:', e.message); }
  if (process.env.FINLIFE_KEY) try { console.log(`은행 금리 ${await updateRates()}개`); } catch (e) { console.log('은행 금리는 건너뜀:', e.message); }
}

overview.status = { calls, monthsLeft: left, firstError };
await fs.writeFile('data/overview.json', JSON.stringify(overview));
console.log('완료');

// ---------- 테스트용 가짜 응답 ----------
function mockXml(kind, code, ym, page) {
  let seed = [...(code + ym + kind)].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
  const rnd = () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const DONGS = { 41281: ['행신동', '화정동', '삼송동', '원흥동'], 41285: ['마두동', '백석동', '장항동', '식사동'], 41287: ['대화동', '주엽동', '탄현동', '덕이동'], 41480: ['동패동', '목동동', '야당동', '문산읍 선유리'], 41570: ['풍무동', '고촌읍 신곡리', '장기동', '구래동'], 41360: ['다산동', '별내동', '호평동', '진접읍 장현리'], 41390: ['배곧동', '장현동', '은행동', '정왕동'], 41310: ['인창동', '갈매동', '수택동', '토평동'], 41150: ['민락동', '의정부동', '신곡동', '호원동'] }[code] || ['가동', '나동'];
  const TYPES = [[39.6, .1], [49.94, .1], [59.97, .28], [74.91, .1], [84.93, .28], [101.94, .06], [114.8, .05], [134.88, .03]];
  const t = months.indexOf(ym) / 59, lvl = 430 + (Number(code) % 97) * 4;       // 전용 1㎡당 만원
  const shape = 1 - 0.16 * Math.sin(Math.PI * Math.min(1, t * 1.6)) + 0.12 * t;
  const lastDay = ym === months.at(-1) ? Math.max(1, nowKst.getUTCDate() - 1) : 28;
  const n = page > 1 ? 0 : Math.round((90 + rnd() * 70) * (months.at(-1) === ym ? 0.35 : months.at(-2) === ym ? 0.7 : 1));
  let body = '';
  for (let i = 0; i < n; i++) {
    const di = Math.floor(rnd() * DONGS.length), k = Math.floor(rnd() * 5), u = DONGS[di];
    let q = rnd(), ti = 0; while (ti < TYPES.length - 1 && (q -= TYPES[ti][1]) > 0) ti++;
    const ar = TYPES[ti][0], f = 1 + Math.floor(rnd() * 20), d = 1 + Math.floor(rnd() * lastDay);
    const price = Math.round(lvl * shape * (1.12 - di * 0.09 + t * (0.05 - di * 0.03)) * (0.92 + k * 0.05) * (ar > 95 ? 0.86 : ar < 45 ? 1.06 : 1) * ar * (1 + (rnd() - 0.5) * 0.07) / 50) * 50;
    const common = `<aptNm>예시${'ABCDE'[k]}단지</aptNm><umdNm>${u}</umdNm><buildYear>${1994 + k * 6}</buildYear><dealDay>${d}</dealDay><excluUseAr>${ar}</excluUseAr><floor>${f}</floor>`;
    if (kind === 'sale') body += `<item>${common}<dealAmount>${price.toLocaleString('en-US')}</dealAmount><cdealType>${rnd() < 0.04 ? 'O' : ''}</cdealType><dealingGbn>${rnd() < 0.1 ? '직거래' : '중개거래'}</dealingGbn></item>`;
    else {
      const monthly = rnd() < 0.42, je = Math.round(price * (0.6 + di * 0.03) / 100) * 100, dep = monthly ? (rnd() < 0.5 ? 3000 : 5000) : je;
      body += `<item>${common}<deposit>${dep.toLocaleString('en-US')}</deposit><monthlyRent>${monthly ? Math.round((je - dep) * 0.052 / 12) : 0}</monthlyRent><contractType>${rnd() < 0.6 ? '신규' : '갱신'}</contractType></item>`;
    }
  }
  return `<response><header><resultCode>000</resultCode><resultMsg>OK</resultMsg></header><body><items>${body}</items><numOfRows>1000</numOfRows><pageNo>${page}</pageNo><totalCount>${n}</totalCount></body></response>`;
}
