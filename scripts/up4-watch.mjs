// 2026-12-14 사용자가 규칙 밖으로 직접 증액한 테스트 세트 4개 — 증액 뒤에도 효율이 유지되는지 점검. 읽기만 한다.
//   node scripts/up4-watch.mjs      예약 작업 'up4-watch-2d'(12/17) · 'up4-watch-7d'(12/22)가 한 번씩 돌린다.
// 증액 전 = 12/11~12/13(벨벳라이크는 12/13 시작) · 증액 뒤 = 증액한 다음 날부터 어제까지 꽉 찬 날. 증액 시각·금액은 Meta 예산 이력에서 읽는다.
// ponytail: 한 번 쓰고 버리는 점검 — 확인이 끝나면 이 파일과 예약 작업을 지워도 된다
const { call } = await import('./api.mjs');
const IDS = { '120249906424780775': '펄 윈터 원피스+르델 블라우스 P1 인스타', '120249923947150775': '포브 퍼 후드 집업 자켓 R2 착용컷', '120249962190780775': '벨벳라이크 코듀로이 기모 팬츠 R2 착용컷', '120249924094820775': '빌라 후드 케이블 니트 R1 인스타' };
const FROM = '2026-12-11', UP_FROM = '2026-12-14', BASE_BUDGET = 15000;
const kst = t => new Date(new Date(t).getTime() + 9 * 3600e3).toISOString(), today = kst(Date.now()).slice(0, 10);
const addDay = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
const pc = (v, sp) => sp > 0 ? Math.round(v / sp * 100) + '%' : '-', won = v => Math.round(v).toLocaleString('ko-KR');
const sum = (rows) => rows.reduce((o, x) => ({ sp: o.sp + x.sp, p: o.p + x.p, v: o.v + x.v, v7: o.v7 + x.v7, n: o.n + (x.sp > 0 ? 1 : 0) }), { sp: 0, p: 0, v: 0, v7: 0, n: 0 });

const u = await call('meta-ads', { action: 'usage' });
if (u.body?.cooldown_until || (u.body?.usage_pct || 0) > 50) { console.log('Meta 사용량 한도 때문에 지금은 못 돌려요:', JSON.stringify(u.body)); process.exit(0); }

const bh = await call('meta-ads', { action: 'budgethistory', start_date: UP_FROM, end_date: today });
if (bh.status !== 200) { console.log('예산 이력 조회 실패:', bh.status, JSON.stringify(bh.body).slice(0, 200)); process.exit(0); }
const ev = (bh.body.events || []).filter(e => IDS[e.object_id] && e.old_value > 0 && e.new_value > 0).sort((a, b) => new Date(a.time) - new Date(b.time));

const D = new Map(), acct = new Map();   // 날짜 → 세트 id → {sp,p,v,v7} · 날짜 → 계정 합계(비교용)
let now = null;
for (let d = FROM; d <= today; d = addDay(d, 1)) {
  const h = await call('meta-ads', d === today ? { action: 'hierarchy', preset: 'today' } : { action: 'hierarchy', preset: 'custom', since: d, until: d });
  if (h.status !== 200) { console.log(`${d} 성과 조회 실패:`, h.status, JSON.stringify(h.body).slice(0, 200)); process.exit(0); }
  const sets = (h.body.campaigns || []).flatMap(c => c.adsets || []), m = new Map(), row = s => ({ sp: s.spend || 0, p: s.purchases || 0, v: s.value || 0, v7: s.value_7d || 0 });
  for (const s of sets) if (IDS[s.id]) m.set(s.id, row(s));
  D.set(d, m); acct.set(d, sum(sets.filter(s => s.spend > 0).map(row)));
  if (d === today) now = new Map(sets.filter(s => IDS[s.id]).map(s => [s.id, s]));
}
const range = (id, s, e) => { const r = []; for (let d = s; d <= e; d = addDay(d, 1)) r.push((id ? D.get(d)?.get(id) : acct.get(d)) || { sp: 0, p: 0, v: 0, v7: 0 }); return sum(r); };
const yday = addDay(today, -1);

console.log(`# 직접 증액한 테스트 세트 4개 점검 — ${today} (어제 ${yday}까지)\n`);
for (const [id, name] of Object.entries(IDS)) {
  const mine = ev.filter(e => e.object_id === id), up = mine.find(e => e.new_value > e.old_value), s = now.get(id);
  console.log(`## ${name}`);
  console.log(`지금: ${s ? `${s.status === 'ACTIVE' ? '켜짐' : '꺼짐(' + s.status + ')'} · 일예산 ${won(s.budget || 0)}원${/test/i.test(s.name) ? '' : ' · 이름에서 test 빠짐(운영으로 넘어감)'}` : '오늘 목록에 없음(꺼졌거나 지출 0)'}`);
  console.log(`예산 변경 기록: ${mine.length ? mine.map(e => `${kst(e.time).slice(5, 16).replace('T', ' ')} ${won(e.old_value)}→${won(e.new_value)}`).join(' · ') : `없음 — 12/14 이후 증액 기록이 안 보여요(일예산 ${won(BASE_BUDGET)}원 그대로)`}`);
  for (let d = FROM; d <= today; d = addDay(d, 1)) { const x = D.get(d).get(id); if (x && x.sp > 0) console.log(`  ${d.slice(5)}${d === today ? '(오늘·진행 중)' : ''}: 지출 ${won(x.sp)} · 구매 ${x.p}건 · ROAS ${pc(x.v, x.sp)} · 클릭 ROAS ${pc(x.v7, x.sp)}`); }
  const b = range(id, FROM, '2026-12-13');
  console.log(`증액 전(12/11~12/13, 지출 있던 ${b.n}일): 하루 지출 ${won(b.sp / (b.n || 1))} · 구매 ${b.p}건 · ROAS ${pc(b.v, b.sp)} · 클릭 ROAS ${pc(b.v7, b.sp)}`);
  if (!up) { console.log(''); continue; }
  const upDay = kst(up.time).slice(0, 10), aS = addDay(upDay, 1);
  if (aS > yday) { console.log(`증액 뒤: 증액일(${upDay.slice(5)}) 다음 날부터 세는데 아직 꽉 찬 날이 없어요.\n`); continue; }
  const a = range(id, aS, yday), c = range(null, aS, yday);
  console.log(`증액 뒤(${aS.slice(5)}~${yday.slice(5)}, 지출 있던 ${a.n}일): 하루 지출 ${won(a.sp / (a.n || 1))}(증액 전의 ${b.sp > 0 && a.n ? (a.sp / a.n / (b.sp / b.n)).toFixed(1) : '-'}배) · 구매 ${a.p}건 · ROAS ${pc(a.v, a.sp)} · 클릭 ROAS ${pc(a.v7, a.sp)}`);
  console.log(`같은 날 계정 전체 ROAS ${pc(c.v, c.sp)} (비교용) · 판정 선: 550% 이상 유지 / 450~550% 애매 / 450% 미만 되돌리기 검토${a.p < 5 ? ' · 구매 5건 미만이라 표본이 작아요' : ''}\n`);
}
const b = range(null, FROM, '2026-12-13'); console.log(`참고 — 계정 전체 12/11~12/13 ROAS ${pc(b.v, b.sp)} · 하루 광고비 ${won(b.sp / 3)}원`);
