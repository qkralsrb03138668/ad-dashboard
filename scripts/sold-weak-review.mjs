// 실판매 약한 세트 OFF 후보 규칙(2026-12-04, admgrAdjCalc ⑦) 2주 점검 — 읽기만 한다. 예약 작업 'sold-weak-review'가 12/18에 한 번 돌린다.
//   node scripts/sold-weak-review.mjs [앞주 시작 앞주 끝 뒷주 시작 뒷주 끝]   (기본 12/04~12/10 · 12/11~12/17, 끝은 어제까지로 자름)
// ponytail: 한 번 쓰고 버리는 점검 — 확인이 끝나면 이 파일과 예약 작업을 지워도 된다
const { call } = await import('./api.mjs');
const BASE = ['2026-11-27', '2026-12-03'];   // 규칙 넣기 직전 7일
const IDS = { '120249443575530775': '파울로 P1 다나대표', '120249454620960775': '파울로 P2 인스타', '120249454616930775': '파울로 P7 인스타', '120249454767260775': '옥스포드 R1 인스타', '120249488451230775': '스노우 래빗 P4 인스타' };
const PRODS = ['파울로 후드 핸드메이드 코트', '옥스포드 더블 핸드메이드 하프 코트', '스노우 래빗 퍼 벨티드 핸드메이드 코트', '르노 캐시미어 니트 콤비 패딩'];
const kst = t => new Date(new Date(t).getTime() + 9 * 3600e3).toISOString(), yday = kst(Date.now() - 864e5).slice(0, 10), today = kst(Date.now()).slice(0, 10);
const a = process.argv.slice(2), WIN = [[a[0] || '2026-12-04', a[1] || '2026-12-10'], [a[2] || '2026-12-11', a[3] || '2026-12-17']].map(([s, e]) => [s, e > yday ? yday : e]).filter(([s, e]) => s <= e);
const norm = s => String(s || '').normalize('NFC').toLowerCase().replace(/[^0-9a-z가-힣]/g, ''), pkey = n => norm(String(n || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' '));
const pc = (x, y) => y > 0 ? Math.round(x / y * 100) + '%' : '-', man = v => Math.round(v / 1e4) + '만', days = ([s, e]) => (Date.parse(e) - Date.parse(s)) / 864e5 + 1;

const u = await call('meta-ads', { action: 'usage' });
if (u.body?.cooldown_until || (u.body?.usage_pct || 0) > 50) { console.log('Meta 사용량 한도 때문에 지금은 못 돌려요:', JSON.stringify(u.body)); process.exit(0); }
const idx = ((await call('cafe24-perf', { action: 'products' })).body.rows || []).filter(p => p.name && p.price > 0).map(p => ({ n: pkey(p.name), name: p.name.replace(/\([^)]*\)/g, '').trim() })).filter(p => p.n.length >= 3).sort((x, y) => y.n.length - x.n.length);

async function period([s, e]) {   // 기간 하나: 계정 합계 · 카페24 합계 · 상품별 · 규칙 ⑦에 걸리는 세트
  const h = await call('meta-ads', { action: 'hierarchy', preset: 'custom', since: s, until: e }), c = await call('cafe24-perf', { action: 'performance', start_date: s, end_date: e });
  if (h.status !== 200 || c.status !== 200) throw new Error(`조회 실패 ${s}~${e}: meta ${h.status} cafe24 ${c.status}`);
  const sets = h.body.campaigns.flatMap(x => (x.adsets || []).map(z => ({ ...z, cbo: x.budget > 0 || x.budget_life > 0 }))).filter(z => z.spend > 0);
  const acc = sets.reduce((o, z) => ({ sp: o.sp + z.spend, v: o.v + (z.value || 0), v7: o.v7 + (z.value_7d || 0), p: o.p + (z.purchases || 0) }), { sp: 0, v: 0, v7: 0, p: 0 });
  const sold = new Map(); let cq = 0, ca = 0; for (const r of c.body.rows || []) { const k = pkey(r.product_name), o = sold.get(k) || { q: 0, a: 0 }; o.q += r.paid_qty || 0; o.a += r.order_amount || 0; sold.set(k, o); cq += r.paid_qty || 0; ca += r.order_amount || 0; }
  const P = new Map(); for (const z of sets) { const n = norm(z.name), p = idx.find(x => n.includes(x.n)); if (!p) continue; z.pk = p.n; const o = P.get(p.n) || { name: p.name, sp: 0, p: 0 }; o.sp += z.spend; o.p += z.purchases || 0; P.set(p.n, o); }
  const weak = sets.filter(z => { if (z.cbo || !z.pk || !((z.purchases || 0) >= 5 || z.spend >= 50000)) return false; const o = P.get(z.pk), q = (sold.get(z.pk) || { q: 0 }).q; return o.p >= 10 && q < o.p * 0.5 && (z.value_7d || 0) / z.spend < 4.5; });
  return { s, e, trunc: h.body.truncated, acc, cq, ca, sold, P, weak, byId: new Map(sets.map(z => [z.id, z])) };
}
const line = (t, r) => console.log(`${t} ${r.s.slice(5)}~${r.e.slice(5)}(${days([r.s, r.e])}일)${r.trunc ? ' [잘림 주의]' : ''}: 하루 광고비 ${man(r.acc.sp / days([r.s, r.e]))} · Meta ROAS ${pc(r.acc.v, r.acc.sp)} · 클릭7일 ROAS ${pc(r.acc.v7, r.acc.sp)} · 카페24 하루 ${man(r.ca / days([r.s, r.e]))}(${Math.round(r.cq / days([r.s, r.e]))}개) · 카페24 매출÷광고비 ${pc(r.ca, r.acc.sp)}`);

const B = await period(BASE), R = []; for (const w of WIN) R.push(await period(w));
console.log('## 1. 계정 전체 (기준 vs 그 뒤)'); line('기준', B); R.forEach((r, i) => line(i ? '뒷주' : '앞주', r));

console.log('\n## 2. 12/4 OFF 후보 5개 — 실제로 껐는지');
const [se, bh, now] = await Promise.all([call('meta-ads', { action: 'statusevents', start_date: '2026-12-04', end_date: today }), call('meta-ads', { action: 'budgethistory', start_date: '2026-12-04', end_date: today }), call('meta-ads', { action: 'hierarchy', preset: 'today' })]);
const cur = new Map((now.body.campaigns || []).flatMap(x => (x.adsets || []).map(z => [z.id, z])));
for (const [id, nm] of Object.entries(IDS)) {
  const ev = [...(se.body.events || []).filter(x => x.id === id).map(x => [x.time, x.on ? '켬' : '끔']), ...(bh.body.events || []).filter(x => String(x.object_id) === id).map(x => [x.time, `예산 ${x.old_value}→${x.new_value}`])].sort((x, y) => String(x[0]).localeCompare(String(y[0]))).map(([t, x]) => `${kst(t).slice(5, 16).replace('T', ' ')} ${x}`);
  const c = cur.get(id), b = B.byId.get(id);
  console.log(`- ${nm}: 지금 ${c && c.status === 'ACTIVE' ? `켜짐 · 일예산 ${c.budget}` : '꺼짐'} | 변경 기록: ${ev.join(' / ') || '없음'} | 기준 7일 ${man(b ? b.spend : 0)} ${b ? pc(b.value, b.spend) : '-'}(클릭7일 ${b ? pc(b.value_7d, b.spend) : '-'})` + R.map(r => { const z = r.byId.get(id); return ` | ${r.s.slice(5)}~: ${z ? `${man(z.spend)} ${pc(z.value, z.spend)}(클릭7일 ${pc(z.value_7d, z.spend)})` : '지출 없음'}`; }).join(''));
}

console.log('\n## 3. 그 상품들 카페24 판매 개수 (하루 평균) · 광고비');
for (const p of PRODS) { const k = pkey(p), f = r => `${((r.sold.get(k) || { q: 0 }).q / days([r.s, r.e])).toFixed(1)}개/일 · 광고비 ${man(((r.P.get(k) || { sp: 0 }).sp) / days([r.s, r.e]))}/일`; console.log(`- ${p}: 기준 ${f(B)}` + R.map(r => ` → ${r.s.slice(5)}~ ${f(r)}`).join('')); }

console.log('\n## 4. 규칙 조건에 걸리는 세트 (그 기간 기준: 상품 Meta 10건↑ · 카페24 판매 < 절반 · 클릭7일 450% 미만 · 그 기간에 꺼진 세트도 포함) → 다음 기간 성적');
[B, ...R].forEach((r, i, A) => { const nx = A[i + 1]; console.log(`[${r.s.slice(5)}~${r.e.slice(5)}] ${r.weak.length}개`);
  for (const z of r.weak.sort((x, y) => y.spend - x.spend)) { const n = nx && nx.byId.get(z.id), o = r.P.get(z.pk), q = (r.sold.get(z.pk) || { q: 0 }).q;
    console.log(`  - ${z.name} | ${man(z.spend)} ${pc(z.value, z.spend)}(클릭7일 ${pc(z.value_7d, z.spend)}) · 상품 Meta ${o.p}건/카페24 ${q}개${nx ? ` → 다음: ${n ? `${man(n.spend)} ${pc(n.value, n.spend)}(클릭7일 ${pc(n.value_7d, n.spend)})` : '지출 없음(꺼짐)'}` : ''}`); } });

if (R.length) { const L = R[R.length - 1], d0 = days(BASE), d1 = days([L.s, L.e]);
  console.log(`\n## 5. 기준 대비 하루 광고비가 가장 많이 늘어난 상품 5개 (${L.s.slice(5)}~${L.e.slice(5)})`);
  [...L.P].map(([k, o]) => ({ name: o.name, d: o.sp / d1 - ((B.P.get(k) || { sp: 0 }).sp) / d0, sp: o.sp / d1, q: (L.sold.get(k) || { q: 0 }).q / d1 })).sort((x, y) => y.d - x.d).slice(0, 5).forEach(x => console.log(`- ${x.name}: 하루 ${man(x.sp)} (+${man(x.d)}) · 카페24 ${x.q.toFixed(1)}개/일`)); }
else console.log('\n(아직 12/4 이후 끝난 날이 없어 비교할 기간이 없어요)');
