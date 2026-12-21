/* ═══ 시즌 상품 관리 (2026-12-17 사용자 요청 — 상품팀·컨텐츠마케터 회의 결과) ═══
   재진행·업데이트 상품을 계절별로 보고, 광고를 몇 번 켜 봤는지·꺼진 날·작년 광고 효율·작년 vs 올해 판매·올해 업데이트 추천 시점을 상품 한 줄로.
   간절기·시즌 초에 한 번 켰다가 약해서 꺼진 상품은 시즌 중에 '한 번 더 켜 볼 상품'으로 올린다 (기회 2번).
   재료 (전부 주 단위 — 월요일 시작, 2024-12-30 주 = 0번):
     · meta-ads seasonhist  = 세트 × 주 지출·클릭 7일 구매·전환값 + 지금 켜진 세트 + 꺼진 날짜
     · cafe24-perf weeksales = 상품 × 주 판매 수량 (금액 없음)  · cafe24-perf products = 지금 파는 상품(등록일·썸네일)
     · cafe24-perf prodcats  = 쇼핑몰 메뉴의 옷 분류 — 대분류 5개(OUTER·ONE-PIECE·TOP·BOTTOM·ACC)와 그 중분류, 상품별 분류 (2026-12-18)
     · client-log shared_state 'season_tags' { items: { 상품번호: { s:[계절], k:'re'|'new', d:'YYYY-MM-DD', st:'go'|'no'|'prep'(처리 표시), rd:다시 켤 날짜, m:메모, by·at:표시·날짜를 바꾼 사람·시각 } },
       links: { 광고 이름 키: 상품번호 | -1(상품 없는 광고 — 메인·장바구니 등) } } — 팀이 같이 고친다
   작년 = 52~103주 전, 올해 = 최근 52주 (같은 주끼리 나란히). 작년 i번째 주는 '앞으로 i+1주 뒤'의 예고편으로도 쓴다(52주 주기).
   세트 → 상품: 세트 이름에 상품명(괄호 뺀 핵심)이 들어 있으면 그 상품. 같은 핵심명을 쓰는 상품이 여럿(기모ver.·일반)이면 그 주에 더 팔린 쪽.
   이 화면은 보기 전용 — 광고를 켜고 끄지 않는다. */
const SEASONS = ['봄', '여름', '가을', '겨울'];
const seasonOfMonth = m => SEASONS[Math.floor(((m + 9) % 12) / 3)];   // 3~5 봄 · 6~8 여름 · 9~11 가을 · 12~2 겨울
const SEASON_CFG = {
  base: '2024-12-30',
  minWk: 3000,     // 한 주 지출이 이 금액 미만이면 '켠 주'로 안 센다 (끄는 날 남은 잔돈)
  weak: 4.5,       // 켰던 기간 ROAS가 이 미만이면 '효율 안 나옴' (광고관리자 OFF 선 450%와 같음)
  startPct: 0.3,   // 작년 주별 판매(3주 평균)가 최고 주의 30%를 넘는 주 = 시즌 중
  minQty: 30,      // 작년 판매가 이보다 적으면 작년 기록으로 판단하지 않는다
  share: 0.25,     // 작년 판매의 25% 이상이 나온 계절 = 그 상품의 계절(자동 추정)
  win: 26,         // 업데이트 날짜가 없으면 최근 26주 안에 켠 횟수를 센다
  reGap: 14,       // 다시 켤 날짜(자동) — 지금 시즌 중이면 꺼진 날 + 14일 (2026-12-18 사용자 확인)
  upSkip: 56,      // 업데이트 날짜가 최근 56일 안이면 '업데이트할 상품'에서 뺀다 (이미 올렸다)
  runMin: 30000,   // 성적표 — 한 번 켠 기간의 지출이 이보다 적으면 비교하지 않는다
  sameGap: 20,     // 성적표 — 1차가 끝나고 2차를 켜기까지 20주 넘게 쉬었으면 '다른 시즌'
};
const seasonWk = day => Math.floor((Date.parse(day + 'T12:00:00Z') - Date.parse(SEASON_CFG.base + 'T12:00:00Z')) / 604800e3);
const seasonWkDay = (w, d = 0) => new Date(Date.parse(SEASON_CFG.base + 'T12:00:00Z') + (w * 7 + d) * 864e5).toISOString().slice(0, 10);
const seasonWkLabel = w => { const d = seasonWkDay(w, 3); return `${+d.slice(5, 7)}월 ${Math.ceil(+d.slice(8) / 7)}주`; };   // 그 주 목요일 기준 — 해가 바뀌어도 같은 주가 같은 이름이 되게
const seasonAddDays = (day, n) => new Date(Date.parse(day + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const seasonIsTest = name => /_test\s*$/i.test(String(name || ''));   // 테스트 세트 — 본 세트로 올리면 이름에서 _test가 빠진다
const seasonRoas = (v, sp) => sp > 0 ? v / sp : null;
const seasonPct = r => r == null ? '—' : Math.round(r * 100) + '%';

/* 켠 횟수 — 지출이 있는 주가 이어지면 한 번, 한 주를 통째로 쉬었다가 다시 나오면 다음 번. byWeek = Map(주 → { sp, p, v }) */
function seasonRuns(byWeek, min = SEASON_CFG.minWk) {
  const out = []; let cur = null;
  for (const w of [...byWeek.keys()].sort((a, b) => a - b)) { const x = byWeek.get(w); if (!(x.sp >= min)) continue;
    if (cur && w === cur.to + 1) { cur.to = w; cur.sp += x.sp; cur.p += x.p; cur.v += x.v; }
    else out.push(cur = { from: w, to: w, sp: x.sp, p: x.p, v: x.v }); }
  return out;
}

/* 옛 세트 이름의 줄임말('하울 브이 니트 ops') → 상품명에 쓰는 말로 */
const SEASON_ABBR = [[/(?<![a-z])ops(?![a-z])/gi, '원피스'], [/(?<![a-z])bl(?![a-z])/gi, '블라우스'], [/(?<![a-z])sk(?![a-z])/gi, '스커트'], [/(?<![a-z])knit(?![a-z])/gi, '니트']];
const seasonName = s => SEASON_ABBR.reduce((x, [a, b]) => x.replace(a, b), String(s || '').normalize('NFC'));
/* 이름에 계절이 적혀 있으면 그 계절 ('(여름ver.)'·'윈터'·'봄가을') — 작년 판매 기록이 없는 상품의 자동 추정용 */
const SEASON_KW = { 봄: /봄|간절기/, 여름: /여름|썸머|summer|린넨|반팔|민소매|쿨/i, 가을: /가을|간절기/, 겨울: /겨울|윈터|winter|기모|패딩|코트|무스탕|캐시미어|플리스/i };
const seasonGuessOf = (name, created) => { const L = SEASONS.filter(s => SEASON_KW[s].test(name || '')); if (L.length) return L;
  return created ? [seasonOfMonth(new Date(Date.parse(created + 'T12:00:00Z') + 45 * 864e5).getUTCMonth() + 1)] : []; };   // 없으면 등록 45일 뒤의 계절 (상품은 시즌 조금 전에 올리니까)
/* 세트 이름 → 상품번호 후보. 긴 핵심명 먼저(부분 겹침 오매칭 방지).
   links(팀이 손으로 이은 것) → 세트 이름에 상품명이 들어 있음 → 소재 등록 때 저장된 이름 기록 → 거꾸로(세트 이름이 더 짧아 상품명 안에 들어 있음, 후보 6개까지) 순 */
function seasonMatcher(products, names, aliases, links) {
  const byKey = new Map(), add = (name, no) => { const k = admgrProdKey(seasonName(name));   // 상품명에도 줄임말이 있다 ('시어서커 날개 밴딩 bl')
    if (k.length < 3) return; const L = byKey.get(k) || byKey.set(k, []).get(k); if (!L.includes(no)) L.push(no); };
  for (const p of products || []) add(p.name, p.product_no);
  for (const [no, name] of Object.entries(names || {})) add(name, +no);
  const idx = [...byKey].map(([n, nos]) => ({ n, nos })).sort((a, b) => b.n.length - a.n.length);
  const al = (aliases || []).map(a => ({ n: admgrNorm(a.k), no: a.no })).filter(a => a.n.length >= 3), cache = new Map();
  return name => { let r = cache.get(name); if (r !== undefined) return r;
    const full = seasonName(name), g = admgrNorm(admgrGuessProduct(full)), n = admgrNorm(full), hit = idx.find(x => n.includes(x.n)), a = hit ? null : al.find(x => n.includes(x.n));
    r = links && links[g] ? [links[g]] : hit ? hit.nos : a ? [a.no] : null;
    if (!r && g.length >= 4) { const c = idx.filter(x => x.n.includes(g)); if (c.length && c.length <= 6) r = [...new Set(c.flatMap(x => x.nos))]; }
    cache.set(name, r); return r; };
}

/* 순수 계산 — D = { products, sales:{names,rows}, ads:{sets,rows,live,off,born}, tags:{items,links}, aliases } → { rows, unmatched, cur } */
function seasonCalc(D, today = todayStr(0)) {
  const C = SEASON_CFG, cur = seasonWk(today), ly0 = cur - 103, ty0 = cur - 51, items = (D.tags && D.tags.items) || {}, names = (D.sales && D.sales.names) || {};
  const qty = new Map(); for (const [w, no, q] of (D.sales && D.sales.rows) || []) (qty.get(no) || qty.set(no, new Map()).get(no)).set(w, q);
  const qAt = (no, w) => (qty.get(no) || new Map()).get(w) || 0, qSum = no => [...(qty.get(no) || new Map()).values()].reduce((s, x) => s + x, 0);
  const match = seasonMatcher(D.products, names, D.aliases, D.tags && D.tags.links);
  const pick = (nos, w) => nos.length === 1 ? nos[0] : nos.map(no => [no, qAt(no, w - 1) + qAt(no, w) + qAt(no, w + 1), qSum(no)]).sort((a, b) => b[1] - a[1] || b[2] - a[2] || b[0] - a[0])[0][0];   // 그 주에 더 팔린 쪽
  const A = D.ads || {}, sets = A.sets || [], adW = new Map(), setsOf = new Map(), unm = new Map(), cover = { all: 0, hit: 0, none: 0 };   // cover: 작년~지금 지출 중 상품에 이어진 것 · 상품 없는 광고(-1)로 표시한 것
  // 세트 단위 (2026-12-18): 상품번호 → Map(세트 id → { 이름, 처음·마지막으로 지출이 잡힌 주, 지출·구매·전환값, 지금 켜짐 })
  const setOf = (no, id, name) => { const m = setsOf.get(no) || setsOf.set(no, new Map()).get(no); return m.get(id) || m.set(id, { id, name, from: null, to: null, sp: 0, p: 0, v: 0, live: false }).get(id); };
  for (const [w, si, sp, p, v] of A.rows || []) { const s = sets[si]; if (!s) continue; const nos = match(s[1]);
    if (w >= ly0) { cover.all += sp; if (nos) cover[nos[0] === -1 ? 'none' : 'hit'] += sp; }
    if (!nos) { if (w >= ly0) { const nm = admgrGuessProduct(seasonName(s[1])), k = admgrNorm(nm), u = unm.get(k) || unm.set(k, { key: k, name: nm, sp: 0, p: 0, v: 0, last: 0 }).get(k); u.sp += sp; u.p += p; u.v += v; u.last = Math.max(u.last, w); } continue; }
    const no = pick(nos, w), m = adW.get(no) || adW.set(no, new Map()).get(no), x = m.get(w) || m.set(w, { sp: 0, p: 0, v: 0 }).get(w);
    x.sp += sp; x.p += p; x.v += v; const u = setOf(no, s[0], s[1]); u.sp += sp; u.p += p; u.v += v; u.from = u.from == null ? w : Math.min(u.from, w); u.to = u.to == null ? w : Math.max(u.to, w); }
  const onNos = new Set(); for (const [id, name] of A.live || []) { const nos = match(name); if (nos) { const no = pick(nos, cur); onNos.add(no); setOf(no, id, name).live = true; } }
  const offOf = no => { let m = ''; for (const id of (setsOf.get(no) || new Map()).keys()) { const t = (A.off || {})[id]; if (t && t > m) m = t; } return m; };
  const kst = iso => new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(0, 10);
  const sumW = (m, a, b) => { const o = { sp: 0, p: 0, v: 0 }; if (m) for (const [w, x] of m) if (w >= a && w <= b) { o.sp += x.sp; o.p += x.p; o.v += x.v; } return { ...o, roas: seasonRoas(o.v, o.sp) }; };

  // 옷 분류 (2026-12-18): 상품이 든 대분류마다 { no, name, subs:[{ no, name }] } — 중분류에만 들어 있어도 그 대분류로 본다. 세트 상품은 대분류가 둘일 수 있다
  const CL = (D.cats && D.cats.cats) || [], cmap = (D.cats && D.cats.map) || {};
  const catOf = no => { const has = new Set(cmap[no] || []); return CL.filter(c => !c.parent).map(m => ({ no: m.no, name: m.name, subs: CL.filter(c => c.parent === m.no && has.has(c.no)).map(c => ({ no: c.no, name: c.name })) })).filter(m => has.has(m.no) || m.subs.length); };
  const cand = new Map(); for (const p of D.products || []) cand.set(p.product_no, { ...p, selling: true });
  for (const [no, m] of adW) if (!cand.has(no) && names[no] && sumW(m, ly0, ly0 + 51).sp > 0) cand.set(no, { product_no: no, name: names[no], image: '', created: '', selling: false });   // 지금은 안 팔아도 작년에 광고한 상품

  const rows = [...cand.values()].map(p => {
    const no = p.product_no, t = items[no] || {}, ly = Array.from({ length: 52 }, (_, i) => qAt(no, ly0 + i)), ty = Array.from({ length: 52 }, (_, i) => qAt(no, ty0 + i));
    const qLy = ly.reduce((s, x) => s + x, 0), qTy = ty.reduce((s, x) => s + x, 0);
    /* 계절 곡선 = 104주(작년 52 + 올해 52) 판매를 3주 평균으로. '어느 주의 지난 시즌' = 그 52주 전 —
       지나간 주(이번 주 포함)는 작년 구간, 앞으로 올 주는 올해 구간(없으면 작년 구간의 같은 주)을 본다. 구간에 판매가 너무 적으면 고른 계절의 달로 판단 */
    const hist = [...ly, ...ty], sm = hist.map((_, i) => { const L = hist.slice(Math.max(0, i - 1), i + 2); return L.reduce((s, x) => s + x, 0) / L.length; });
    const blk = (b, q) => { const pk = Math.max(...sm.slice(b * 52, b * 52 + 52)); return q >= C.minQty && pk >= 3 ? { pk, thr: pk * C.startPct } : null; }, B = [blk(0, qLy), blk(1, qTy)], hasLy = !!B[0];
    // 계절: 팀이 고른 것 → (올린 지 반년 넘은 상품) 판매가 몰린 계절 → 이름에 적힌 계절 → 등록 45일 뒤의 계절
    let autoS = [];
    if (qLy + qTy >= C.minQty && !(p.created && seasonWk(p.created) > cur - 26)) { const by = {}; hist.forEach((q, i) => { const s = seasonOfMonth(+seasonWkDay(ly0 + i, 3).slice(5, 7)); by[s] = (by[s] || 0) + q; }); autoS = SEASONS.filter(s => (by[s] || 0) >= (qLy + qTy) * C.share); }
    if (!autoS.length) autoS = seasonGuessOf(p.name, p.created);
    const seasons = t.s && t.s.length ? SEASONS.filter(s => t.s.includes(s)) : autoS;
    const tagAt = seasons.length ? w => seasons.includes(seasonOfMonth(+seasonWkDay(w, 3).slice(5, 7))) : null;
    const inAt = w => { let j = w - cur + 51; while (j < 0) j += 52; while (j > 103) j -= 52;
      if (j >= 52) { if (B[1]) return sm[j] >= B[1].thr; j -= 52; }
      return B[0] ? sm[j] >= B[0].thr : tagAt ? tagAt(w) : null; };
    const pb = B[1] && (!B[0] || B[1].pk > B[0].pk) ? 1 : B[0] ? 0 : -1;   // 판매 최고 주가 있는 구간
    const allYear = pb >= 0 && sm.slice(pb * 52, pb * 52 + 52).filter(x => x >= B[pb].thr).length >= 40;
    let next = null; if (inAt(cur) != null && !allYear) for (let w = cur + 1; w <= cur + 52; w++) if (inAt(w) && !inAt(w - 1)) { next = w; break; }
    // 업데이트 추천: 판매 최고 주에서 거꾸로 가며 30% 선 아래로 내려가기 직전 주 = 판매가 붙기 시작한 주. 그 주의 한 주 전에 올리기
    let rec = null;
    if (pb >= 0 && !allYear) { let i = pb * 52 + sm.slice(pb * 52, pb * 52 + 52).indexOf(B[pb].pk); while (i > 0 && sm[i - 1] >= B[pb].thr) i--; let first = i; while (first > 0 && hist[first - 1] > 0) first--;   // first = 그 시즌에 처음 팔린 주(올린 주)
      let w = ly0 + i + 52; while (w < cur - 8) w += 52;   // 그 주가 두 달 넘게 지났으면 다음 해
      rec = { lyW: ly0 + i, w, instant: i - first <= 1, weeks: w - cur }; }
    // 광고
    const m = adW.get(no), runs = m ? seasonRuns(m) : [], kindAuto = p.created && seasonWk(p.created) >= cur - 17 ? 'new' : hasLy ? 're' : '';
    const date = t.d || (p.created && seasonWk(p.created) > cur - 52 ? p.created : ''), sinceW = date ? seasonWk(date) : cur - C.win;
    const mine = runs.filter(r => r.to >= sinceW), last = mine[mine.length - 1] || null, on = onNos.has(no), offIso = !on && last ? offOf(no) : '';
    const offDay = offIso && seasonWk(kst(offIso)) >= last.from ? kst(offIso) : '', weak = r => r && (seasonRoas(r.v, r.sp) ?? 0) < C.weak;
    /* 세트 목록 — 업데이트 날짜 뒤(없으면 최근 26주)에 돈 세트와 지금 켜진 세트. 켠 날 = 세트를 만든 날(처음 지출이 잡힌 주와 같은 주일 때만 — 계정 세트의 92%),
       아니면 처음 지출이 잡힌 주의 월요일(fromX false = '쯤'). 꺼진 날 = Meta 활동 기록(120일), 없으면 마지막으로 지출이 잡힌 주 */
    const sl = [...(setsOf.get(no) || new Map()).values()].filter(u => u.live || (u.to != null && u.to >= sinceW)).map(u => { const b = (A.born || {})[u.id] || '', ex = !!b && (u.from == null || seasonWk(b) === u.from), o = !u.live && (A.off || {})[u.id] ? kst(A.off[u.id]) : '';
      return { id: u.id, name: u.name, live: u.live, test: seasonIsTest(u.name), from: ex ? b : u.from == null ? '' : seasonWkDay(u.from), fromX: ex, off: o && (u.from == null || seasonWk(o) >= u.from) ? o : '', offWk: u.live ? null : u.to, sp: u.sp, p: u.p, v: u.v }; })
      .sort((a, b) => (a.from || '9').localeCompare(b.from || '9') || a.name.localeCompare(b.name));
    const f0 = sl.find(u => u.from) || null;
    let again = '';
    if (p.selling && !on && last && weak(last)) {
      if (mine.length >= 2) again = 'used';
      else if (inAt(cur) == null) again = '';   // 작년 기록도 계절도 없어 판단 못 함
      else if (Array.from({ length: last.to - last.from + 1 }, (_, i) => inAt(last.from + i)).filter(Boolean).length < 2) again = inAt(cur) ? 'now' : next ? 'wait' : '';   // 켰던 기간 중 시즌 중이 2주도 안 됐던 것만 한 번 더 (시즌 전·간절기에 켰다 끈 것)
      else again = 'weakin';
    }
    /* 다시 켤 날짜·처리 표시 (2026-12-18). 자동 날짜: 지금 시즌 중 = 꺼진 날 + 14일(지났으면 화면에서 '이번 주') · 시즌 전 = 시즌이 시작되는 주. 팀이 적은 날짜(rd)가 먼저.
       표시·날짜는 '가장 최근 켠 기간'이 시작된 뒤에 남긴 것만 본다 — 그 전 것은 이미 다시 켜 본 지난 일 */
    const tOk = !on && (!t.at || !last || t.at.slice(0, 10) >= seasonWkDay(last.from)), st = tOk ? t.st || '' : '', rd = tOk ? t.rd || '' : '';
    const offEnd = offDay || (last ? seasonWkDay(last.to, 6) : ''), reAuto = again === 'now' && offEnd ? seasonAddDays(offEnd, C.reGap) : again === 'wait' && next != null ? seasonWkDay(next) : '';
    const re = !on && p.selling && (rd || reAuto) ? { day: rd || reAuto, wk: seasonWk(rd || reAuto), auto: !rd } : null;
    const adLy = sumW(m, ly0, ly0 + 51), adTy = sumW(m, ty0, cur), mon = {};
    if (m) for (const [w, x] of m) if (w >= ly0 && w <= ly0 + 51 && x.p > 0) { const k = +seasonWkDay(w, 3).slice(5, 7); mon[k] = (mon[k] || 0) + x.p; }
    const mx = Math.max(0, ...Object.values(mon)), best = Object.keys(mon).map(Number).filter(k => mon[k] >= mx * 0.6).sort((a, b) => mon[b] - mon[a]).slice(0, 2);
    return { no, name: p.name, image: p.image || '', created: p.created || '', selling: p.selling, cat: catOf(no), seasons, seasonsAuto: !(t.s && t.s.length), kind: t.k || kindAuto, kindAuto: !t.k, date, dateAuto: !t.d,
      runs, mine, n: mine.length, last, on, sets: sl, nOn: sl.filter(u => u.live).length, nMain: sl.filter(u => !u.test).length, nMainOn: sl.filter(u => !u.test && u.live).length, nTest: sl.filter(u => u.test).length, nTestOn: sl.filter(u => u.test && u.live).length,
      st, stBy: st ? t.by || '' : '', stAt: st ? t.at || '' : '', memo: t.m || '', re, firstDay: f0 ? f0.from : '', firstX: !!(f0 && f0.fromX), offDay, offWk: !on && last && !offDay ? last.to : null, adLy: { ...adLy, best }, adTy,
      q4: [qAt(no, cur - 4) + qAt(no, cur - 3) + qAt(no, cur - 2) + qAt(no, cur - 1), qAt(no, cur - 56) + qAt(no, cur - 55) + qAt(no, cur - 54) + qAt(no, cur - 53)], qLy, qTy, ly, ty,
      hasLy, allYear, inNow: inAt(cur), next, rec, again };
  });
  return { rows, cur, cover, unmatched: [...unm.values()].filter(u => u.sp >= 30000).map(u => ({ ...u, roas: seasonRoas(u.v, u.sp) })).sort((a, b) => b.sp - a.sp).slice(0, 300) };
}

/* 1차 vs 2차 성적표 (2026-12-18) — 업데이트 날짜 뒤로 두 번 이상 켠 상품의 첫 번째·두 번째 기간. 둘 다 지출 runMin(3만) 이상일 때만.
   res: saved(1차 약함 → 2차 450%↑) · both(둘 다 약함) · good(1차부터 좋았음). sum = 1차가 약했던 상품들의 합계 */
function seasonScore(rows, C = SEASON_CFG) {
  const ro = u => seasonRoas(u.v, u.sp) ?? 0, list = [];
  for (const r of rows) { const a = (r.mine || [])[0], b = (r.mine || [])[1]; if (!a || !b || a.sp < C.runMin || b.sp < C.runMin) continue;
    list.push({ no: r.no, name: r.name, n: r.mine.length, a, b, far: b.from - a.to > C.sameGap, res: ro(a) >= C.weak ? 'good' : ro(b) >= C.weak ? 'saved' : 'both' }); }
  list.sort((x, y) => y.b.sp - x.b.sp);
  const weak = list.filter(x => x.res !== 'good'), tot = k => weak.reduce((o, x) => ({ sp: o.sp + x[k].sp, v: o.v + x[k].v }), { sp: 0, v: 0 }), A = tot('a'), B = tot('b');
  const near = weak.filter(x => !x.far);   // 같은 시즌 안에서 다시 켠 것 — '기회 2번'이 통했는지는 이쪽을 본다 (쉰 기간이 길면 지난 시즌 vs 이번 시즌 비교)
  return { list, sum: { n: weak.length, saved: weak.filter(x => x.res === 'saved').length, roasA: seasonRoas(A.v, A.sp), roasB: seasonRoas(B.v, B.sp), nearN: near.length, nearSaved: near.filter(x => x.res === 'saved').length } };
}

/* 저장본에 내 변경을 얹는다 — pend = Map('i:상품번호' → { s, k, d } | 'l:이름 키' → 상품번호|null). 비어 있는 항목은 지운다 */
function seasonTagApply(saved, pend) {
  const items = { ...((saved && saved.items) || {}) }, links = { ...((saved && saved.links) || {}) };
  for (const [k, v] of pend) { const id = k.slice(2);
    if (k[0] === 'l') { if (v) links[id] = v; else delete links[id]; continue; }
    const o = {}; if (v.s && v.s.length) o.s = v.s; for (const f of ['k', 'd', 'st', 'rd', 'm']) if (v[f]) o[f] = v[f];
    if ((o.st || o.rd) && v.at) { o.at = v.at; if (v.by) o.by = v.by; }   // 누가 언제 — 처리 표시·다시 켤 날짜에만
    if (Object.keys(o).length) items[id] = o; else delete items[id]; }
  return { items, links };
}

const season = { ads: null, sales: null, products: null, cats: null, saved: null, ver: null, pend: new Map(), loading: false, note: '', err: '', saving: false, saveErr: '',
  f: { c: '', c2: '', s: '', k: '', ad: '', q: '' }, sort: 'q4', open: null, limit: 100, todo: 'w0', up: 'w0', panel: '', stock: new Map(), stockBusy: false, linkLimit: 30, calc: null, tried: false, at: 0, tryAt: 0 };
const SEASON_SORTS = { q4: '최근 4주 판매순', qLy: '작년 판매순', roasLy: '작년 ROAS순', date: '업데이트 날짜순', rec: '업데이트 추천 임박순', re: '다시 켤 날짜순' };
const SEASON_ST = { go: ['badge-green', '켜기로 함'], no: ['badge-gray', '안 켜기로 함'], prep: ['badge-blue', '소재 준비 중'] };
const SEASON_STOCK = { all: ['badge-red', '품절'], part: ['badge-orange', '일부 옵션 품절'], off: ['badge-gray', '진열 안 함'], gone: ['badge-gray', '카페24에 없음'] };
const SEASON_RES = { saved: ['badge-green', '2차에서 올라옴'], both: ['badge-red', '두 번 다 약함'], good: ['badge-gray', '1차부터 좋았음'] };
const SEASON_AGAIN = { now: ['badge-orange', '지금 한 번 더'], wait: ['badge-blue', '시즌 되면 한 번 더'], used: ['badge-gray', '2번 켜 봄'], weakin: ['badge-gray', '시즌 중에 약했음'] };
const seasonTags = () => season.saved ? seasonTagApply(season.saved, season.pend) : { items: {}, links: {} };
function seasonData() {
  if (!season.calc) season.calc = seasonCalc({ products: season.products, sales: season.sales, ads: season.ads, cats: season.cats, tags: seasonTags(), aliases: (typeof admgr === 'object' && admgr.aliases) || lsGet('adc_admgr_aliases', []) });
  return season.calc;
}

/* 받아오기 — 서버가 주별 기록을 다 따라잡을 때까지(caught) 이어서 부른다. 평소엔 한 번에 끝난다 */
/* 마지막으로 받은 화면을 브라우저에 저장 (2026-12-21 사용자: "누를 때마다 가져와서 오래 걸린다") — 다음에 열면 저장본을 바로 보여주고 뒤에서 새로 받는다.
   광고·판매·상품·분류·품절만 저장한다. 팀이 고치는 값(season_tags)은 늘 서버에서 새로 읽는다. 1.5MB쯤이라 localStorage(5MB 한도) 대신 IndexedDB */
const seasonAgo = ms => { const m = Math.max(0, Math.round((Date.now() - ms) / 60e3)); return m < 1 ? '방금' : m < 60 ? m + '분 전' : m < 1440 ? Math.round(m / 60) + '시간 전' : Math.round(m / 1440) + '일 전'; };
const SEASON_KEEP = { fresh: 10 * 60e3, max: 7 * 864e5 };   // 10분 안에 받은 저장본이면 다시 안 받는다 · 7일 넘은 저장본은 안 쓴다
const seasonIdb = () => new Promise((ok, no) => { if (typeof indexedDB === 'undefined') return no(new Error('없음')); const q = indexedDB.open('adc-cache', 1); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
const seasonKeepKey = () => (typeof acctKey === 'function' ? acctKey('season') : 'season');
async function seasonKeepGet() { try { const db = await seasonIdb(); return await new Promise(ok => { const r = db.transaction('kv').objectStore('kv').get(seasonKeepKey()); r.onsuccess = () => ok(r.result || null); r.onerror = () => ok(null); }); } catch (e) { return null; } }
async function seasonKeepPut() {   // 덜 받은 것(partial)·못 받은 것은 저장하지 않는다 — 좋은 저장본을 덮어쓰지 않게
  if (!season.ads || !season.sales || !season.products || season.ads.partial || season.sales.partial || season.ads.caught === false || season.sales.caught === false) return;
  try { const db = await seasonIdb(); db.transaction('kv', 'readwrite').objectStore('kv').put({ at: season.at, ads: season.ads, sales: season.sales, products: season.products, cats: season.cats, stock: [...season.stock] }, seasonKeepKey()); } catch (e) { /* 저장 못 해도 화면은 그대로 */ }
}
/* 뒤에서 받은 것을 화면에 넣을 때 — 메모·날짜를 적는 중이면 그 칸에서 나올 때까지 기다린다 (다시 그리면 적던 글이 날아간다) */
function seasonRenderSoon() {
  const el = typeof document !== 'undefined' && document.activeElement, box = $('season-body');
  if (el && box && box.contains(el) && el.tagName === 'INPUT' && el.id !== 'sn-q' && document.hasFocus())   // 다른 창을 보고 있으면(hasFocus false) 적는 중이 아니다 — 바로 그린다
    el.addEventListener('blur', () => setTimeout(renderSeason, 0), { once: true }); else renderSeason();
}
/* 받아오기 — 저장본이 있으면 먼저 보여주고 뒤에서 새로 받는다. 서버가 주별 기록을 다 따라잡을 때까지(caught) 이어서 부른다. 평소엔 한 번에 끝난다 */
async function seasonFetch(force) {
  if (season.loading) return; season.loading = true; season.err = '';
  let skip = false;
  if (!season.ads) { const c = await seasonKeepGet();
    if (c && c.ads && c.sales && c.products && Date.now() - c.at < SEASON_KEEP.max) { season.ads = c.ads; season.sales = c.sales; season.products = c.products; season.cats = c.cats || null; season.stock = new Map(c.stock || []); season.at = c.at; season.calc = null;
      skip = !force && Date.now() - c.at < SEASON_KEEP.fresh; } }
  renderSeason();
  const until = async (fn, label) => { let r; for (let i = 0; i < 20; i++) { r = await fn(); if (!r || r.caught !== false) break; season.note = `${label} 기록을 쌓는 중… (${seasonWkLabel(r.upto)}까지)`; seasonRenderSoon(); } return r; };
  const part = async (key, fn) => { try { const r = await fn(); if (r) season[key] = r; } catch (e) { season.err += (season.err ? ' · ' : '') + e.message; } };
  const tags = part('tagRow', () => sbCall('client-log', { action: 'state_get', key: 'season_tags' })).then(() => {   // 팀이 고친 값은 늘 새로 — 먼저 오면 먼저 반영
    if (season.tagRow) { season.saved = season.tagRow.data || {}; season.ver = season.tagRow.ver || null; season.tagRow = null; season.calc = null; if (season.ads) seasonRenderSoon(); } });
  await Promise.all(skip ? [tags] : [tags,
    part('ads', () => until(() => sbCall('meta-ads', { action: 'seasonhist' }), '광고')),
    part('sales', () => until(() => perfApi({ action: 'weeksales', ...(force ? { nocache: 1 } : {}) }), '판매')),
    part('products', async () => (await perfApi({ action: 'products' })).rows),
    perfApi({ action: 'prodcats' }).then(r => { season.cats = r; }).catch(() => {}),   // 분류는 못 받아도 나머지는 그대로 (분류 줄만 안 보임)
  ]);
  if (!skip && !season.err) season.at = Date.now();   // at = 지금 화면의 자료를 받은 때 · tryAt = 마지막으로 받아 보려 한 때 (실패해도 3시간 안엔 저절로 다시 안 부른다)
  season.tryAt = Date.now(); season.loading = false; season.note = ''; season.calc = null; season.tried = true; seasonRenderSoon();
  if (!skip && !season.err) seasonKeepPut();
  if (season.ads && season.sales && season.products) seasonStockLoad(seasonTodoNos());
}
async function seasonSave() {   // 재테스트 후보(bydateRtSave)와 같은 방식 — 남이 먼저 저장했으면 최신본에 내 변경을 얹어 한 번 더
  if (!season.saved || !season.pend.size || season.saving) return; season.saving = true;
  const sent = new Map(season.pend);
  try {
    for (let i = 0; ; i++) {
      const data = seasonTagApply(season.saved, sent), r = await sbCall('client-log', { action: 'state_set' }, { key: 'season_tags', base: season.ver, data });
      if (r && r.conflict) { if (i) throw new Error('다른 사람이 동시에 바꾸고 있어요'); season.saved = r.data || {}; season.ver = r.ver || null; continue; }
      season.saved = data; season.ver = (r && r.ver) || season.ver; break;
    }
    for (const [k, v] of sent) if (season.pend.get(k) === v) season.pend.delete(k);
    season.saveErr = '';
  } catch (e) { season.saveErr = e.message; toast('저장 실패: ' + e.message); }
  season.saving = false; season.calc = null; renderSeason();
  if (!season.saveErr && season.pend.size) seasonSave();
}
function seasonEdit(no, patch) {   // 계절·구분·날짜 한 칸 바꾸기 — 화면에 바로 반영하고 뒤에서 저장
  if (!season.saved) { toast('아직 불러오는 중이에요'); return; }
  const cur = seasonTags().items[no] || {};
  season.pend.set('i:' + no, { ...cur, ...patch }); season.calc = null; renderSeason(); seasonSave();
}
/* 처리 표시·다시 켤 날짜 바꾸기 — 누가 언제 바꿨는지 같이 남긴다. 지난(이미 다시 켜 본) 표시가 되살아나지 않게 지금 보이는 값으로 다시 적는다 */
function seasonMark(no, patch) {
  const r = seasonData().rows.find(x => x.no === no); if (!r) return;
  seasonEdit(no, { st: r.st, rd: r.re && !r.re.auto ? r.re.day : '', ...patch, by: (typeof AUTH === 'object' && AUTH.me && (AUTH.me.name || AUTH.me.email)) || '', at: new Date().toISOString() });
}
function seasonSt(no, st) { const r = seasonData().rows.find(x => x.no === no); if (r) seasonMark(no, { st: r.st === st ? '' : st }); }   // 같은 표시를 한 번 더 누르면 지운다
const seasonReTxt = (re, cur) => re.wk <= cur ? '이번 주' : re.wk === cur + 1 ? `다음 주 (${fmtMD(re.day)})` : fmtMD(re.day);
function seasonTog(no, s) { const r = seasonData().rows.find(x => x.no === no); if (!r) return; const L = r.seasons.includes(s) ? r.seasons.filter(x => x !== s) : [...r.seasons, s]; seasonEdit(no, { s: SEASONS.filter(x => L.includes(x)) }); }
function seasonLink(no, name) {   // 연결 안 된 작년 광고를 이 상품에 잇기
  const u = seasonData().unmatched.find(x => x.name === name); if (!u) { if (name) toast('목록에 있는 이름을 골라 주세요'); return; }
  season.pend.set('l:' + u.key, no); season.calc = null; renderSeason(); seasonSave();
}
/* 품절 (2026-12-18) — 할 일에 오른 상품과 펼쳐 본 상품만 조회한다 (카페24는 상품마다 한 번씩 물어야 해서 전체는 몇 분 걸림). 40개씩, 10분 기억 */
async function seasonStockLoad(nos) {
  const need = [...new Set(nos)].filter(no => { const x = season.stock.get(no); return !x || Date.now() - x.at > 10 * 60e3; });
  if (!need.length || season.stockBusy) return; season.stockBusy = true;
  try { for (let i = 0; i < need.length; i += 40) { const part = need.slice(i, i + 40), at = Date.now();
    try { const { rows } = await perfApi({ action: 'stock', product_nos: part.join(',') }); for (const x of rows || []) season.stock.set(x.product_no, { at, state: x.state, sold: x.sold || [] }); }
    catch (e) { for (const no of part) season.stock.set(no, { at, state: 'err', sold: [] }); }   // 못 받은 것도 10분은 다시 안 묻는다
    seasonRenderSoon(); } }
  finally { season.stockBusy = false; seasonRenderSoon(); seasonKeepPut(); }
}
const seasonTodoNos = () => seasonData().rows.filter(r => r.re || r.st).map(r => r.no);
const seasonStockTag = no => { const x = season.stock.get(no), b = x && SEASON_STOCK[x.state]; return b ? `<span class="status-badge ${b[0]} sn-stock" title="${x.state === 'part' ? esc('품절 옵션: ' + x.sold.join(', ')) : ''}">${b[1]}</span>` : ''; };
/* 안 이어진 광고 한꺼번에 잇기 — 값: 상품명(목록에서 고름) → 그 상품 · -1 = 상품 없는 광고(메인·장바구니 등) · null = 풀기 */
function seasonLinkTo(key, v) {
  if (!season.saved) { toast('아직 불러오는 중이에요'); return; }
  let no = v; if (typeof v === 'string') { const r = seasonData().rows.find(x => x.name === v); if (!r) { if (v) toast('목록에 있는 상품명을 골라 주세요'); return; } no = r.no; }
  season.pend.set('l:' + key, no); season.calc = null; renderSeason(); seasonSave();
}
function seasonFiltered(D) {
  const F = season.f, q = admgrNorm(F.q), adSt = r => r.on ? 'on' : r.n ? 'off' : 'none';
  const inC = r => !F.c || r.cat.some(m => String(m.no) === F.c && (!F.c2 || (F.c2 === 'none' ? !m.subs.length : m.subs.some(x => String(x.no) === F.c2))));
  const base = D.rows.filter(r => inC(r) && (!F.s || r.seasons.includes(F.s)) && (!F.k || (F.k === 'none' ? !r.kind : r.kind === F.k)) && (!F.ad || adSt(r) === F.ad) && (!q || admgrNorm(r.name).includes(q)));
  const val = { q4: r => r.q4[0], qLy: r => r.qLy, roasLy: r => r.adLy.sp >= 100000 ? r.adLy.roas : -1, date: r => r.date ? Date.parse(r.date) : 0, rec: r => r.rec && r.rec.weeks >= -2 ? -r.rec.weeks : -999, re: r => r.re ? -r.re.wk : -9999 }[season.sort];
  return base.sort((a, b) => val(b) - val(a) || b.qTy - a.qTy);
}
/* 엑셀 — 지금 걸러진 상품 그대로 */
async function seasonXlsx() {
  try {
    const D = seasonData(), rows = seasonFiltered(D); if (!rows.length) { toast('내려받을 상품이 없어요'); return; }
    if (typeof XlsxPopulate === 'undefined') await loadScript('https://cdn.jsdelivr.net/npm/xlsx-populate@1.21.0/browser/xlsx-populate.min.js');
    const wb = await XlsxPopulate.fromBlankAsync(), ws = wb.sheet(0).name('시즌 상품'), pct = x => x == null ? '' : Math.round(x * 100);
    const cols = [['상품명', 34, r => coreName(r.name)], ['분류', 24, r => r.cat.map(m => m.name + (m.subs.length ? ' › ' + m.subs.map(x => x.name).join(', ') : '')).join(' · ')], ['계절', 12, r => r.seasons.join('·')],
      ['구분', 8, r => r.kind === 're' ? '재진행' : r.kind === 'new' ? '신규' : ''], ['업데이트 날짜', 12, r => r.date], ['판매 중', 8, r => r.selling ? '판매 중' : '판매 안 함'],
      ['광고 켠 횟수', 8, r => r.n], ['지금', 8, r => r.on ? '켜짐' : r.n ? '꺼짐' : '안 켬'], ['본 세트 켜짐', 8, r => r.nMainOn], ['본 세트 수', 8, r => r.nMain], ['테스트 켜짐', 8, r => r.nTestOn], ['테스트 수', 8, r => r.nTest],
      ['처음 켠 날', 12, r => r.firstDay ? r.firstDay + (r.firstX ? '' : ' 쯤') : ''], ['꺼진 날', 12, r => r.on || !r.n ? '' : r.offDay || seasonWkLabel(r.offWk) + ' 쯤'],
      ['최근 켠 기간 지출', 12, r => r.last ? r.last.sp : ''], ['최근 켠 기간 구매', 8, r => r.last ? r.last.p : ''], ['최근 켠 기간 ROAS(%)', 10, r => r.last ? pct(seasonRoas(r.last.v, r.last.sp)) : ''],
      ['작년 광고 지출', 12, r => r.adLy.sp || ''], ['작년 광고 구매', 8, r => r.adLy.sp ? r.adLy.p : ''], ['작년 광고 ROAS(%)', 10, r => r.adLy.sp ? pct(r.adLy.roas) : ''],
      ['최근 4주 판매', 8, r => r.q4[0]], ['작년 같은 4주', 8, r => r.q4[1]], ['최근 52주 판매', 8, r => r.qTy], ['그 전 52주 판매', 8, r => r.qLy],
      ['업데이트 추천', 12, r => r.allYear ? '연중 판매' : r.rec ? seasonWkLabel(r.rec.w - 1) : ''], ['다시 켤 날짜', 12, r => r.re ? r.re.day : ''], ['처리 표시', 10, r => r.st ? SEASON_ST[r.st][1] : ''], ['메모', 30, r => r.memo],
      ['품절', 12, r => { const x = season.stock.get(r.no); return x && SEASON_STOCK[x.state] ? SEASON_STOCK[x.state][1] : ''; }]];
    cols.forEach(([h, w], i) => { ws.cell(1, i + 1).value(h).style({ bold: true, fill: 'EEF2FF' }); ws.column(i + 1).width(w); });
    rows.forEach((r, ri) => cols.forEach(([, , fn], ci) => { const v = fn(r); if (v !== '' && v != null) ws.cell(ri + 2, ci + 1).value(v); }));
    [15, 18].forEach(c => ws.range(2, c, rows.length + 1, c).style('numberFormat', '#,##0'));
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([await wb.outputAsync()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    a.download = `시즌상품_${todayStr(0)}.xlsx`; a.click(); URL.revokeObjectURL(a.href);
  } catch (e) { toast('엑셀 내려받기 실패: ' + e.message); }
}
function seasonF(k, v) { season.f[k] = v; if (k === 'c') season.f.c2 = ''; season.limit = 100; renderSeason(); }
function seasonOpen(no) { season.open = season.open === no ? null : no; renderSeason(); if (season.open) seasonStockLoad([no]); }

/* 주별 판매 — 올해(진한 선) vs 작년(회색 선), 같은 주끼리. 아래 띠 = 올해 광고를 켠 주. 칸에 마우스를 올리면 그 주 숫자 */
function seasonChart(r, cur) {
  const W = 720, H = 150, L = 34, B = 20, T = 8, max = Math.max(5, ...r.ly, ...r.ty), x = i => L + (i / 51) * (W - L - 6), y = q => T + (1 - q / max) * (H - T - B);
  const line = (a, c, w) => `<polyline fill="none" stroke="${c}" stroke-width="${w}" stroke-linejoin="round" points="${a.map((q, i) => `${x(i).toFixed(1)},${y(q).toFixed(1)}`).join(' ')}"/>`;
  const on = new Set(); for (const u of r.runs) for (let w = u.from; w <= u.to; w++) on.add(w - (cur - 51));
  const bands = [...on].filter(i => i >= 0 && i < 52).map(i => `<rect x="${(x(i) - 6).toFixed(1)}" y="${H - B + 2}" width="12" height="4" fill="#a5b4fc"/>`).join('');
  const ticks = r.ty.map((_, i) => { const d = seasonWkDay(cur - 51 + i); return +d.slice(8) <= 7 ? `<text x="${x(i).toFixed(1)}" y="${H - 2}" font-size="10" fill="#6b7280" text-anchor="middle">${+d.slice(5, 7)}월</text>` : ''; }).join('');
  const hit = r.ty.map((q, i) => `<rect x="${(x(i) - 6.5).toFixed(1)}" y="0" width="13" height="${H - B}" fill="transparent"><title>${seasonWkLabel(cur - 51 + i)} · 올해 ${q}개 · 작년 ${r.ly[i]}개${on.has(i) ? ' · 광고 켬' : ''}</title></rect>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;max-width:${W}px;height:auto;" role="img" aria-label="주별 판매 수량 올해와 작년">
    <line x1="${L}" y1="${y(0)}" x2="${W - 6}" y2="${y(0)}" stroke="#e5e7eb"/><line x1="${L}" y1="${y(max)}" x2="${W - 6}" y2="${y(max)}" stroke="#f3f4f6"/>
    <text x="${L - 5}" y="${y(max) + 4}" font-size="10" fill="#6b7280" text-anchor="end">${max}</text><text x="${L - 5}" y="${y(0) + 3}" font-size="10" fill="#6b7280" text-anchor="end">0</text>
    ${line(r.ly, '#9ca3af', 2)}${line(r.ty, '#4f46e5', 2)}${bands}${ticks}${hit}</svg>
    <div class="sn-legend"><span><i style="background:#4f46e5;"></i>올해 (최근 52주) ${comma(r.qTy)}개</span><span><i style="background:#9ca3af;"></i>작년 같은 주 ${comma(r.qLy)}개</span><span><i style="background:#a5b4fc;height:4px;"></i>올해 광고 켠 주</span></div>`;
}
function seasonDetail(r, D) {
  const run = u => `<tr><td style="text-align:left;">${fmtMD(seasonWkDay(u.from))} ~ ${fmtMD(seasonWkDay(u.to, 6))} <span class="sn-sub">${u.to >= D.cur - 51 ? '올해' : '작년'} · ${u.to - u.from + 1}주</span></td><td class="num">${won(u.sp)}</td><td class="num">${comma(u.p)}</td><td class="num"><b style="color:${myRoasColor(seasonRoas(u.v, u.sp))};">${seasonPct(seasonRoas(u.v, u.sp))}</b></td></tr>`;
  const runs = r.runs.filter(u => u.to >= D.cur - 103).reverse();
  const core = coreName(r.name), short = n => core ? n.split(core).join('').replace(/_{2,}/g, '_').replace(/^[_\s]+|[_\s]+$/g, '') || n : n;   // 세트 이름에서 상품명은 뺀다 (줄마다 같은 말이라)
  const st = u => `<tr><td style="text-align:left;" class="sn-set" title="${esc(u.name)}">${u.test ? '<span class="sn-tt">테스트</span>' : ''}${esc(short(u.name).replace(/_test\s*$/i, ''))}</td><td>${u.from ? fmtMD(u.from) + (u.fromX ? '' : '쯤') : '—'}</td><td>${u.live ? '<span class="status-badge badge-green">켜짐</span>' : `<span class="sn-off">${u.off ? fmtMD(u.off) : seasonWkLabel(u.offWk) + '쯤'} 꺼짐</span>`}</td><td class="num">${won(u.sp)}</td><td class="num">${comma(u.p)}</td><td class="num"><b style="color:${myRoasColor(seasonRoas(u.v, u.sp))};">${seasonPct(seasonRoas(u.v, u.sp))}</b></td></tr>`;
  return `<tr class="sn-det"><td colspan="9"><div class="sn-det-in">
    <div><b class="sn-h">주별 판매 수량</b>${seasonChart(r, D.cur)}</div>
    <div><b class="sn-h">광고를 켰던 기간 ${runs.length ? `(${runs.length}번)` : ''}</b>
      ${runs.length ? `<table class="sn-mini"><thead><tr><th style="text-align:left;">기간</th><th class="num">지출</th><th class="num">구매</th><th class="num">ROAS</th></tr></thead><tbody>${runs.map(run).join('')}</tbody></table>` : '<div class="sn-sub" style="padding:6px 0;">2025년부터 이 상품 이름으로 돈 광고 기록이 없어요.</div>'}
      ${r.sets.length ? `<b class="sn-h" style="margin-top:12px;">광고 세트 ${r.sets.length}개 <span class="sn-sub">${r.nOn ? `${r.nOn}개 켜짐 · ` : ''}${r.dateAuto && !r.date ? '최근 26주' : '업데이트 날짜 뒤'}에 돈 세트 · 켜진 것, 본 세트 먼저</span></b><div class="sn-sets"><table class="sn-mini"><thead><tr><th style="text-align:left;">세트</th><th>켠 날</th><th>지금</th><th class="num">지출</th><th class="num">구매</th><th class="num">ROAS</th></tr></thead><tbody>${[...r.sets].sort((a, b) => (b.live - a.live) || (a.test - b.test)).map(st).join('')}</tbody></table></div>` : ''}
      <div class="sn-link">작년 광고 이름이 달라서 안 이어졌다면 <input class="inp" list="sn-unm" placeholder="광고 이름 검색해서 잇기" onchange="seasonLink(${r.no}, this.value)" /></div>
    </div></div></td></tr>`;
}

function renderSeason() {
  const box = $('season-body'); if (!box) return;
  if (!season.loading && (!season.tried || Date.now() - season.tryAt > 3 * 3600e3)) { seasonFetch(); return; }   // 처음, 그리고 3시간 지나면 다시
  const F = season.f, refresh = `<button class="filter-tab" onclick="seasonFetch(true)" ${season.loading ? 'disabled' : ''}><i class="fa-solid ${season.loading ? 'fa-spinner fa-spin' : 'fa-rotate'}"></i> 새로고침</button>`;
  const keep = season.loading && season.ads && season.at ? `<div class="info-bar sn-keep"><i class="fa-solid fa-spinner fa-spin"></i> ${seasonAgo(season.at)}에 받아 둔 화면을 먼저 보여드려요 — 뒤에서 새로 받는 중${season.note ? ` (${esc(season.note)})` : ''}. 다 받으면 저절로 바뀌어요</div>` : '';
  const err = season.err ? `<div class="info-bar" style="color:#b91c1c;margin-bottom:12px;"><i class="fa-solid fa-triangle-exclamation"></i> 일부를 못 불러왔어요: ${esc(season.err)}${season.ads && season.sales ? ' — 받아 둔 것으로 보여줘요' : ''}</div>` : '';
  if (!season.ads || !season.sales || !season.products) { box.innerHTML = err + `<div class="empty-state"><p>${season.loading ? esc(season.note || '상품·판매·광고 기록을 불러오는 중… (10초쯤 걸려요)') : `불러오지 못했어요 ${refresh}`}</p></div>`; return; }
  const D = seasonData();
  const rows = seasonFiltered(D), shown = rows.slice(0, season.limit);
  const cnt = fn => D.rows.filter(fn).length;
  const seg = (k, opts) => `<span class="ag-seg">${opts.map(([v, l]) => `<button class="${F[k] === v ? 'on' : ''}" onclick="seasonF('${k}','${v}')">${l}</button>`).join('')}</span>`;
  const SC = seasonScore(D.rows), runTd = u => `<td style="text-align:left;">${fmtMD(seasonWkDay(u.from))} ~ ${fmtMD(seasonWkDay(u.to, 6))}</td><td class="num">${won(u.sp)}</td><td class="num">${comma(u.p)}</td><td class="num"><b style="color:${myRoasColor(seasonRoas(u.v, u.sp))};">${seasonPct(seasonRoas(u.v, u.sp))}</b></td>`;
  const scorePanel = () => `<div class="sn-panel"><b class="sn-h">1차 vs 2차 성적표 <span class="sn-sub">업데이트 날짜 뒤(없으면 최근 ${SEASON_CFG.win}주)에 두 번 이상 켠 상품 · 한 번에 ${won(SEASON_CFG.runMin)} 이상 쓴 기간만 · 구매·ROAS = 클릭 후 7일</span></b>
      ${SC.list.length ? `<div class="sn-score-sum">1차가 ${seasonPct(SEASON_CFG.weak)} 미만이던 상품 <b>${SC.sum.n}개</b> 중 2차에서 ${seasonPct(SEASON_CFG.weak)}를 넘은 상품 <b>${SC.sum.saved}개</b>${SC.sum.n ? ` (${Math.round(SC.sum.saved / SC.sum.n * 100)}%)` : ''} · 이 상품들의 ROAS 1차 <b>${seasonPct(SC.sum.roasA)}</b> → 2차 <b>${seasonPct(SC.sum.roasB)}</b><br>그중 같은 시즌 안에서 다시 켠 것(쉰 기간 ${SEASON_CFG.sameGap}주 이하)은 <b>${SC.sum.nearN}개</b> 중 <b>${SC.sum.nearSaved}개</b> — 나머지는 지난 시즌에 켠 것과의 비교예요 (재진행 날짜를 적으면 그 뒤로만 세요)</div>
      <div class="table-wrap" style="max-height:420px;overflow:auto;"><table class="my-table sn-score"><thead><tr><th style="text-align:left;" rowspan="2">상품</th><th colspan="4">1차</th><th colspan="4">2차</th><th rowspan="2">결과</th></tr><tr><th style="text-align:left;">기간</th><th class="num">지출</th><th class="num">구매</th><th class="num">ROAS</th><th style="text-align:left;">기간</th><th class="num">지출</th><th class="num">구매</th><th class="num">ROAS</th></tr></thead>
        <tbody>${SC.list.map(x => `<tr><td style="text-align:left;"><a onclick="seasonJump(${x.no})" style="cursor:pointer;font-weight:600;">${esc(coreName(x.name))}</a>${x.n > 2 ? ` <span class="sn-sub">${x.n}번 켬</span>` : ''}</td>${runTd(x.a)}${runTd(x.b)}<td><span class="status-badge ${SEASON_RES[x.res][0]}">${SEASON_RES[x.res][1]}</span>${x.far ? '<div class="sn-sub">다른 시즌</div>' : ''}</td></tr>`).join('')}</tbody></table></div>` : '<div class="sn-sub" style="padding:6px 0;">아직 두 번 켠 상품이 없어요. 한 번 더 켠 상품이 생기면 여기에 쌓여요.</div>'}</div>`;
  const LK = seasonTags().links || {}, lkKeys = Object.keys(LK), cv = D.cover, cp = x => cv.all ? Math.round(x / cv.all * 100) + '%' : '—';
  const linkPanel = () => `<div class="sn-panel"><b class="sn-h">안 이어진 광고 잇기 <span class="sn-sub">세트 이름이 상품명과 달라 상품에 안 붙은 광고 (작년~지금, 지출 3만 원 이상 · 큰 순) · 상품명을 고르면 그 상품의 광고 기록으로 들어가요 · 저장은 팀 전체</span></b>
      <div class="sn-score-sum">광고 지출 중 상품에 이어진 것 <b>${cp(cv.hit)}</b> · 상품 없는 광고로 표시 <b>${cp(cv.none)}</b> · 아직 안 이어진 것 <b>${cp(cv.all - cv.hit - cv.none)}</b></div>
      ${D.unmatched.length ? `<table class="sn-mini sn-linkt"><thead><tr><th style="text-align:left;">광고 이름</th><th class="num">지출</th><th class="num">ROAS</th><th>마지막으로 돈 주</th><th style="text-align:left;">어느 상품?</th></tr></thead><tbody>${D.unmatched.slice(0, season.linkLimit).map(u => `<tr><td style="text-align:left;">${esc(u.name)}</td><td class="num">${won(u.sp)}</td><td class="num">${seasonPct(u.roas)}</td><td>${seasonWkDay(u.last).slice(2, 4)}년 ${seasonWkLabel(u.last)}</td>
          <td style="text-align:left;white-space:nowrap;"><input class="inp" list="sn-prods" placeholder="상품명 검색" onchange="seasonLinkTo('${esc(u.key)}', this.value)" /> <button class="btn-ghost" style="padding:2px 8px;font-size:.68rem;" title="메인·장바구니·브랜드 광고처럼 상품 하나에 안 붙는 광고" onclick="seasonLinkTo('${esc(u.key)}', -1)">상품 없음</button></td></tr>`).join('')}</tbody></table>
        ${D.unmatched.length > season.linkLimit ? `<button class="btn-ghost" style="padding:2px 10px;font-size:.72rem;margin-top:8px;" onclick="season.linkLimit+=50;renderSeason()">더 보기 (${D.unmatched.length - season.linkLimit}개 남음)</button>` : ''}` : '<div class="sn-sub" style="padding:6px 0;">안 이어진 광고가 없어요.</div>'}
      ${lkKeys.length ? `<div class="sn-linked"><b>이어 둔 것 ${lkKeys.length}개</b> ${lkKeys.map(k => { const pr = LK[k] === -1 ? null : D.rows.find(r => r.no === LK[k]); return `<span>${esc(k)} → ${LK[k] === -1 ? '상품 없음' : pr ? esc(coreName(pr.name)) : '상품 ' + LK[k]} <a onclick="seasonLinkTo('${esc(k)}', null)" title="풀기">✕</a></span>`; }).join('')}</div>` : ''}</div>`;
  const panel = season.panel === 'score' ? scorePanel() : season.panel === 'link' ? linkPanel() : '';
  const CL = (season.cats && season.cats.cats) || [], majors = CL.filter(c => !c.parent), subs = CL.filter(c => String(c.parent) === F.c), inM = D.rows.filter(r => r.cat.some(m => String(m.no) === F.c));
  const catBar = majors.length ? `<div class="my-period"><b class="bd-lbl">분류</b>${seg('c', [['', '전체'], ...majors.map(m => [String(m.no), `${esc(m.name)} ${cnt(r => r.cat.some(x => x.no === m.no))}`])])}</div>`
    + (F.c && subs.length ? `<div class="my-period"><b class="bd-lbl"></b>${seg('c2', [['', '전체'], ...subs.map(c => [String(c.no), `${esc(c.name)} ${inM.filter(r => r.cat.some(m => m.subs.some(x => x.no === c.no))).length}`]), ['none', `중분류 없음 ${inM.filter(r => r.cat.some(m => String(m.no) === F.c && !m.subs.length)).length}`]])}</div>` : '') : '';
  const head = catBar + `<div class="my-period"><b class="bd-lbl">계절</b>${seg('s', [['', '전체'], ...SEASONS.map(s => [s, `${s} ${cnt(r => r.seasons.includes(s))}`])])}${refresh}</div>
    <div class="my-period"><b class="bd-lbl">구분</b>${seg('k', [['', '전체'], ['re', `재진행 ${cnt(r => r.kind === 're')}`], ['new', `신규 업데이트 ${cnt(r => r.kind === 'new')}`], ['none', '미지정']])}
      <b class="bd-lbl" style="margin-left:10px;">광고</b>${seg('ad', [['', '전체'], ['on', `켜짐 ${cnt(r => r.on)}`], ['off', '꺼짐'], ['none', '안 켬']])}</div>
    <div class="my-period"><b class="bd-lbl">찾기</b><input class="inp" id="sn-q" style="width:220px;" placeholder="상품명 검색" value="${esc(F.q)}" oninput="seasonQ(this.value)" />
      <select class="inp" onchange="season.sort=this.value;renderSeason()">${Object.entries(SEASON_SORTS).map(([k, l]) => `<option value="${k}" ${season.sort === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <span class="sn-tools">${[['score', 'fa-ranking-star', `1차 vs 2차 성적표 ${SC.list.length}`], ['link', 'fa-link', `안 이어진 광고 잇기 ${D.unmatched.length}`]].map(([k, ic, l]) => `<button class="filter-tab ${season.panel === k ? 'active' : ''}" onclick="season.panel=season.panel==='${k}'?'':'${k}';renderSeason()"><i class="fa-solid ${ic}"></i> ${l}</button>`).join('')}
        <button class="filter-tab" onclick="seasonXlsx()" title="지금 걸러진 상품 ${comma(rows.length)}개를 엑셀로"><i class="fa-solid fa-file-excel"></i> 엑셀</button></span></div>`;

  // 이번 주 할 일 (2026-12-18): 다시 켤 상품(이번 주 · 다음 주 · 그 뒤 · 처리함) + 업데이트할 상품(이번 주 · 다음 주)
  const stBtns = r => `<span class="sn-acts" onclick="event.stopPropagation()">${Object.entries(SEASON_ST).map(([k, [, l]]) => `<button class="${r.st === k ? 'on' : ''}" onclick="seasonSt(${r.no},'${k}')">${l}</button>`).join('')}</span>`;
  const who = r => r.st && (r.stBy || r.stAt) ? `${esc(r.stBy)}${r.stBy && r.stAt ? ' · ' : ''}${r.stAt ? fmtMD(new Date(Date.parse(r.stAt) + 9 * 3600e3).toISOString().slice(0, 10)) : ''}` : '';
  const T = D.rows.filter(r => r.re), TB = { w0: T.filter(r => !r.st && r.re.wk <= D.cur), w1: T.filter(r => !r.st && r.re.wk === D.cur + 1), later: T.filter(r => !r.st && r.re.wk > D.cur + 1), done: D.rows.filter(r => r.st) };
  TB.w0.sort((a, b) => b.q4[0] - a.q4[0]); TB.w1.sort((a, b) => b.q4[0] - a.q4[0]); TB.later.sort((a, b) => a.re.wk - b.re.wk); TB.done.sort((a, b) => (b.stAt || '').localeCompare(a.stAt || ''));
  const card = r => `<div class="sn-card" onclick="seasonJump(${r.no})"><b>${seasonStockTag(r.no)}${esc(coreName(r.name))}</b>
      <span>${r.last ? `${r.firstDay ? fmtMD(r.firstDay) + (r.firstX ? '' : '쯤') : fmtMD(seasonWkDay(r.last.from)) + '쯤'} 켬 · ROAS ${seasonPct(seasonRoas(r.last.v, r.last.sp))} · ${r.offDay ? fmtMD(r.offDay) + ' 꺼짐' : seasonWkLabel(r.offWk) + '쯤 꺼짐'}` : '아직 안 켠 상품'}</span>
      <span>${r.re ? `<b class="sn-re-t">다시 켤 날 ${seasonReTxt(r.re, D.cur)}</b>${r.re.auto ? '' : ' (팀이 정함)'} · ` : ''}최근 4주 판매 ${comma(r.q4[0])}개${r.hasLy ? ` (작년 ${comma(r.q4[1])}개)` : ''}</span>
      ${r.memo ? `<span class="sn-memo-t"><i class="fa-regular fa-note-sticky"></i> ${esc(r.memo)}</span>` : ''}${stBtns(r)}${who(r) ? `<span>${who(r)}</span>` : ''}</div>`;
  const tb = TB[season.todo] || TB.w0, tseg = [['w0', '이번 주'], ['w1', '다음 주'], ['later', '그 뒤'], ['done', '처리함']];
  const cut = seasonAddDays(todayStr(0), -SEASON_CFG.upSkip), upW = r => r.rec && !r.allYear && !(r.date && r.date >= cut) ? r.rec.w - 1 : null;
  const UB = { w0: D.rows.filter(r => upW(r) === D.cur), w1: D.rows.filter(r => upW(r) === D.cur + 1) }; for (const L of Object.values(UB)) L.sort((a, b) => Math.max(b.qLy, b.qTy) - Math.max(a.qLy, a.qTy));
  const ucard = r => `<div class="sn-card" onclick="seasonJump(${r.no})"><b>${esc(coreName(r.name))}</b>
      <span>${seasonWkDay(r.rec.lyW).slice(2, 4)}년 ${seasonWkLabel(r.rec.lyW)}부터 판매가 붙음${r.rec.instant ? ' (올리자마자)' : ''}</span>
      <span>지난 시즌 판매 ${comma(Math.max(r.qLy, r.qTy))}개 · ${r.selling ? (r.date ? `${fmtYMD(r.date)} ${r.dateAuto ? '등록' : '업데이트'}` : '판매 중') : '지금은 판매 안 함'}</span></div>`;
  const ub = UB[season.up] || UB.w0, more = (L, key, fn) => L.length ? `<div class="sn-cards">${L.slice(0, season[key] ? 999 : 8).map(fn).join('')}</div>${L.length > 8 ? `<button class="btn-ghost" style="padding:2px 10px;font-size:.72rem;margin-top:8px;" onclick="season.${key}=!season.${key};renderSeason()">${season[key] ? '접기' : `${L.length}개 모두 보기`}</button>` : ''}` : '<div class="sn-sub" style="padding:4px 2px;">해당하는 상품이 없어요.</div>';
  const again = `<div class="sn-again"><div class="sn-again-h"><b><i class="fa-solid fa-list-check"></i> 이번 주 할 일</b><span>다시 켤 상품 ${TB.w0.length}개 · 업데이트할 상품 ${UB.w0.length}개${season.stockBusy ? ' · <i class="fa-solid fa-spinner fa-spin"></i> 품절 확인 중…' : ''}</span></div>
      <div class="sn-todo-h"><b><i class="fa-solid fa-rotate-right"></i> 다시 켤 상품</b><span class="ag-seg">${tseg.map(([k, l]) => `<button class="${season.todo === k ? 'on' : ''}" onclick="season.todo='${k}';season.all=false;renderSeason()">${l} ${TB[k].length}</button>`).join('')}</span>
        <span class="sn-sub">시즌 전·간절기에 한 번 켰다가 ROAS ${seasonPct(SEASON_CFG.weak)} 미만으로 꺼진 상품 · 지금 시즌 중이면 꺼진 날 ${SEASON_CFG.reGap}일 뒤, 시즌 전이면 시즌 시작 주 · 표시를 누르면 '처리함'으로 옮겨져요</span></div>
      ${more(tb, 'all', card)}
      <div class="sn-todo-h" style="margin-top:14px;"><b><i class="fa-solid fa-arrow-up-from-bracket"></i> 업데이트할 상품</b><span class="ag-seg">${[['w0', '이번 주'], ['w1', '다음 주']].map(([k, l]) => `<button class="${season.up === k ? 'on' : ''}" onclick="season.up='${k}';season.upAll=false;renderSeason()">${l} ${UB[k].length}</button>`).join('')}</span>
        <span class="sn-sub">지난 시즌에 판매가 붙기 시작한 주의 한 주 전 · 업데이트 날짜를 적으면 목록에서 빠져요 (최근 ${SEASON_CFG.upSkip}일 안에 올린 상품은 제외)</span></div>
      ${more(ub, 'upAll', ucard)}</div>`;

  const tr = r => { const ag = SEASON_AGAIN[r.again], rc = r.rec;
    return `<tr id="sn-r-${r.no}" class="${season.open === r.no ? 'sn-open' : ''}">
      <td style="text-align:left;"><div class="sn-prod" onclick="seasonOpen(${r.no})" title="눌러서 주별 판매·광고 기록 보기">${r.image ? `<img src="${esc(r.image)}" loading="lazy" alt="">` : '<span class="sn-noimg"></span>'}
        <div><b>${esc(coreName(r.name))}</b>${seasonStockTag(r.no)}${r.cat.length ? `<div class="sn-cat">${r.cat.map(m => esc(m.name) + (m.subs.length ? ' › ' + m.subs.map(x => esc(x.name)).join(', ') : '')).join(' · ')}</div>` : ''}<div class="sn-sub">${[r.created ? fmtYMD(r.created) + ' 등록' : '', r.selling ? '' : '지금은 판매 안 함'].filter(Boolean).join(' · ')}</div></div></div></td>
      <td><span class="sn-ss ${r.seasonsAuto ? 'auto' : ''}" title="${r.seasonsAuto ? '자동 추정 — 눌러서 고치면 팀 전체에 저장돼요' : '팀이 고른 계절'}">${SEASONS.map(s => `<button class="${r.seasons.includes(s) ? 'on' : ''}" onclick="seasonTog(${r.no},'${s}')">${s}</button>`).join('')}</span></td>
      <td><select class="inp sn-kind ${r.kindAuto ? 'auto' : ''}" onchange="seasonEdit(${r.no},{k:this.value})"><option value="">${r.kindAuto && r.kind ? `추정: ${r.kind === 're' ? '재진행' : '신규'}` : '—'}</option><option value="re" ${!r.kindAuto && r.kind === 're' ? 'selected' : ''}>재진행</option><option value="new" ${!r.kindAuto && r.kind === 'new' ? 'selected' : ''}>신규 업데이트</option></select>
        <input type="date" class="inp sn-date ${r.dateAuto ? 'auto' : ''}" value="${esc(r.date)}" max="${todayStr(0)}" title="${r.dateAuto ? (r.date ? '카페24 등록일 (자동) — 재진행한 날로 고칠 수 있어요' : '재진행·업데이트한 날을 적어 주세요') : '팀이 적은 날짜'}" onchange="seasonEdit(${r.no},{d:this.value})" /></td>
      <td class="ctr"><b>${r.n}번</b>${r.on ? `<div><span class="status-badge badge-green" title="본 세트 ${r.nMain}개 중 ${r.nMainOn}개, 테스트 세트(이름 끝이 _test) ${r.nTest}개 중 ${r.nTestOn}개가 지금 켜져 있어요">${!r.nTest ? `켜짐 ${r.nMainOn}/${r.nMain}` : !r.nMain ? `테스트 켜짐 ${r.nTestOn}/${r.nTest}` : r.nMainOn ? `본 세트 ${r.nMainOn}/${r.nMain}` : '테스트만 켜짐'}</span></div>${r.nMain && r.nTest ? `<div class="sn-sub sn-when">${r.nMainOn ? '' : `본 세트 0/${r.nMain} · `}테스트 ${r.nTestOn}/${r.nTest}</div>` : ''}`
        : r.n ? `<div class="sn-off">${r.sets.length > 1 ? r.sets.length + '개 다 꺼짐' : '꺼짐'}</div>${r.nMain && r.nTest ? `<div class="sn-sub sn-when">본 세트 ${r.nMain} · 테스트 ${r.nTest}</div>` : ''}` : '<div class="sn-sub">안 켬</div>'}${r.firstDay ? `<div class="sn-sub sn-when">${fmtMD(r.firstDay)}${r.firstX ? '' : '쯤'} 처음 켬</div>` : ''}${!r.on && r.n ? `<div class="sn-sub sn-when">${r.offDay ? fmtMD(r.offDay) : seasonWkLabel(r.offWk) + '쯤'} 꺼짐</div>` : ''}${ag ? `<div><span class="status-badge ${ag[0]}" style="margin-top:3px;">${ag[1]}</span></div>` : ''}</td>
      <td class="num">${r.last ? `<b style="color:${myRoasColor(seasonRoas(r.last.v, r.last.sp))};">${seasonPct(seasonRoas(r.last.v, r.last.sp))}</b><div class="sn-sub">${won(r.last.sp)} · ${comma(r.last.p)}건</div>` : '—'}</td>
      <td class="sn-re">${!r.on && r.n && r.selling ? `<input type="date" class="inp sn-date ${!r.re || r.re.auto ? 'auto' : ''}" style="margin-top:0;" value="${r.re ? esc(r.re.day) : ''}" title="${r.re ? (r.re.auto ? '자동으로 잡은 다시 켤 날짜 — 고치면 팀 전체에 저장돼요' : '팀이 정한 날짜 — 지우면 자동으로 돌아가요') : '다시 켤 날짜를 적어 두면 그 주의 할 일에 올라와요'}" onchange="seasonMark(${r.no},{rd:this.value})" />
        <select class="inp sn-kind" style="margin-top:3px;" onchange="seasonMark(${r.no},{st:this.value})"><option value="">처리 표시 —</option>${Object.entries(SEASON_ST).map(([k, [, l]]) => `<option value="${k}" ${r.st === k ? 'selected' : ''}>${l}</option>`).join('')}</select>${who(r) ? `<div class="sn-sub">${who(r)}</div>` : ''}` : ''}
        <input class="inp sn-memo" maxlength="200" placeholder="메모" value="${esc(r.memo)}" title="${esc(r.memo)}" onchange="seasonEdit(${r.no},{m:this.value.trim()})" /></td>
      <td class="num">${r.adLy.sp > 0 ? `<b style="color:${myRoasColor(r.adLy.roas)};">${seasonPct(r.adLy.roas)}</b><div class="sn-sub">${won(r.adLy.sp)} · ${comma(r.adLy.p)}건</div>${r.adLy.best.length ? `<div class="sn-sub">${r.adLy.best.map(k => k + '월').join('·')}에 많이 팔림</div>` : ''}` : '<span class="sn-sub">기록 없음</span>'}</td>
      <td class="num"><b>${comma(r.q4[0])}</b><div class="sn-sub">작년 ${comma(r.q4[1])}</div></td>
      <td class="sn-rec" style="text-align:left;">${r.allYear ? '<span class="sn-sub">연중 판매</span>' : rc ? `<b>${seasonWkLabel(rc.w - 1)}</b> <span class="sn-sub">${rc.weeks - 1 > 0 ? `${rc.weeks - 1}주 뒤` : rc.weeks - 1 === 0 ? '이번 주' : r.inNow ? '지금 시즌 중' : '지남'}</span><div class="sn-sub">${seasonWkDay(rc.lyW).slice(2, 4)}년 ${seasonWkLabel(rc.lyW)}부터 붙음${rc.instant ? ' · 올리자마자 붙음(더 일찍도 가능)' : ''}</div>` : '<span class="sn-sub">작년 기록 없음</span>'}</td></tr>${season.open === r.no ? seasonDetail(r, D) : ''}`; };
  const thead = `<thead><tr><th style="text-align:left;">상품</th><th>계절</th><th>구분 · 업데이트 날짜</th><th title="업데이트 날짜 뒤로 광고를 켠 횟수 (날짜가 없으면 최근 26주). 한 주를 통째로 쉬었다 다시 켜면 한 번 더 셉니다. 본 세트 1/3 = 테스트(이름 끝이 _test)가 아닌 세트 3개 중 1개가 지금 켜짐. 처음 켬 = 그중 가장 먼저 켠 세트의 날짜">광고 켠 횟수</th><th class="num" title="가장 최근에 켰던 기간의 ROAS (클릭 후 7일)">최근 켠 기간</th><th title="다시 켤 날짜(자동, 고칠 수 있음) · 처리 표시 · 메모 — 광고가 꺼져 있는 상품에만 날짜·표시가 나와요">다시 켜기 · 메모</th><th class="num" title="52~103주 전 광고: ROAS · 지출 · 구매 · 구매가 많았던 달">작년 광고</th><th class="num" title="지난 4주 판매 수량 / 작년 같은 4주">최근 4주 판매</th><th style="text-align:left;" title="작년에 판매가 붙기 시작한 주의 한 주 전">올해 업데이트 추천</th></tr></thead>`;
  const at = [season.ads.fetched_at, season.sales.fetched_at].filter(Boolean).sort()[0];
  box.innerHTML = keep + err + (season.sales.partial ? `<div class="info-bar" style="color:#b45309;margin-bottom:12px;"><i class="fa-solid fa-triangle-exclamation"></i> 카페24가 지금 최근 판매를 못 주고 있어요 — 최근 2~3주 판매는 빠져 있을 수 있어요 (${esc(season.sales.partial)})</div>` : '') + (season.ads.partial ? `<div class="info-bar" style="color:#b45309;margin-bottom:12px;"><i class="fa-solid fa-triangle-exclamation"></i> Meta가 지금 최근 기록을 못 주고 있어요 — 최근 2~3주 광고와 켜짐 표시는 빠져 있을 수 있어요 (${esc(season.ads.partial)})</div>` : '')
    + (season.saveErr && season.pend.size ? `<div class="info-bar" style="color:#b45309;margin-bottom:12px;"><i class="fa-solid fa-triangle-exclamation"></i> 방금 바꾼 ${season.pend.size}개가 아직 저장되지 않았어요 (${esc(season.saveErr)}) <button class="btn-ghost" style="padding:1px 9px;font-size:.68rem;" onclick="seasonSave()">다시 저장</button></div>` : '')
    + again + head + panel + `<div class="my-h"><b>상품 ${comma(rows.length)}개</b><span>${season.loading ? '<i class="fa-solid fa-spinner fa-spin"></i> 새로 받는 중… ' : ''}${season.saving ? '저장 중… ' : ''}상품을 누르면 주별 판매·광고 기록이 열려요</span></div>
    <div class="table-wrap"><table class="my-table sn-table">${thead}<tbody>${shown.map(tr).join('') || '<tr><td colspan="9" style="color:#9ca3af;">조건에 맞는 상품이 없어요</td></tr>'}</tbody></table></div>
    ${rows.length > shown.length ? `<div style="text-align:center;margin-top:10px;"><button class="btn-ghost" onclick="season.limit+=100;renderSeason()">더 보기 (${comma(rows.length - shown.length)}개 남음)</button></div>` : ''}
    <datalist id="sn-prods">${season.panel === 'link' ? D.rows.map(r => `<option value="${esc(r.name)}"></option>`).join('') : ''}</datalist>
    <datalist id="sn-unm">${D.unmatched.map(u => `<option value="${esc(u.name)}">${won(u.sp)} · ROAS ${seasonPct(u.roas)}</option>`).join('')}</datalist>
    <div class="info-bar" style="margin-top:14px;"><i class="fa-regular fa-clock"></i> <span>${at ? seasonAgo(Date.parse(at)) + ' 기준 · ' : ''}<b>보기 전용</b> — 여기서 광고가 켜지거나 꺼지지 않아요 · 분류 = 쇼핑몰 메뉴의 대분류 › 중분류(카페24에서 읽어 옴, 여기서 못 고침) · 계절·구분·날짜는 누가 고치든 팀 전체에 저장 (흐린 값 = 자동 추정) · 광고 켠 횟수 = 업데이트 날짜 뒤로 켠 횟수, 한 주를 통째로 쉬었다 다시 켜면 한 번 더 · 본 세트 1/3 = 테스트(이름 끝 _test) 아닌 세트 3개 중 1개 켜짐(상품을 누르면 세트별 켠 날·꺼진 날) · 품절 표시는 할 일에 오른 상품과 펼쳐 본 상품만 확인 · 다시 켤 날짜 = 지금 시즌 중이면 꺼진 날 14일 뒤, 시즌 전이면 시즌 시작 주(고칠 수 있음) · 구매·ROAS = 클릭 후 7일 · 작년 = 52~103주 전, 같은 주끼리 비교 · 시즌 중 = 작년 그 주 판매가 최고 주의 30% 이상(작년 기록이 없으면 고른 계절의 달) · 업데이트 추천 = 작년에 판매가 붙기 시작한 주의 한 주 전</span></div>`;
}
let seasonQT = 0;
function seasonQ(v) { season.f.q = v; clearTimeout(seasonQT); seasonQT = setTimeout(() => { season.limit = 100; renderSeason(); const el = $('sn-q'); if (el) { el.focus(); el.setSelectionRange(v.length, v.length); } }, 250); }
function seasonJump(no) {   // 위 카드 → 표에 그 상품만 남기고 펼친다
  const r = seasonData().rows.find(x => x.no === no); if (!r) return;
  season.f = { c: '', c2: '', s: '', k: '', ad: '', q: coreName(r.name) }; season.open = no; season.panel = ''; renderSeason(); seasonStockLoad([no]);
  const el = $('sn-r-' + no); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
