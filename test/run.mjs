// 핵심 흐름 자동 검사 — `node test/run.mjs` (2026-09-08 1단계)
//   ① CSV 업로드(Meta 내보내기 파싱·소재 자동 생성·같은 날짜 덮어쓰기)
//   ② 소재 등록(파일명 → 카페24 상품 매칭: 자동/중복/실패/기억한 선택)
//   ③ 판매 성과(행 계산·반품 사유 분류·동반 반품 귀속)
//   + 유틸(집계·이스케이프·URL 가드)
// 브라우저 없이 돌린다: index.html의 <script>를 가짜 document/localStorage 위에서 로드.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const root = new URL('../', import.meta.url);
const src = loadSource();

/* ── 가짜 DOM: 렌더 함수가 innerHTML을 써도 죽지 않을 만큼만 ── */
const els = {};
const el = () => ({ style: {}, dataset: {}, value: '', textContent: '', innerHTML: '', children: [], disabled: false,
  classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, insertAdjacentHTML() {}, focus() {},
  getContext: () => ({}), setSelectionRange() {}, closest: () => null, getBoundingClientRect: () => ({}), click() {} });
const document = { getElementById: id => els[id] || (els[id] = el()), querySelector: () => null, querySelectorAll: () => [],
  addEventListener() {}, createElement: () => el(), activeElement: null, body: el() };
const store = {};
const localStorage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };
const window = { addEventListener() {}, innerWidth: 1200, scrollY: 0, scrollTo() {}, DASH_CFG: {}, localStorage, location: { reload() {} } };
const ctx = { window, document, localStorage, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
  URLSearchParams, URL, Intl, FormData, AbortSignal, fetch: async () => { throw new Error('테스트에선 네트워크 없음'); },   // AbortSignal: sbCall 2분 타임아웃(2026-10-26)
  confirm: () => true, prompt: () => null, alert() {}, Image: class {}, FileReader: class {}, Blob: class {}, navigator: {} };
ctx.globalThis = ctx; ctx.self = ctx;
vm.createContext(ctx);
vm.runInContext(src, ctx, { filename: 'index.html' });
const g = name => vm.runInContext(name, ctx);   // 최상위 const/let/function 꺼내기

let n = 0;
const test = (name, fn) => { try { fn(); n++; console.log('  ✓', name); } catch (e) { console.error('  ✗', name); throw e; } };

console.log('유틸');
test('whoName: 이름 우선, 없으면 접근키→관리자 / 이메일 앞 / dnrb: 제거', () => {
  const f = g('whoName'); assert.equal(f('박민규', 'dnrb:pmk'), '박민규'); assert.equal(f(null, 'dash-key'), '관리자');
  assert.equal(f('', 'kim@x.com'), 'kim'); assert.equal(f(undefined, 'dnrb:5637ehgml'), '5637ehgml'); assert.equal(f(null, null), '');
});
test('dnrbCan: SSO 아니면 전부 허용, perms 있으면 actions만', () => {
  const f = g('dnrbCan'); localStorage.removeItem('dnrb_sso'); assert.equal(f('budget'), true);
  localStorage.setItem('dnrb_sso', JSON.stringify({ token: 't', exp: Date.now() + 60000, perms: { menus: ['home'], actions: ['creative'] } }));
  assert.equal(f('creative'), true); assert.equal(f('budget'), false); localStorage.removeItem('dnrb_sso');
});
test('dnrbSession: 만료 토큰 거부, 유효 토큰 통과', () => {
  const f = g('dnrbSession'); localStorage.setItem('dnrb_sso', JSON.stringify({ token: 't', exp: Date.now() - 1 })); assert.equal(f(), null);
  localStorage.setItem('dnrb_sso', JSON.stringify({ token: 't', id: 'u', role: 'staff', exp: Date.now() + 60000 })); assert.equal(f().id, 'u'); localStorage.removeItem('dnrb_sso');
});
test('esc: HTML 특수문자 5종', () => assert.equal(g('esc')(`<a href="x">'&`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;'));
test('safeUrl: http(s)만 통과', () => { const f = g('safeUrl'); assert.equal(f('https://a.b/c'), 'https://a.b/c'); assert.equal(f('javascript:alert(1)'), ''); assert.equal(f(''), ''); });
test('aggRows/derive: CTR·CPC·CPA·ROAS', () => {
  const a = g('aggRows')([{ spend: 1000, imp: 200, clicks: 10, purch: 2, value: 5000 }, { spend: 1000, imp: 0, clicks: 0, purch: 0, value: 0 }]);
  assert.equal(a.spend, 2000); assert.equal(a.ctr, 5); assert.equal(a.cpc, 200); assert.equal(a.cpa, 1000); assert.equal(a.roas, 2.5);
});

console.log('서버 호출 (sbCall) — 오류가 항상 사람이 읽는 문장으로');
{
  const sbCall = g('sbCall');
  window.DASH_CFG = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_ANON_KEY: 'anon' };
  const respond = (status, text) => { ctx.fetch = async () => ({ ok: status < 300, status, text: async () => text }); };
  const rejects = async (fn, re) => { let m = ''; try { await fn(); } catch (e) { m = e.message; } assert.match(m, re); };
  await (async () => {
    respond(200, '{"rows":[1]}'); assert.equal(JSON.stringify(await sbCall('f', { a: 1 })), '{"rows":[1]}');
    respond(200, '<html>maintenance</html>'); await rejects(() => sbCall('f', {}), /읽을 수 없어요/);          // 2xx인데 JSON 아님 = 오류
    respond(200, '{"error":"PIN이 틀렸어요"}'); await rejects(() => sbCall('f', {}), /PIN이 틀렸어요/);         // 우리 함수 오류 우선
    respond(404, '{"code":"NOT_FOUND","message":"Requested function was not found"}'); await rejects(() => sbCall('meta-x', {}), /'meta-x'가 아직 배포되지/);
    respond(401, '{"message":"Invalid JWT"}'); await rejects(() => sbCall('f', {}), /로그인이 필요해요/);
    respond(502, ''); await rejects(() => sbCall('f', {}), /서버 오류 \(HTTP 502\)/);
    ctx.fetch = async () => { throw new TypeError('Failed to fetch'); }; await rejects(() => sbCall('f', {}), /연결할 수 없어요 \(Failed to fetch\)/);
    n++; console.log('  ✓ sbCall: 정상 JSON·HTML 응답·함수 오류·미배포 404·401·5xx·네트워크 끊김');
  })();
  await (async () => {   // 워크스페이스(SSO) 세션 — 우리 서버 응답과 워크스페이스 verify 응답을 따로 흉내
    const sso = () => localStorage.setItem('dnrb_sso', JSON.stringify({ token: 't', id: 'u', role: 'staff', exp: Date.now() + 60000 }));
    const two = (ours, ws) => { ctx.fetch = async (url) => { const [st, tx] = String(url).includes('/functions/v1/auth') ? ws : ours; return { ok: st < 300, status: st, text: async () => tx, json: async () => JSON.parse(tx) }; }; };
    sso(); two([403, '{"error":"이 화면을 볼 권한이 없습니다"}'], [200, '{}']);
    await rejects(() => sbCall('meta-ads', {}), /권한이 없습니다/); assert.ok(localStorage.getItem('dnrb_sso'));          // 403 = 그 동작만 거절, 로그인은 그대로 (9/22 사고)
    two([401, '{"error":"로그인이 필요합니다"}'], [200, '{"id":"u"}']);
    await rejects(() => sbCall('meta-ads', {}), /잠시 안 됐어요/); assert.ok(localStorage.getItem('dnrb_sso'));           // 워크스페이스는 유효하다고 함 → 세션 유지
    two([401, '{"error":"로그인이 필요합니다"}'], [503, '']);
    await rejects(() => sbCall('meta-ads', {}), /잠시 안 됐어요/); assert.ok(localStorage.getItem('dnrb_sso'));           // 워크스페이스 장애 → 세션 유지
    two([401, '{"error":"로그인이 필요합니다"}'], [401, '{"error":"유효하지 않은 토큰"}']);
    await rejects(() => sbCall('meta-ads', {}), /워크스페이스 로그인이 만료/); assert.equal(localStorage.getItem('dnrb_sso'), null);   // 진짜 거절일 때만 폐기 + 다시 들어오는 길 안내
    localStorage.setItem('dnrb_sso', JSON.stringify({ token: 't', exp: Date.now() - 1 }));
    await rejects(() => sbCall('meta-ads', {}), /워크스페이스에서 광고 대시보드 메뉴/);                                     // 화면 켜둔 채 7일 만료
    // 경합(2026-10-27): 요청 보낼 땐 세션 없음 → 응답 401이 올 때 유효한 새 세션이 저장돼 있음 → 지우지 말고 그 토큰으로 한 번 더
    localStorage.removeItem('dnrb_sso'); let raceCalls = 0;
    ctx.fetch = async (url, init) => { raceCalls++; if (raceCalls === 1) { localStorage.setItem('dnrb_sso', JSON.stringify({ token: 'fresh', id: 'u', role: 'staff', exp: Date.now() + 60000 })); return { ok: false, status: 401, text: async () => '{"error":"로그인이 필요합니다"}' }; }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, tok: init.headers['x-dnrb-token'] }) }; };
    const r = await sbCall('meta-ads', {}); assert.equal(r.tok + ':' + raceCalls, 'fresh:2'); assert.ok(localStorage.getItem('dnrb_sso'));
    // 구조적 방지: 로그인 확인 중(AUTH.initializing)엔 요청을 보내지 않고 기다렸다가, 끝난 뒤 그때 저장된 세션 토큰으로 보낸다
    localStorage.removeItem('dnrb_sso'); vm.runInContext("AUTH.initializing = true;", ctx); let sentWith = null;
    ctx.fetch = async (url, init) => { sentWith = init.headers['x-dnrb-token'] || null; return { ok: true, status: 200, text: async () => '{"ok":true}' }; };
    setTimeout(() => { localStorage.setItem('dnrb_sso', JSON.stringify({ token: 'late', id: 'u', role: 'staff', exp: Date.now() + 60000 })); vm.runInContext("AUTH.initializing = false;", ctx); }, 250);
    await sbCall('meta-ads', {}); assert.equal(sentWith, 'late');
    localStorage.removeItem('dnrb_sso');
    localStorage.removeItem('dnrb_sso');
    n++; console.log('  ✓ sbCall(SSO): 403은 세션 유지 · 401은 워크스페이스에 다시 확인 후에만 폐기 · 만료 안내');
    // 직접 로그인 세션 만료(2026-10-06): 세션 비우고 로그인 화면 — 로그인 화면의 status(auth-admin) 호출은 다시 로그인 화면을 부르지 않는다
    const AUTH = g('AUTH'); let signedOut = 0, scope = null, refreshOk = false;
    AUTH.sb = { auth: { signOut: async (o) => { signedOut++; scope = o && o.scope; }, refreshSession: async () => ({ data: { session: refreshOk ? { access_token: 'new' } : null } }) } };
    AUTH.session = { access_token: 'old' };
    two([401, '{"error":"로그인이 필요합니다"}'], [401, '{"error":"로그인이 필요합니다"}']);   // (two의 URL 분기가 auth-admin도 '워크스페이스'로 잡으므로 같은 401로)
    await rejects(() => sbCall('meta-ads', {}), /로그인이 만료됐어요/); assert.equal(AUTH.session, null); assert.equal(signedOut, 1); assert.equal(scope, 'local');   // 갱신 실패 → 이 기기만 로그아웃
    refreshOk = true; AUTH.session = { access_token: 'old' }; let calls = 0;
    ctx.fetch = async (url, init) => { calls++; const ok = init.headers.Authorization === 'Bearer new'; return { ok, status: ok ? 200 : 401, text: async () => ok ? '{"fine":1}' : '{"error":"로그인이 필요합니다"}', json: async () => ({}) }; };
    assert.equal((await sbCall('meta-ads', {})).fine, 1); assert.equal(calls, 2); assert.equal(signedOut, 1);   // 갱신 성공 → 새 토큰으로 1회 재시도, 로그아웃 없음
    two([401, '{"error":"로그인이 필요합니다"}'], [401, '{"error":"로그인이 필요합니다"}']); AUTH.session = { access_token: 'old' }; refreshOk = false;
    await rejects(() => sbCall('auth-admin', { action: 'status' }), /로그인이 필요합니다/); assert.equal(signedOut, 1); AUTH.session = null;   // 되돌이 없음(세션 처리 안 함, 문장만)
    AUTH.sb = null;
    n++; console.log('  ✓ sbCall(직접 로그인 만료): 세션 비움·로그아웃 1회·auth-admin은 제외');
  })();
  ctx.fetch = async () => { throw new Error('테스트에선 네트워크 없음'); };
}

console.log('① CSV 업로드');
test('Meta CSV: 따옴표·쉼표·BOM, 같은 소재·같은 날 합산, 소재 자동 생성', () => {
  vm.runInContext("creatives = []; records = [];", ctx);
  const csv = '﻿광고 이름,일,지출 금액 (KRW),노출,링크 클릭,구매,구매 전환값\n'
    + '"클레르, 블라우스 A",2026-09-01,"1,000",100,10,1,50000\n'
    + '내티 원피스 B,2026-09-01,500,50,5,0,0\n'
    + '"클레르, 블라우스 A",2026-09-01,200,20,2,0,0\n';
  const res = g('parseMetaCSV')(csv);
  assert.equal(res.newCre, 2); assert.equal(res.rows, 2);
  const recs = g('records'), cres = g('creatives');
  const a = cres.find(c => c.name === '클레르, 블라우스 A');
  assert.ok(a); assert.equal(a.reg_date, '2026-09-01');
  const r = recs.find(x => x.cid === a.id);
  assert.equal(r.spend, 1200); assert.equal(r.imp, 120); assert.equal(r.clicks, 12); assert.equal(r.purch, 1); assert.equal(r.value, 50000);
});
test('Meta CSV: 다시 올리면 덮어쓰기 (중복 없음)', () => {
  const csv = '광고 이름,일,지출 금액,노출,링크 클릭,구매,구매 전환값\n내티 원피스 B,2026-09-01,900,90,9,1,10000\n';
  const res = g('parseMetaCSV')(csv);
  assert.equal(res.newCre, 0);
  const recs = g('records');
  assert.equal(recs.length, 2);
  const b = g('creatives').find(c => c.name === '내티 원피스 B');
  assert.equal(recs.find(x => x.cid === b.id).spend, 900);
});
test('CSV: 영문 헤더 + 탭 구분(TSV) 자동 감지', () => {
  const tsv = 'Ad name\tDay\tAmount spent\tImpressions\tLink clicks\tPurchases\tPurchases conversion value\nEN Ad\t2026-09-02\t300\t30\t3\t0\t0\n';
  const res = g('parseMetaCSV')(tsv);
  assert.equal(res.newCre, 1);
});
test("CSV: '광고 이름' 열 없으면 명확한 오류", () => {
  assert.throws(() => g('parseMetaCSV')('a,b\n1,2\n'), /광고 이름/);
});

console.log('② 소재 등록 — 파일명 → 상품 매칭');
{
  const reg = g('reg'); const coreName = g('coreName'), normKey = g('normKey');
  reg.products = [
    { product_no: 1, name: '(자체제작,2사이즈) 클레르 블라우스 (3 colors)' },
    { product_no: 2, name: '내티 원피스' }, { product_no: 3, name: '[리오더] 내티 원피스' },
    { product_no: 4, name: '모튼 가디건' },
  ].map(p => ({ ...p, core: coreName(p.name), key: normKey(p.name) }));
  reg.aliases = [{ core_name: '내티 원피스', product_no: 3 }];
  const regMatch = g('regMatch');
  test('fileCore: 괄호·언더바 뒤·날짜 제거', () => assert.equal(g('fileCore')('클레르 블라우스_스토리 260901 v2.mp4'), '클레르 블라우스'));
  test('정확히 1개 → 자동 선택', () => { const m = regMatch('클레르 블라우스_릴스.mp4'); assert.equal(m.pick.product_no, 1); assert.equal(m.why, 'auto'); assert.equal(m.multi, false); });
  test('같은 이름 2개 → 선택 필요, 지난번 선택(alias)을 기본으로', () => { const m = regMatch('내티 원피스_스토리.jpg'); assert.equal(m.multi, true); assert.equal(m.why, 'alias'); assert.equal(m.pick.product_no, 3); assert.equal(m.cands.length, 2); });
  test('상품 고정 문구: 저장본 있으면 채우고, 이미 문구 있거나 상품 없으면 건너뜀', () => {
    const apply = g('regApplySavedCopies');
    const rows = [
      { product: { product_no: 1 }, url: 'https://x/1', text: null },
      { product: { product_no: 2 }, url: 'https://x/2', text: null },
      { product: { product_no: 1 }, url: 'https://x/1', text: { message: '이미 있음' } },
      { product: null, text: null },
    ];
    const copies = new Map([[1, { text: { message: '저장 본문', cta: 'SHOP_NOW' } }]]);
    assert.equal(apply(rows, copies), 1);
    assert.equal(rows[0].text.message, '저장 본문'); assert.equal(rows[0].text.link, 'https://x/1'); assert.equal(rows[0].text.cta, 'SHOP_NOW'); assert.equal(rows[0].textFrom, 'saved');
    assert.equal(rows[1].text, null); assert.equal(rows[2].text.message, '이미 있음'); assert.equal(rows[3].text, null);
  });
  test('상품 먼저 고르기 파일명: 상품명_R1|P1_마진(천원 내림)_YYMMDD_test.확장자', () => {
    const fn = g('regPresetFileName'); const pr = { core: '레이스 클레르 블라우스', price: 56000, supply_price: 28000 };
    assert.equal(fn(pr, 'video', 1, 'mp4', '2026-09-11'), '레이스 클레르 블라우스_R1_28_260911_test.mp4');
    assert.equal(fn({ ...pr, price: 58000, supply_price: 29500 }, 'image', 3, 'JPG', '2026-09-11'), '레이스 클레르 블라우스_P3_28_260911_test.jpg');
    assert.equal(fn(pr, 'video', 3, 'mov', '2026-09-11', '착용컷'), '레이스 클레르 블라우스_R3_착용컷_28_260911_test.mov');
    assert.equal(fn(pr, 'video', 4, 'mp4', '2026-09-11', ' 다나 대표/인스타 '), '레이스 클레르 블라우스_R4_다나 대표 인스타_28_260911_test.mp4');
    const ver = g('regVerTag');
    assert.equal(ver('(2사이즈,여름ver.) 썸머 클레르 블라우스 (4 colors)'), '여름ver');
    assert.equal(ver('[자체제작] (봄.가을VER.) 뉴 내티 원피스 (2 colors)'), '봄.가을ver');
    assert.equal(ver('(1114 기모ver) 클레르 블라우스'), '기모ver');
    assert.equal(ver('(made,high quality) 안스 후드 집업 (3 colors)'), '');
    assert.equal(ver('포춘 오픈링 (silver)'), '');
    assert.equal(ver('(봄/가을VER.) 클래식 스탠다드 JK (3 colors)'), '봄.가을ver');
    assert.equal(ver('(가볍고시원,투포켓ver2) 스티치 원피스 (3 colors)'), '투포켓ver2');
    assert.equal(fn({ core: '썸머 클레르 블라우스', name: '(2사이즈,여름ver.) 썸머 클레르 블라우스 (4 colors)', price: 50000, supply_price: 20000 }, 'image', 1, 'jpg', '2026-09-11'), '여름ver 썸머 클레르 블라우스_P1_30_260911_test.jpg');
  });
  test('맥 파일명(NFD 자모 분리)도 자동 매칭', () => { const m = regMatch('클레르 블라우스_릴스.mp4'.normalize('NFD')); assert.equal(m.pick && m.pick.product_no, 1); assert.equal(m.why, 'auto'); });
  test('매칭 실패 → 후보 없음·pick null', () => { const m = regMatch('없는상품.jpg'); assert.equal(m.pick, null); assert.equal(m.why, 'none'); });
  test('부분 일치 → 후보 제시', () => { const m = regMatch('모튼 가디건 착용컷.jpg'); assert.equal(m.pick, null); assert.ok(m.cands.some(p => p.product_no === 4)); });
}

console.log('③ 판매 성과');
test('perfRowsFrom: 순판매량·안분 금액·반품률·원가 맵', () => {
  const r = g('perfRowsFrom')([
    { product_no: 1, product_name: ' 클레르 블라우스 ', price: 10000, supply_price: 4000, paid_qty: 10, cancel_qty: 2, order_amount: 100000 },
    { product_no: 2, product_name: '공급가 없음', price: 5000, supply_price: 0, paid_qty: 0, cancel_qty: 0, order_amount: 0 },
  ]);
  const a = r.salesData[0];
  assert.equal(a.productName, '클레르 블라우스'); assert.equal(a.salesQty, 8); assert.equal(a.salesTotal, 80000); assert.equal(a.returnRate, 20); assert.equal(a.rank, 1);
  assert.equal(r.salesData[1].salesTotal, 0); assert.equal(r.salesData[1].returnRate, 0);
  assert.equal(JSON.stringify(r.costMap['클레르 블라우스']), JSON.stringify({ supplyCost: 4000, salePrice: 10000 }));   // vm 경계 넘으면 deepEqual이 프로토타입 차이로 실패
  assert.equal(r.mappedCost, 1);
});
test('rrCat: 반품 사유 분류 (불량 > 사이즈 > 변심 순 우선)', () => {
  const rrCat = g('rrCat'), rrNorm = g('rrNorm');
  assert.equal(rrCat(rrNorm('싸이즈가 작아요 ㅠㅠ')), '사이즈·핏');
  assert.equal(rrCat(rrNorm('실밥이 튿어져서 사이즈도 안맞음')), '불량·하자');
  assert.equal(rrCat(rrNorm('그냥 마음에 안들어요')), '단순 변심');
  assert.equal(rrCat(rrNorm('')), '사유 미기재');
});
test('rrAssignShares: 단독 반품=sole, 동반 반품은 상품명 언급으로 귀속', () => {
  const items = [
    { claim: 'c1', product_no: 1, product_name: '내티 원피스', request: '길어요' },
    { claim: 'c2', product_no: 1, product_name: '내티 원피스', request: '내티 원피스는 색이 달라요' },
    { claim: 'c2', product_no: 2, product_name: '클레르 블라우스', request: '내티 원피스는 색이 달라요' },
    { claim: 'c3', product_no: 1, product_name: '내티 원피스', request: '별로예요' },
    { claim: 'c3', product_no: 2, product_name: '클레르 블라우스', request: '별로예요' },
  ];
  g('rrAssignShares')(items);
  assert.equal(items[0].share, 'sole');
  assert.equal(items[1].share, 'sole'); assert.equal(items[2].share, 'other');
  assert.equal(items[3].share, 'shared'); assert.equal(items[4].share, 'shared');
});
test('renderPerfResult: 합계 표가 그려진다', () => {
  const st = g('store'); const built = g('perfRowsFrom')([{ product_no: 1, product_name: 'A', price: 10000, supply_price: 4000, paid_qty: 10, cancel_qty: 2, order_amount: 100000 }]);
  st.salesData = built.salesData; st.costMap = built.costMap; st.netReturns = new Map(); st.netTotals = null; st.prevRanks = null;
  els.perfDateStart = { ...el(), value: '2026-09-01' }; els.perfDateEnd = { ...el(), value: '2026-09-07' };
  g('renderPerfResult')();
  const html = els['perf-result'].innerHTML;
  assert.ok(html.includes('80,000원'), '순매출'); assert.ok(html.includes('20.0%'), '취소반품률'); assert.ok(html.includes('A'));
});

console.log('④ 체크보드 계정 공유');
{
  const window_ = window; window_.DASH_CFG = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_ANON_KEY: 'anon' };
  vm.runInContext("AUTH.me = { email: 'm@x', name: '마케터', role: 'marketer' };", ctx);
  const calls = [];
  const serve = (res) => { ctx.fetch = async (url, init) => { calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null }); return { ok: true, status: 200, text: async () => JSON.stringify(res) }; }; };
  await (async () => {
    serve({ data: { types: ['릴스'], products: [{ id: 'p1', name: '서버 상품', cells: {} }] }, ver: 'v1', updated_by: '대표' });
    const changed = await g('ptPull')(true);
    assert.equal(changed, true); assert.equal(g('pt').products[0].name, '서버 상품'); assert.equal(g('ptSrv').ver, 'v1');
    assert.match(calls[0].url, /state_get&key=pt/);
    serve({ ok: true, ver: 'v2' });
    await g('ptPush')();
    assert.equal(calls[1].body.base, 'v1'); assert.equal(calls[1].body.key, 'pt'); assert.equal(g('ptSrv').ver, 'v2');
    serve({ conflict: true, data: { types: ['릴스'], products: [] }, ver: 'v3', updated_by: '대표' });
    await g('ptPush')();
    assert.equal(g('pt').products.length, 0); assert.equal(g('ptSrv').ver, 'v3');   // 충돌 → 서버 최신본으로 교체, 덮어쓰지 않음
    n++; console.log('  ✓ ptPull/ptPush: 서버 우선 · 저장 시 base 전송 · 충돌이면 최신본 교체');
  })();
  await (async () => {
    vm.runInContext("pt = ptSampleData();", ctx); calls.length = 0; serve({ ok: true, ver: 'vx' });
    await g('ptPush')(); assert.equal(calls.length, 0);   // 예시 보드는 서버로 안 감
    n++; console.log('  ✓ ptPush: 예시 보드(sample)는 전송하지 않음');
  })();
  test('ptSave: 예시 표시(sample) 제거 + 서버 전송 예약', () => {
    vm.runInContext("pt = ptSampleData();", ctx); assert.equal(g('pt').sample, true);
    g('ptSave')(); assert.equal(g('pt').sample, undefined); assert.ok(g('ptSrv').timer);
  });
  ctx.fetch = async () => { throw new Error('테스트에선 네트워크 없음'); };
}

test('admgrRepostPlan: 사본 세트만 상품명 읽어 업로드 규칙 이름으로 (순번 이어서·마진 지금 가격·옛 이름은 상품 검색)', () => {
  vm.runInContext("admgr.products = [{ no: 1, name: '(자체제작) 루즈핏 니트 (3 colors)', price: 50000, supply: 20000 }, { no: 2, name: '밍크 트임 pt (2 colors)', price: 39000, supply: 15500 }, { no: 3, name: '모튼 가디건 니트 (4 colors)', price: 42000, supply: 18000 }, { no: 4, name: '라이트 모튼 가디건 니트 (3 colors)', price: 39000, supply: 15000 }]; admgrPI = null;", ctx);
  const f = g('admgrRepostPlan');
  const all = [{ id: '1', name: '루즈핏 니트_R3_착용컷_28_250915_test' }, { id: '2', name: '루즈핏 니트_P1_인스타_28_250915_test' }, { id: '9', name: '다른 상품_R7_10_260101_test' }];
  const sets = [
    { id: '11', name: '루즈핏 니트_R2_인스타_25_251003_test - 사본', ads: [{ id: '11a', name: '루즈핏 니트_R2_인스타_25_251003_test' }, { id: '11b', name: '루즈핏 니트_R2_인스타_25_251003_test – 사본' }] },
    { id: '12', name: '루즈핏 니트_R1_25_251001_test – 사본 2', ads: [] },                                  // 소구점 없던 옛 규칙 → '끌올'
    { id: '13', name: '전환_(160이상 추천)밍크 트임 pt (2 colors)_231219 - 사본', is_video: true, ads: [{ id: '13a', name: '밍크 광고' }] },   // 옛 이름 → 상품 목록에서 찾고 R은 영상이라서
    { id: '14', name: '없는 상품_P2_9_250101_test [→CBO4] - 사본', ads: [] },
    { id: '15', name: '전환_(양기모)블린 mtm (2 colors)_231214 - 사본', ads: [] },                                // 옛 이름 + 지금 없는 상품 → 가장 긴 토막
    { id: '16', name: '1113_릴스_모카 니트 22_40,000 - 사본', ads: [] },                                           // 날짜·가격·꼬리 숫자 제거 · '릴스' → R
    { id: '17', name: '0226 모카 가디건 - 그레이 24000 - 사본', ads: [] },                                          // 앞 날짜 · ' - 색상' · 가격 제거
    { id: '18', name: '영상_라이트 모튼 가디건 니트 - 사본', ads: [{ id: '18a', name: '모튼 광고' }] },                   // 상품 2개가 걸림 → 후보 목록, 기본은 긴 이름
  ];
  const plan = f(sets, all, '2026-10-15');
  const by = Object.fromEntries(plan.map(p => [p.id, p]));
  assert.equal(by['11'].to, '루즈핏 니트_R4_인스타_30_261015_test');     // 순번: 계정 최대 R3 다음 · 마진 (50000−20000)/1000
  assert.equal(by['11a'].to + '|' + by['11b'].to, by['11'].to + '|' + by['11'].to);   // 세트 안 광고 전부 세트와 같은 이름
  assert.equal(by['12'].to, '루즈핏 니트_R5_끌올_30_261015_test');       // 같은 상품 두 번째 사본은 R5
  assert.equal(by['13'].to, '밍크 트임 pt_R1_끌올_23_261015_test');       // 전환_… 옛 이름: 상품 검색 · 영상 → R1 · 마진 (39000−15500)/1000=23
  assert.equal(by['13a'].to, by['13'].to);
  assert.equal(by['14'].to, '없는 상품_P3_끌올_9_261015_test');           // 상품 못 찾음 → 예전 마진 유지, 순번은 자기 P2 다음
  assert.equal(by['14'].name, '없는 상품_P3_끌올_9_261015_test [→CBO4]');  // 캠페인 표시는 세트명에만 유지
  assert.ok(by['14'].note.includes('상품 못 찾음'));
  assert.equal(by['15'].to, '블린 mtm_P1_끌올_0_261015_test'); assert.ok(by['15'].note.includes('상품 못 찾음'));
  // 이름이 상품명보다 짧은 옛 세트 (2026-10-27): 약어 풀기(cd→가디건) · 토막이 상품명 안에 → 후보로, 확인 안내
  vm.runInContext("admgr.products.push({ no: 7, name: '(털빠짐X) 리얼 소프트 퍼 가디건 (3 colors)', price: 48000, supply: 23000 }, { no: 8, name: '플랫 루즈핏 블루종 점퍼 (3 colors)', price: 56000, supply: 27000 }); admgrPI = null;", ctx);
  const L2 = Object.fromEntries(f([{ id: '21', name: '[1125]- 리얼 소프트 퍼cd - 사본', ads: [] }, { id: '22', name: '플랫 루즈핏 블루종 2_29_260910 - 사본', ads: [] }], all, '2026-10-27').map(p => [p.id, p]));
  assert.equal(L2['21'].to + '|' + L2['22'].to, '리얼 소프트 퍼 가디건_P1_끌올_25_261027_test|플랫 루즈핏 블루종 점퍼_P1_끌올_29_261027_test');
  assert.ok(L2['21'].note.includes('비슷한 상품') && L2['22'].note.includes('비슷한 상품'));
  assert.equal(by['16'].to, '모카 니트_R1_끌올_0_261015_test');
  assert.equal(by['17'].to, '모카 가디건_P1_끌올_0_261015_test');
  assert.equal(by['18'].to, '라이트 모튼 가디건 니트_R1_끌올_24_261015_test');       // 기본: 긴 이름(라이트 모튼) · 마진 (39000−15000)/1000
  assert.equal(by['18'].cands.map(c => c.no).join(), '4,3');
  const picked = Object.fromEntries(f(sets, all, '2026-10-15', { '18': 3 }).map(p => [p.id, p]));   // 사용자가 '모튼 가디건 니트'를 고르면
  assert.equal(picked['18'].to + '|' + picked['18a'].to, '모튼 가디건 니트_R1_끌올_24_261015_test|모튼 가디건 니트_R1_끌올_24_261015_test');
  assert.equal(plan.length, 12);
});

test('admgrCmp: 꺼진 세트는 정렬과 무관하게 맨 아래', () => {
  const f = g('admgrCmp');
  vm.runInContext("admgr.sort = [{ key: 'spend', dir: -1 }];", ctx);
  const rows = [{ id: '1', status: 'PAUSED', spend: 900, created: '2026-10-01' }, { id: '2', status: 'ACTIVE', spend: 10, created: '2026-10-02' }, { id: '3', spend: 500, created: '2026-10-03' }, { id: '4', status: 'ACTIVE', spend: 300, created: '2026-10-04' }];
  assert.equal(rows.slice().sort(f).map(r => r.id).join(), '4,2,1,3');   // 켜진 것 지출 큰 순 → 꺼진 것(PAUSED·기간 중 게재) 지출 큰 순
  vm.runInContext("admgr.sort = [];", ctx);
  assert.equal(rows.slice().sort(f).map(r => r.id).join(), '4,2,3,1');   // 기본 정렬(최근 생성)도 켜진 것 먼저
});

test('admgrBudgetTotal·알림판: 켜진 세트+CBO 예산 합, 임시 저장 반영, 상한 초과 표시', () => {
  vm.runInContext(`admgr.demo = false; admgr.data = { campaigns: [
    { id: 'c1', name: 'CBO4', status: 'ACTIVE', budget: 130000, adsets: [{ id: 's0', status: 'ACTIVE', budget: 0 }] },
    { id: 'c2', name: '테스트', status: 'ACTIVE', budget: 0, adsets: [{ id: 's1', name: 'a', status: 'ACTIVE', budget: 50000 }, { id: 's2', name: 'b', status: 'PAUSED', budget: 90000 }, { id: 's3', name: 'c', status: 'ACTIVE', budget: 20000 }] },
    { id: 'c3', name: '꺼진CBO', status: 'PAUSED', budget: 500000, adsets: [] } ] };
    for (const k of Object.keys(admgrDraft)) delete admgrDraft[k]; Object.assign(admgrDraft, { s1: 80000, s2: 10000 }); admgrAlert.cfg = { cap: 150000 };`, ctx);
  const B = g('admgrBudgetTotal')(true);
  assert.equal([B.sets, B.cbo, B.total, B.after].join(), '70000,130000,200000,230000');   // 꺼진 세트·캠페인 제외 · 임시 저장은 켜진 s1만(+30000)
  const html = g('admgrAlertPanel')();
  assert.ok(html.includes('켜진 일예산 20만원') && html.includes('상한 초과 +5만'), html);
  vm.runInContext("admgrAlert.cfg = { cap: 0 }; for (const k of Object.keys(admgrDraft)) delete admgrDraft[k];", ctx);
  const h0 = g('admgrAlertPanel')(); assert.ok(!h0.includes('상한 초과') && !h0.includes('· 상한'), h0);   // 상한 0 = 표시도 경고도 없음 ([기준] 버튼 툴팁의 '상한'은 제외)
});

test('admgrPromoCands: 10/28부터 꺼짐(ABO만) → 빈 값 · 켜면 2026-10-26 기준 — 상품 = 7일 100건↑·구매당≤마진35%·3일 추세 OK·우수 2개↑ / 종합 = 세트 30건↑·≤30%', () => {
  assert.equal(g('admgrPromoCands')().ads.length + g('admgrPromoCands')().prods.length, 0); assert.equal(g('admgrCheckPromo')().length, 0);
  vm.runInContext("ADMGR_PROMO.on = true;", ctx);
  vm.runInContext(`admgr.products = [{ no: 1, name: '루즈핏 니트 (3 colors)', price: 50000, supply: 20000 }]; admgrPI = null; admgr.margins = {}; admgr.demo = false; admgr.data = { campaigns: [] };
    // 마진 28,000 · 손익분기 1.79 · 우수 ROAS 4.5↑ · 상품 35% = 구매당 9,800 · 종합 30% = 8,400
    admgrAlert.h7 = { range: { start: '2026-10-16', end: '2026-10-22' }, campaigns: [
      { id: 'c1', name: '테스트2_260914', status: 'ACTIVE', adsets: [
        { id: 's1', name: '루즈핏 니트_R1_28_261001', status: 'ACTIVE', spend: 560000, purchases: 70, value: 2800000, ads: [{ id: 'a1' }] },   // 구매당 8,000 (28.6%) · ROAS 5
        { id: 's2', name: '루즈핏 니트_R2_28_261001_test', status: 'ACTIVE', spend: 300000, purchases: 40, value: 1500000, ads: [{ id: 'a2' }] },   // 7,500 (26.8%) · ROAS 5
        { id: 's3', name: '스커트_P1_20_261001 [→CBO4]', status: 'ACTIVE', spend: 400000, purchases: 50, value: 2400000, ads: [{ id: 'a3' }] },
        { id: 's4', name: '블라우스_R1_20_261001', status: 'ACTIVE', spend: 400000, purchases: 50, value: 1200000, ads: [{ id: 'a4' }] },
        { id: 's5', name: '가디건_R1_20_261001', status: 'PAUSED', spend: 400000, purchases: 50, value: 2400000, ads: [] },
        { id: 's6', name: '베리쉬 세트_P1_27_261016', status: 'ACTIVE', spend: 300000, purchases: 60, value: 3000000, ads: [] } ] },
      { id: 'c2', name: 'CBO4', status: 'ACTIVE', budget: 100000, adsets: [{ id: 's9', name: '니트_R9', status: 'ACTIVE', spend: 900000, purchases: 90, value: 9000000, ads: [] }] },
      { id: 'c3', name: '상품CBO_베리쉬 세트_261019', status: 'ACTIVE', budget: 300000, adsets: [] } ] };
    admgrAlert.h3 = { campaigns: [{ id: 'c1', name: '테스트2_260914', adsets: [
        { id: 's1', spend: 240000, ads: [{ id: 'a1', purchases_7d: 30 }] }, { id: 's2', spend: 120000, ads: [{ id: 'a2', purchases_7d: 16 }] } ] }] };`, ctx);   // 3일 구매당 8,000·7,500 = 7일과 같음 → 추세 OK
  localStorage.removeItem('adc_promo_toall');
  let c = g('admgrPromoCands')();
  assert.equal(c.prods.map(p => p.name + ':' + p.goods.length + ':' + p.pct7 + ':' + p.trendOk).join(), '루즈핏 니트:2:28:true');   // 상품 110건 · 27.9% · 우수 2개
  assert.equal(c.ads.map(r => r.s.id).join(), '');                            // s1·s2는 상품 후보 상품이라 종합엔 안 올라감 · s3 CBO 표시 · s4 상품 미매칭 · s5 꺼짐 · s6 상품CBO 켜짐
  let items = g('admgrCheckPromo')(); assert.ok(items[0].text.includes('종합 CBO 0개 · 상품 CBO 1개'), JSON.stringify(items));
  localStorage.setItem('adc_promo_toall', JSON.stringify(['루즈핏 니트']));            // 사용자가 '종합 CBO로' → 우수 세트 전부가 종합 후보로 (구매당 비용 낮은 순)
  c = g('admgrPromoCands')();
  assert.equal(c.ads.map(r => r.s.id + (r.fromProd ? '*' : '')).join(), 's2*,s1*'); assert.ok(c.prods[0].toAll);
  localStorage.removeItem('adc_promo_toall');
  vm.runInContext("admgrAlert.h7 = null; admgrAlert.h3 = null; ADMGR_PROMO.on = false;", ctx);
});

test('admgrSeasonCalc·admgrHygieneCalc: 작년 기간 구매순 + 끌올됨 표시 · 사본/이름 규칙/페이지 위생', () => {
  const S = g('admgrSeasonCalc');
  vm.runInContext("admgr.products = [{ no: 1, name: '(기모ver.) 클레르 블라우스 (3 colors)', price: 24000, supply: 9000 }]; admgrPI = null;", ctx);
  const h = { campaigns: [{ name: '다나로브 릴스', adsets: [{ name: '영상_(기모ver.) 클레르 블라우스_24.000', spend: 100000, purchases: 50, value: 800000 }, { name: '베일리 니트 원피스_R1_22_251110_test', spend: 50000, purchases: 10, value: 400000 }, { name: '싸구려_P1', spend: 90000, purchases: 30, value: 150000 }] }] };
  const L = S(h, [{ status: 'ACTIVE', name: '클레르 블라우스_R9_25_261020_test' }], '2026-10-23');
  assert.equal(L.map(x => x.prod + ':' + x.pur + ':' + x.now).join(), '클레르 블라우스:50:true');   // 옛 이름도 상품 목록으로 '클레르 블라우스' · 지금 켜진 세트에 같은 상품 → 끌올됨 · 구매 10 미달·ROAS 1.7 미달은 제외
  assert.equal(g('admgrGuessProduct')('1111_영상(범준)_하울브이원피스 블랙먼저'), '하울브이원피스 블랙먼저');   // 상품 목록에 없으면 가장 긴 토막
  const r = g('admgrSeasonRange')('2026-10-23'); assert.equal(r.since + '~' + r.until, '2025-11-13~2025-12-10');
  const H = g('admgrHygieneCalc');
  const sets = [{ name: '니트_R1_28_261022_test - 사본', _campName: '테스트2', created: '2026-10-22' }, { name: '막이름 세트', _campName: '테스트2', created: '2026-10-22' }, { name: '막이름 옛세트', _campName: '테스트2', created: '2026-09-01' }, { name: 'CBO 세트', _campName: 'CBO4', created: '2026-10-22' },
    { name: '오르노 라인 케이블 가디건_인스타게시물_26_261021', _campName: '테스트2', created: '2026-10-21' }, { name: '양가죽 플랫슈즈_P4_인스타_30_261020', _campName: '테스트2', created: '2026-10-21' }];   // 인스타게시물·_test 뗀 이름은 규칙 통과
  const pages = [{ page_id: 'A', name: 'ad1' }, { page_id: 'A', name: 'ad2' }, { page_id: 'B', name: '엉뚱', page: 'Kustom' }];
  const out = H(sets, pages, '2026-10-23');
  assert.equal(out.map(x => x.key.split(':')[0] + ':' + x.lvl).join(), 'hy-copy:yellow,hy-name:yellow,hy-page:red');
  assert.ok(out[1].text.includes('1개') && out[1].text.includes('막이름 세트') && out[2].text.includes('엉뚱') && out[2].text.includes('Kustom'));
  assert.equal(H([], [{ page_id: 'A', name: 'x' }], '2026-10-23').length, 0);
});

test('admgrAdjCalc(예전 규칙 keepFrom 5.5): 450% 미만 OFF · 450~550% 절반 · 550~900% 유지 · 900%↑ 증액 · 대기 (기본값 창 · 오늘 10/28 수)', () => {
  vm.runInContext('ADMGR_ADJ.keepFrom = 5.5; ADMGR_ADJ.halfFrom = 4.5', ctx);   // 11/13부터 기본은 4.5(450~550% 유지) · 11/23부터 halfFrom 3.5(10건↑·350~450% 절반) — 이 검사는 둘 다 되돌렸을 때 예전 규칙이 그대로인지
  try { adjOld(); } finally { vm.runInContext('ADMGR_ADJ.keepFrom = 4.5; ADMGR_ADJ.halfFrom = 3.5', ctx); }
});
function adjOld() {
  const f = g('admgrAdjCalc');
  const S = (id, budget, extra) => ({ id, name: 'x' + id, status: 'ACTIVE', budget, created: '2026-10-01T00:00:00+0900', ...extra });
  const W = (spend, purchases, roas) => ({ spend, purchases, value: spend * roas, purchases_7d: 0, value_7d: 0 });   // 클릭 7일 값이 0이어도 기본값 창으로 판정해야 함
  const ids = 'abcdefghijk'.split(''), sets = ids.map(id => S(id, 40000, id === 'h' ? { _cbo: true } : id === 'i' ? { created: '2026-10-27T10:00:00+0900' } : {}));
  const s7 = new Map([['a', W(200000, 10, 3)], ['b', W(140000, 10, 5)], ['c', W(60000, 10, 12)], ['d', W(130000, 10, 5.2)], ['e', W(70000, 10, 9.5)], ['f', W(110000, 10, 7)], ['g', W(140000, 10, 5)], ['h', W(140000, 1, 1)], ['i', W(140000, 1, 1)], ['j', W(25000, 1, 2)], ['k', W(90000, 10, 6)]]);
  const s3 = new Map(ids.map(id => [id, W(30000, 1, 1)]));   // 3일은 참고만 — 결과에 영향 없어야 함
  const hist = [{ level: 'adset', object_id: 'd', time: '2026-10-25T03:00:00Z', old_value: 80000, new_value: 40000 }, { level: 'adset', object_id: 'g', time: '2026-10-27T03:00:00Z', old_value: 80000, new_value: 40000 }];
  const by = Object.fromEntries(f(sets, s7, s3, hist, '2026-10-28', 3).map(x => [x.s.id, x.act + (x.act === 'half' || x.act === 'up' ? ':' + x.to : '')]));
  // a 300% OFF / b 500% 절반 / c 1200% +30% / d 10/25 감액 뒤 520%(550% 미만) OFF / e 950% +20% / f 700%·k 600% 유지 / g 10/27 감액 · 500% 대기 / h CBO·i 신규·j 표본 부족(3만 미만 — 3만↑은 ⑥) 제외
  assert.equal(JSON.stringify(by), JSON.stringify({ a: 'off', b: 'half:20000', c: 'up:52000', d: 'off', e: 'up:48000', f: 'watch', g: 'cool', k: 'watch' }));
  assert.equal(f([S('g', 40000)], new Map([['g', W(170000, 10, 4)]]), new Map(), hist, '2026-10-28', 3)[0].act, 'off');   // 대기 중이어도 450% 미만이면 OFF
  assert.equal(f([S('u', 40000)], new Map([['u', W(55000, 10, 12)]]), new Map(), [], '2026-10-30', 5).length, 0);   // 금요일엔 증액 없음
  assert.equal(f([S('u', 40000)], new Map([['u', W(55000, 9, 12)]]), new Map(), [], '2026-10-28', 3).length, 0);    // 구매 10건 미만은 증액 없음
  assert.equal(f([S('z', 40000)], new Map([['z', W(50000, 0, 0)]]), new Map(), [], '2026-10-28', 3)[0].act, 'off');   // 구매 0이어도 지출 5만이면 판단 → ROAS 0 OFF
  assert.equal(f([S('z', 40000)], new Map([['z', W(49000, 4, 2)]]), new Map(), [], '2026-10-28', 3)[0].small, true);   // 구매 4건·지출 4.9만 — 표본 전이지만 3만↑·200% → ⑥ 소액 OFF (11/5)
  assert.equal(f([S('z', 40000)], new Map([['z', W(49000, 4, 5)]]), new Map(), [], '2026-10-28', 3).length, 0);      // 같은 표본에 500%면 그대로 건너뜀
  const ev = (t, o, n) => ({ level: 'adset', object_id: 'r', time: t, old_value: o, new_value: n });
  const R1 = h => f([S('r', 40000)], new Map([['r', W(130000, 10, 5)]]), new Map(), h, '2026-10-28', 3)[0].act;   // 7일 500%
  assert.equal(R1([ev('2026-10-24T14:45:00Z', 40000, 30000), ev('2026-10-26T14:45:00Z', 30000, 40000)]), 'half');   // 주말 −25% 뒤 원복 → 감액 이력 아님 → 절반
  assert.equal(R1([ev('2026-10-23T03:00:00Z', 40000, 4000), ev('2026-10-23T14:45:00Z', 4000, 40000)]), 'half');     // 낮 ÷10 뒤 23:45 원복 → 절반
  assert.equal(R1([ev('2026-10-23T03:00:00Z', 80000, 40000)]), 'off');                                                // 진짜 절반 감액 뒤에도 550% 미만 → OFF
  // 11/4 ④: 감액 뒤라도 7일 450~550%·3일 550%↑·3건↑면 OFF 대신 현 예산 유지(cool) — 7일 450% 미만이면 회복해도 OFF
  const R4 = (roas7, p3) => f([S('r', 40000)], new Map([['r', W(130000, 10, roas7)]]), new Map([['r', W(50000, p3, 6)]]), [ev('2026-10-23T03:00:00Z', 80000, 40000)], '2026-10-28', 3)[0].act;
  assert.equal([R4(5, 3), R4(5, 2), R4(4, 5)].join(), 'cool,off,off');
  // 10/29: 7일 450% 미만이어도 3일 550%↑·3건↑(감액 이력 없음)이면 OFF 대신 절반, 3일 2건이거나 감액 뒤면 그대로 OFF
  const R3 = (p3, h, sp7 = 130000) => { const x = f([S('q', 40000)], new Map([['q', W(sp7, 10, 3.5)]]), new Map([['q', W(50000, p3, 6)]]), h || [], '2026-10-28', 3)[0]; return x.act + (x.rescue ? ':rescue' : ''); };
  assert.equal([R3(3), R3(2), R3(5, [{ level: 'adset', object_id: 'q', time: '2026-10-23T03:00:00Z', old_value: 80000, new_value: 40000 }]), R3(3, [], 140000)].join(), 'half:rescue,off,off,off');   // 10/30: 하루 2만↑(7일 14만)이면 회복 예외 없음
  // 10/30 하루 지출 5만↑(7일 35만): 450~550%도 바로 OFF · 3일 회복 예외도 없음 / 5만 미만(7일 34만)은 지금처럼 절반·회복
  const RB = (sp7, roas, p3) => { const x = f([S('v', 60000)], new Map([['v', W(sp7, 20, roas)]]), new Map([['v', W(60000, p3, 6)]]), [], '2026-10-28', 3)[0]; return x.act + (x.rescue ? ':rescue' : '') + (x.big ? ':big' : ''); };
  assert.equal([RB(350000, 5, 1), RB(350000, 3.5, 5), RB(340000, 5, 1), RB(340000, 3.5, 5), RB(350000, 6, 1), RB(350000, 5, 3)].join(), 'half:big,half:rescue:big,half,off,watch:big,half:rescue:big');   // 11/5 ⑤: 5만↑·7일 500%·3일 600%(1건) → 3일 400↑라 절반
  // 11/5 ⑥: 표본(5건·5만) 전 소액 세트 — 7일 3만↑에 구매 0 또는 450% 미만 → OFF(금·토·일은 450% 미만 보류), 이름에 test면 테스트 탭 몫, 오늘 구매 기준 건수↑면 보류
  const SM = (sp7, p7, roas7, dow = 3, name, hour = null, today = 0) => { const st = { ...S('m', 15000), purchases: today }; if (name) st.name = name; const x = f([st], new Map([['m', W(sp7, p7, roas7)]]), new Map([['m', W(sp7, p7, roas7)]]), [], '2026-10-28', dow, undefined, {}, hour)[0]; return x ? x.act + (x.small ? ':small' : '') : 'none'; };
  assert.equal([SM(33000, 0, 0), SM(33000, 1, 1.5), SM(33000, 2, 5), SM(25000, 0, 0), SM(33000, 1, 1.5, 5), SM(33000, 0, 0, 6), SM(33000, 0, 0, 3, '니트_P1_test'), SM(33000, 1, 1.5, 3, null, 11.5, 2)].join(), 'off:small,off:small,none,none,none,off:small,none,hold:small');
  const RB3 = (roas3, p3) => { const x = f([S('v', 60000)], new Map([['v', W(350000, 20, 5)]]), new Map([['v', W(60000, p3, roas3)]]), [], '2026-10-28', 3)[0]; return x.act; };
  assert.equal([RB3(4.2, 9), RB3(3.9, 9), RB3(4.7, 17)].join(), 'half,off,half');   // ⑤ 랑느(3일 420%)·펄 윈터(469%) → 절반, 3일 390% → OFF   // 7일 34만(하루 4.9만)·450% 미만·3일 회복 → 2만↑라 회복 예외 없이 OFF · 11/4 ③: 5만↑도 3일 550%↑·3건↑면 OFF 대신 절반
  // 11/4 ①: 오늘 구매가 당일 증액 기준(4만 → 2건, 14시부터 3건) 이상이면 OFF·절반 보류 — hour 없으면(오늘 기간 아님) 안 봄
  const RH = (pur, hour, roas = 3) => { const x = f([S('h', 40000, { purchases: pur })], new Map([['h', W(200000, 10, roas)]]), new Map([['h', W(30000, 1, 1)]]), [], '2026-10-28', 3, undefined, {}, hour)[0]; return x.act + (x.would ? ':' + x.would : ''); };
  assert.equal([RH(2, 11), RH(1, 11), RH(2, 14), RH(3, 14), RH(2, null), RH(2, 11, 5)].join(), 'hold:off,off,off,hold:off,off,hold:half');
  // 11/4 ②: 7일 지출이 전부 최근 3일(그 전 4일 0)이면 표본이 3일치뿐 → 건너뜀
  assert.equal(f([S('n', 40000)], new Map([['n', W(60000, 10, 3)]]), new Map([['n', W(60000, 10, 3)]]), [], '2026-10-28', 3).length, 0);
  assert.equal(f([S('n', 40000)], new Map([['n', W(60000, 10, 3)]]), new Map([['n', W(58000, 10, 3)]]), [], '2026-10-28', 3)[0].act, 'off');
  // 10/29 상품이 식는 중: 상품 전체 3일 450% 미만·10건↑ → 그 상품 유지 구간 세트 중 자기 3일도 550% 미만이면 절반 (다른 상품·3일 좋은 세트는 그대로)
  const N = (id, name) => S(id, 40000, { name }), ps = [N('m1', '슬리즈 원피스_R1_44_261020'), N('m2', '슬리즈 원피스_P4_44_261020'), N('m3', '다른 상품_R1_30_261001')];
  const p7 = new Map(ps.map(x => [x.id, W(140000, 10, 6)]));   // 셋 다 7일 600% — 원래는 유지
  const p3 = new Map([['m1', { ...W(60000, 8, 3.5), name: ps[0].name }], ['m2', { ...W(20000, 4, 6), name: ps[1].name }], ['m3', { ...W(60000, 8, 3.5), name: ps[2].name }]]);   // 슬리즈 3일 합 412%·12건, 다른 상품 8건
  assert.equal(f(ps, p7, p3, [], '2026-10-28', 3).map(x => x.s.id + ':' + x.act + (x.prodDrop ? ':prod' : '')).join(), 'm1:half:prod,m2:watch,m3:watch');
  // 10/30 상품 원복: 상품 규칙으로 절반 한 세트(dropLog)가 상품 3일 550%↑·10건↑로 살아나면 원래 예산으로 (아직 절반 상태일 때만)
  const back3 = new Map([['m1', { ...W(60000, 8, 7), name: ps[0].name }], ['m2', { ...W(20000, 4, 6), name: ps[1].name }]]);   // 슬리즈 3일 합 675%·12건
  const halfSet = [S('m1', 20000, { name: ps[0].name })], log = { m1: { from: 40000, to: 20000, day: '2026-10-26' } };
  assert.equal(f(halfSet, p7, back3, [], '2026-10-28', 3, undefined, log).map(x => x.act + ':' + x.to).join(), 'back:40000');
  assert.equal(f([S('m1', 40000, { name: ps[0].name })], p7, back3, [], '2026-10-28', 3, undefined, log)[0].act, 'watch');   // 이미 원래 예산이면 원복 아님
  // 10/30 상품 증액: 상품 3일 900%↑·20건↑ → 유지 세트(자기 3일 550%↑·7일 구매 10↑)만 +20%, 금요일엔 없음
  const hot3 = new Map([['m1', { ...W(60000, 12, 10), name: ps[0].name }], ['m2', { ...W(40000, 9, 9), name: ps[1].name }], ['m3', { ...W(60000, 8, 3.5), name: ps[2].name }]]);   // 슬리즈 3일 합 960%·21건
  const hot = f(ps, p7, hot3, [], '2026-10-28', 3); assert.equal(hot.map(x => x.s.id + ':' + x.act + (x.prodUp ? ':prod:' + x.to : '')).join(), 'm1:up:prod:48000,m2:up:prod:48000,m3:watch');
  assert.equal(f(ps, p7, hot3, [], '2026-10-30', 5).filter(x => x.prodUp).length, 0);
}
test('admgrAdjCalc(11/13 규칙): 7일 450~550%는 절반 없이 유지 — 감액 이력·하루 5만↑·3일 꺾임이어도, 450% 미만·상품 규칙은 그대로', () => {
  const f = g('admgrAdjCalc');
  const S = (id, budget, extra) => ({ id, name: 'x' + id, status: 'ACTIVE', budget, created: '2026-10-01T00:00:00+0900', ...extra });
  const W = (spend, purchases, roas) => ({ spend, purchases, value: spend * roas, purchases_7d: 0, value_7d: 0 });
  const one = (w7, w3, hist = [], budget = 40000) => { const x = f([S('q', budget)], new Map([['q', w7]]), new Map([['q', w3]]), hist, '2026-10-28', 3)[0]; return x.act + (x.rescue ? ':rescue' : '') + (x.act === 'half' ? ':' + x.to : ''); };
  const cut = [{ level: 'adset', object_id: 'q', time: '2026-10-23T03:00:00Z', old_value: 80000, new_value: 40000 }];
  assert.equal([one(W(140000, 10, 5), W(30000, 1, 1)),            // 500% → 유지 (예전: 절반)
    one(W(130000, 10, 5.2), W(30000, 1, 1), cut),                 // 감액 뒤 520% → 유지 (예전: OFF)
    one(W(350000, 20, 5), W(60000, 9, 3.9), [], 60000),           // 하루 5만↑·3일 390% → 유지 (예전: 바로 OFF)
    one(W(140000, 10, 4.5), W(30000, 1, 1)),                      // 딱 450% → 유지
    one(W(140000, 9, 4.4), W(30000, 1, 1)),                       // 440%·9건 → OFF (10건↑이면 절반 — 아래 11/23 검사)
    one(W(130000, 10, 3.5), W(50000, 3, 6)),                      // 350%·3일 회복(하루 2만 미만) → 절반
    one(W(350000, 20, 3.5), W(60000, 5, 6), [], 60000),           // 하루 5만↑·350%·3일 회복 → 절반
    one(W(130000, 10, 4), W(50000, 5, 6), cut),                   // 감액 뒤 400% → 회복해도 OFF
    one(W(110000, 10, 7), W(30000, 1, 1)), one(W(70000, 10, 9.5), W(30000, 1, 1))].join(),
    'watch,watch,watch,watch,off,half:rescue:20000,half:rescue:30000,off,watch,up');
  // 상품이 식는 중: 이제 450~550% 세트도 유지 구간이라 같은 규칙(상품 3일 450% 미만·10건↑ & 자기 3일 550% 미만 → 절반)
  const N = (id, name) => S(id, 40000, { name }), ps = [N('m1', '슬리즈 원피스_R1_44_261020'), N('m2', '슬리즈 원피스_P4_44_261020')];
  const p7 = new Map([['m1', W(140000, 10, 5)], ['m2', W(140000, 10, 5)]]), p3 = new Map([['m1', { ...W(60000, 8, 3.5), name: ps[0].name }], ['m2', { ...W(20000, 4, 6), name: ps[1].name }]]);
  assert.equal(f(ps, p7, p3, [], '2026-10-28', 3).map(x => x.s.id + ':' + x.act + (x.prodDrop ? ':prod' : '')).join(), 'm1:half:prod,m2:watch');
});

test('admgrAdjCalc(11/23 규칙): 7일 구매 10건↑·350~450%는 OFF 대신 절반 — 9건·350% 미만은 OFF, 절반 뒤 3일은 대기, 그 뒤에도 450% 미만이면 OFF', () => {
  const f = g('admgrAdjCalc');
  const S = (id, budget, extra) => ({ id, name: 'x' + id, status: 'ACTIVE', budget, created: '2026-10-01T00:00:00+0900', ...extra });
  const W = (spend, purchases, roas) => ({ spend, purchases, value: spend * roas, purchases_7d: 0, value_7d: 0 });
  const cutOn = d => [{ level: 'adset', object_id: 'q', time: d + 'T03:00:00Z', old_value: 80000, new_value: 40000 }];
  const one = (p7, roas, hist = [], sp7 = 140000, extra = {}, hour = null) => { const x = f([S('q', 40000, extra)], new Map([['q', W(sp7, p7, roas)]]), new Map([['q', W(30000, 1, 1)]]), hist, '2026-10-28', 3, undefined, {}, hour)[0]; return x.act + (x.would ? ':' + x.would : '') + (x.act === 'half' ? ':' + x.to : ''); };
  assert.equal([one(10, 4.4), one(10, 3.5), one(9, 4.4), one(10, 3.49), one(20, 4, [], 350000),   // 440%·350% → 절반 / 9건 → OFF / 349% → OFF / 하루 5만↑도 절반
    one(10, 4, cutOn('2026-10-27')), one(10, 3, cutOn('2026-10-27')), one(10, 4, cutOn('2026-10-23')),   // 어제 절반 → 대기 / 대기 중 300% → OFF / 5일 전 절반 뒤에도 400% → OFF
    one(10, 4, [], 140000, { purchases: 2 }, 11)].join(),                                               // 오늘 2건(4만 세트 기준 2건↑) → 절반 보류
    'half:20000,half:20000,off,off,half:20000,cool,off,off,hold:half');
  assert.match(f([S('q', 40000)], new Map([['q', W(140000, 12, 4)]]), new Map([['q', W(30000, 1, 1)]]), [], '2026-10-28', 3)[0].why, /400%.*12건.*OFF 대신 절반/);
});

test('admgrAdjCalc(11/24): 오늘 올린 세트는 오늘 증액 후보에서 빠짐 — 감액 뒤 원래 금액으로 되올린 것(원복)도 포함, 어제 원복은 그대로 증액 후보', () => {
  const f = g('admgrAdjCalc'), S = { id: 'q', name: 'xq', status: 'ACTIVE', budget: 40000, created: '2026-10-01T00:00:00+0900' }, W = (spend, purchases, roas) => ({ spend, purchases, value: spend * roas, purchases_7d: 0, value_7d: 0 });
  const ev = (d, o, n) => ({ level: 'adset', object_id: 'q', time: d + 'T03:00:00Z', old_value: o, new_value: n }), cut = ev('2026-10-24', 40000, 20000);
  const act = hist => f([S], new Map([['q', W(140000, 12, 10)]]), new Map([['q', W(60000, 5, 10)]]), hist, '2026-10-28', 3).map(x => x.act).join('') || '-';   // 900%↑인데 증액을 못 하면 줄이 안 나온다
  assert.equal([act([]), act([cut, ev('2026-10-28', 20000, 40000)]), act([cut, ev('2026-10-27', 20000, 40000)]), act([ev('2026-10-27', 20000, 40000)])].join(), 'up,-,up,-');   // 이력 없음 / 오늘 원복 → 빠짐 / 어제 원복 → 후보 / 어제 증액 → 3일 쉼(기존)
});

test('admgrAdjCalc(12/4 ⑦): 실판매 약한 세트는 7일 ROAS가 유지·증액 구간이어도 OFF 후보 — 약하지 않으면 그대로, 3일 미만 신규·표본 부족은 안 건드림', () => {
  const f = g('admgrAdjCalc'), W = (spend, purchases, roas) => ({ spend, purchases, value: spend * roas, purchases_7d: 0, value_7d: 0 });
  const S = (id, created = '2026-10-01T00:00:00+0900') => ({ id, name: 'x' + id, status: 'ACTIVE', budget: 40000, created });
  const sold = new Map(['k', 'u', 'n', 't'].map(id => [id, { p: 57, q: 5, r7c: 2.2, weak: true }]).concat([['o', { p: 40, q: 35, r7c: 7, weak: false }]]));
  const s7 = new Map([['k', W(140000, 12, 6)], ['u', W(140000, 12, 10)], ['o', W(140000, 12, 6)], ['n', W(140000, 12, 6)], ['t', W(20000, 2, 6)]]), s3 = new Map([...s7].map(([k]) => [k, W(60000, 5, 6)]));
  const R = f([S('k'), S('u'), S('o'), S('n', '2026-10-27T00:00:00+0900'), S('t')], s7, s3, [], '2026-10-28', 3, undefined, {}, 15, sold);
  assert.equal(R.map(x => x.s.id + ':' + x.act).join(), 'k:off,u:off,o:watch');   // 유지(600%)·증액(1000%) 구간 모두 OFF · 판매가 받쳐 주면 유지 · 신규(n)·표본 부족(t)은 줄 없음
  assert.ok(R[0].soldWeak && /카페24 5개/.test(R[0].why) && /클릭7일 ROAS 220%/.test(R[0].why));
  assert.equal(f([S('k')], s7, s3, [], '2026-10-28', 3).map(x => x.act).join(), 'watch');   // 판매 자료 없으면 예전 그대로
});

test('admgrSoftOf·admgrAdjCalc(12/9 ⑧): 조회 구매 40%↑ 또는 실판매 절반 미만 세트는 증액을 클릭 ROAS로 — 못 넘으면 증액 보류(유지), 넘으면 클릭 기준 +20%·+30%, 해당 없으면 예전 그대로', () => {
  const soft = g('admgrSoftOf'), f = g('admgrAdjCalc'), J = JSON.stringify;
  const W = (spend, purchases, roas, pv, r7c) => ({ spend, purchases, value: spend * roas, purchases_1dv: pv, purchases_7d: purchases - pv, value_7d: spend * r7c });
  assert.equal(soft(W(100000, 10, 10, 3, 9)), null);   // 조회 30% · 판매 자료 없음
  assert.equal(soft(W(100000, 4, 10, 4, 0)), null);    // 구매 5건 미만은 조회 비중 안 봄
  assert.equal(J([soft(W(100000, 10, 10, 4, 5)).view, soft(W(100000, 10, 10, 4, 5)).r7c, soft(W(100000, 10, 10, 0, 9), { low: true, p: 84, q: 2 }).sold]), '[true,5,true]');
  const S = id => ({ id, name: 'x' + id, status: 'ACTIVE', budget: 40000, created: '2026-10-01T00:00:00+0900' });
  const s7 = new Map([['a', W(140000, 20, 12, 12, 5.2)], ['b', W(140000, 20, 12, 9, 9.5)], ['c', W(140000, 20, 12, 2, 6)], ['d', W(140000, 20, 12, 2, 6)], ['e', W(140000, 20, 16, 8, 11.5)]]), s3 = new Map([...s7].map(([k]) => [k, W(60000, 8, 12, 0, 12)]));
  const sold = new Map([['d', { p: 84, q: 2, r7c: 6, low: true, weak: false }]]);
  const R = f(['a', 'b', 'c', 'd', 'e'].map(S), s7, s3, [], '2026-10-28', 3, undefined, {}, null, sold), by = Object.fromEntries(R.map(x => [x.s.id, x]));
  assert.equal(R.map(x => x.s.id + ':' + x.act + ':' + x.to).join(), 'a:watch:40000,b:up:48000,c:up:52000,d:watch:40000,e:up:52000');   // a 조회 60%·클릭 520% 보류 · b 조회 45%·클릭 950% +20%(화면은 1200%) · c 조회 10% 예전 그대로 +30% · d 실판매 약함·클릭 600% 보류 · e 클릭 1150% +30%
  assert.ok(by.a.softHold && /클릭 ROAS 520%/.test(by.a.why) && /조회 구매 60%/.test(by.a.why) && by.d.softHold && /실판매 2개 \/ Meta 84건/.test(by.d.why) && !by.c.soft && /클릭 ROAS 950%/.test(by.b.why));
});

test('admgrSoldCalc(12/4): 상품 7일 Meta 구매 vs 카페24 판매 — 절반 미만 + 클릭7일 450% 미만만 실판매 확인, 상품 Meta 10건 미만·클릭 ROAS 높음·판매 충분은 표시 없음', () => {
  const f = g('admgrSoldCalc'), key = g('admgrProdKey');
  const idx = ['(구스) 르노 패딩 (2 colors)', '밀키 무스탕 코트 (cream)', '소량 니트'].map((name, i) => ({ no: i + 1, name, n: key(name) }));
  const S = (id, name, spend, purchases, v7) => ({ id, name, spend, purchases, value: spend * 10, value_7d: v7, purchases_7d: purchases });
  const sets = [S('a', '르노 패딩_R1_인스타_96_261118', 100000, 30, 300000), S('b', '르노 패딩_R2_인스타_96_261118', 100000, 20, 900000),   // 같은 상품 50건 · a는 클릭7일 300%, b는 900%
    S('c', '밀키 무스탕 코트_R1_인스타_56_261126', 100000, 19, 300000), S('d', '소량 니트_P1_인스타_20_261120', 50000, 6, 100000), S('e', '없는 상품_P1_인스타_20_261120', 50000, 6, 100000), S('z', '르노 패딩_R3_인스타_96_261118', 0, 0, 0)];
  const m = f(sets, idx, [{ product_no: 1, product_name: '(구스) 르노 패딩 (2 colors)', paid_qty: 2 }, { product_no: 9, product_name: '르노 패딩 (black)', paid_qty: 1 }, { product_no: 2, product_name: '밀키 무스탕 코트 (cream)', paid_qty: 31 }]);
  assert.deepEqual([m.get('a').p, m.get('a').q, m.get('a').weak, m.get('b').weak], [50, 3, true, false]);   // 색상별 상품 판매 합산(2+1) · 같은 상품이어도 클릭7일 높은 세트는 표시 없음
  assert.deepEqual([m.get('c').q, m.get('c').weak, m.get('d').q, m.get('d').weak, m.has('e'), m.has('z')], [31, false, 0, false, false, false]);   // 판매 충분 · 상품 Meta 6건(10건 미만)은 판매 0이어도 표시 없음 · 상품 못 찾음·지출 0은 없음
});

test('admgrFastRevertOf·admgrFastRecent (11/2): 올린 뒤 이틀 ROAS 550% 미만 → 되돌리기, 이틀 지출 없으면 판단 안 함, 3일 안 올린 세트는 쉼', () => {
  const D = (sp, p, v) => new Map([['r', { sp, p, v }]]);
  const setDays = (a, b, c) => { ctx.__d = [a, b, c]; vm.runInContext("admgr.fast.days = __d;", ctx); };
  const r = { id: 'r', name: '니트_R1_28_261001', status: 'ACTIVE', budget: 20000 };
  vm.runInContext(`admgr.fast.boost = { items: { r: { from: 10000, to: 20000, day: todayStr(-4) } } };`, ctx);
  setDays(D(0, 0, 0), D(20000, 2, 100000), D(20000, 1, 100000)); assert.equal(g('admgrFastRevertOf')(r).from, 10000);   // 이틀 ROAS 500% → 되돌리기
  setDays(D(0, 0, 0), D(20000, 2, 120000), D(20000, 1, 120000)); assert.equal(g('admgrFastRevertOf')(r), null);          // 600% → 그대로
  setDays(D(0, 0, 0), D(0, 0, 0), D(0, 0, 0)); assert.equal(g('admgrFastRevertOf')(r), null);                            // 이틀 지출 없음
  vm.runInContext(`admgr.fast.boost.items.r.day = todayStr(-1);`, ctx); assert.equal(g('admgrFastRecent')(r), true);
  vm.runInContext(`admgr.fast.boost.items.r.day = todayStr(-3);`, ctx); assert.equal(g('admgrFastRecent')(r), false);
  vm.runInContext("admgr.fast.days = null; admgr.fast.boost = null;", ctx);
});

test('admgrTodayNeed·admgrTodayUpOf (11/2 당일 증액): 기준 건수 = 일예산 2만당 1건(최소 2) · 14시부터 +1 · 7일 450%↑ · 11~17시 · 10만↑ +50% · 30만↑ 제외 · 3일 안 증액·감액 없음', () => {
  const need = g('admgrTodayNeed');
  assert.equal([need(20000, 11), need(40000, 11), need(50000, 11), need(80000, 11), need(100000, 11), need(200000, 11), need(20000, 14.5)].join(), '2,2,3,4,5,10,3');
  vm.runInContext("admgr.preset = 'today'; admgr.fast.days = null; admgr.fast.boost = { items: {} }; admgrAlert.adjHist = []; admgrAlert.h7 = { campaigns: [{ adsets: [{ id: 'g', spend: 100000, purchases: 10, value: 500000 }, { id: 'w', spend: 100000, purchases: 10, value: 400000 }, { id: 'n', spend: 10000, purchases: 1, value: 100000 }, { id: 's', spend: 35000, purchases: 5, value: 350000 }, { id: 's4', spend: 35000, purchases: 4, value: 350000 }, { id: 's8', spend: 35000, purchases: 5, value: 280000 }] }] };", ctx);
  const f = g('admgrTodayUpOf'), base = { id: 'g', name: '니트_R1_28_261001', status: 'ACTIVE', budget: 30000, purchases: 2 };
  assert.equal(f(base, 11.5).to, 60000);                                                    // 3만 · 오늘 2건 · 7일 500% → 2배
  vm.runInContext("admgrAlert.adjHist = null;", ctx); assert.equal(f(base, 11.5), null); vm.runInContext("admgrAlert.adjHist = [];", ctx);   // 예산 이력 받기 전엔 후보 없음 (11/6)
  assert.equal(f({ ...base, purchases: 1 }, 11.5), null);                                   // 1건 → 아님
  assert.equal(f(base, 10.5), null); assert.equal(f(base, 17), null);                        // 11시 전 · 17시 뒤
  assert.equal(f(base, 14.5), null); assert.equal(f({ ...base, purchases: 3 }, 14.5).to, 60000);   // 14시부터 +1건
  assert.equal(f({ ...base, id: 'w' }, 11.5), null);                                        // 7일 400% → 아님
  assert.equal(f({ ...base, id: 'n' }, 11.5), null);                                        // 7일 표본 없음
  const nt = f({ ...base, id: 'n', spend: 40000, purchases: 4, value: 300000 }, 11.5);        // 7일 1만/1건 + 오늘 4만/4건 = 5만/5건/800% → 오늘 합산으로 후보 (테스트 종료 세트, 11/4)
  assert.equal(nt.to, 60000); assert.equal(nt.h7.today, true); assert.equal(nt.h7.p, 5);
  assert.equal(f({ ...base, id: 'n', spend: 20000, purchases: 2, value: 60000 }, 11.5), null);   // 합쳐도 3만/3건 → 표본 부족
  const sm = f({ ...base, id: 's', budget: 15000, purchases: 0 }, 11.5);                         // 소액(1.5만) · 오늘 0건이어도 7일 5건·1000% → 2배 (11/5)
  assert.equal(sm.to, 30000); assert.equal(sm.multi, true);
  assert.equal(f({ ...base, id: 's', budget: 15000, purchases: 2 }, 11.5).multi, false);            // 오늘 건수를 채우면 원래 길
  assert.equal(f({ ...base, id: 's', budget: 30000, purchases: 0 }, 11.5), null);                   // 3만은 소액 아님
  assert.equal(f({ ...base, id: 's4', budget: 15000, purchases: 0 }, 11.5), null);                  // 7일 4건
  assert.equal(f({ ...base, id: 's8', budget: 15000, purchases: 0 }, 11.5), null);                  // 7일 800%
  assert.equal(f({ ...base, id: 's', budget: 15000, purchases: 0 }, 17), null);                     // 17시 뒤엔 안 뜸
  /* 11시 전 (11/23): 오늘 구매를 안 보는 소액 길은 아침부터 · 오늘 건수 길은 그대로 11시부터 */
  const em = f({ ...base, id: 's', budget: 15000, purchases: 0 }, 9.5); assert.equal(em.to, 30000); assert.equal(em.multi, true);
  assert.equal(f({ ...base, id: 's', budget: 15000, purchases: 2 }, 9.5).multi, true);              // 11시 전엔 오늘 2건이어도 7일 성적(소액 길)으로만
  assert.equal(f({ ...base, id: 's8', budget: 15000, purchases: 2 }, 9.5), null);                   // 7일 800% · 오늘 2건 → 11시 전엔 아님 (11시부터는 오늘 건수 길로 후보)
  assert.equal(f({ ...base, id: 's8', budget: 15000, purchases: 2 }, 11.5).multi, false);
  /* 연속 우수 (11/6): 어제까지 3일 매일 900%↑ · 3일 6건↑ → 3일 쉼 없이 · 오늘 건수 무관 */
  const D = (sp, p, v) => new Map([['g', { sp, p, v }]]), boost = "admgr.fast.boost = { items: { g: { from: 15000, to: 30000, day: todayStr(-1) } } };";
  ctx.__d = [D(18000, 3, 200000), D(19000, 10, 390000), D(40000, 6, 480000)]; vm.runInContext("admgr.fast.days = __d;" + boost, ctx);
  assert.equal(f({ ...base, purchases: 0 }, 9.5).streak, true);                                  // 연속 우수도 11시 전부터 (11/23)
  const sk = f({ ...base, purchases: 0 }, 11.5);                                                // 어제 올렸고 오늘 0건이어도 후보
  assert.equal(sk.to, 60000); assert.equal(sk.streak, true); assert.equal(sk.h7.d3, true); assert.equal(sk.h7.p, 19);
  /* 같은 날 두 번은 안 올림 (11/24): 오늘 Meta 이력에 증액이 있거나, 오늘 기록대로 예산이 올라가 있으면 연속 우수도 내일부터 */
  vm.runInContext("admgrAlert.adjHist = [{ level: 'adset', object_id: 'g', old_value: 15000, new_value: 30000, time: new Date().toISOString() }];", ctx);
  assert.equal(f({ ...base, purchases: 0 }, 11.5), null);
  vm.runInContext("admgrAlert.adjHist = [{ level: 'adset', object_id: 'g', old_value: 15000, new_value: 30000, time: new Date(Date.now() - 864e5).toISOString() }];", ctx);
  assert.equal(f({ ...base, purchases: 0 }, 11.5).streak, true);                                // 어제 올린 건 그대로 후보
  vm.runInContext("admgrAlert.adjHist = []; admgr.fast.boost = { items: { g: { from: 15000, to: 30000, day: todayStr(0) } } };", ctx);
  assert.equal(f({ ...base, purchases: 0 }, 11.5), null);                                       // 오늘 기록 + 예산이 올린 값 → 이력이 늦어도 빠짐
  assert.equal(f({ ...base, budget: 15000, purchases: 0 }, 11.5).streak, true);                 // 임시 저장만 하고 게시 전(예산 그대로)이면 후보
  vm.runInContext(boost, ctx);
  vm.runInContext("admgrAlert.adjHist = [{ level: 'adset', object_id: 'g', old_value: 60000, new_value: 30000, time: new Date().toISOString() }];", ctx);
  assert.equal(f({ ...base, purchases: 0 }, 11.5), null);                                       // 줄인 뒤 3일 쉼은 그대로
  vm.runInContext("admgrAlert.adjHist = [];", ctx);
  ctx.__d = [D(18000, 3, 200000), D(19000, 10, 390000), D(40000, 6, 350000)]; vm.runInContext("admgr.fast.days = __d;", ctx);
  assert.equal(f({ ...base, purchases: 5 }, 11.5), null);                                       // 하루 875% → 연속 아님 → 올린 뒤 3일 쉼
  ctx.__d = [D(18000, 1, 200000), D(19000, 2, 390000), D(40000, 2, 480000)]; vm.runInContext("admgr.fast.days = __d;", ctx);
  assert.equal(f({ ...base, purchases: 5 }, 11.5), null);                                       // 3일 5건 → 아님
  ctx.__d = [new Map(), D(19000, 10, 390000), D(40000, 6, 480000)]; vm.runInContext("admgr.fast.days = __d;", ctx);
  assert.equal(f({ ...base, purchases: 5 }, 11.5), null);                                       // 3일 중 하루 지출 없음 → 아님
  vm.runInContext("admgr.fast.days = null; admgr.fast.boost = { items: {} };", ctx);
  assert.equal(f({ ...base, budget: 120000, purchases: 6 }, 11.5).to, 180000);              // 10만↑ → +50%
  assert.equal(f({ ...base, budget: 120000, purchases: 5 }, 11.5), null);                   // 12만은 6건부터
  assert.equal(f({ ...base, budget: 300000, purchases: 20 }, 11.5), null);                  // 30만↑ 제외
  assert.equal(f({ ...base, name: '니트_R1_test' }, 11.5), null);                           // 테스트 세트 제외
  vm.runInContext("admgr.test.loaded = true; admgr.test.data = { ads: [{ id: 'ad1', adset_id: 'g', effective_status: 'ACTIVE', reg_date: todayStr(-3), spend: 30000, purchases: 3, value: 200000 }] }; admgr.test.state = new Map();", ctx);
  assert.equal(f({ ...base, name: '니트_R1_test' }, 11.5).test, true);                      // 우수 추천(D+3 · 667% · 3건) 광고가 있는 테스트 세트 = 승격 후보 → 들어감 (11/4)
  vm.runInContext("admgr.test.data.ads[0].purchases = 1; admgr.test.data.ads[0].value = 60000;", ctx);
  assert.equal(f({ ...base, name: '니트_R1_test' }, 11.5), null);                           // 애매(200%)면 아님
  vm.runInContext("admgr.test.state.set('ad1', { verdict: 'good' });", ctx);
  assert.equal(f({ ...base, name: '니트_R1_test' }, 11.5).test, true);                      // 사용자가 우수로 판정해도 들어감
  vm.runInContext("admgr.test.loaded = false; admgr.test.data = null; admgr.test.state = new Map();", ctx);
  vm.runInContext("admgr.fast.boost = { items: { g: { from: 15000, to: 30000, day: todayStr(-1) } } };", ctx); assert.equal(f(base, 11.5), null);   // 3일 안 올림 → 쉼
  vm.runInContext("admgr.fast.boost = { items: { g: { from: 30000, to: 60000, day: todayStr(-1) } } };", ctx); assert.equal(f(base, 11.5).to, 60000);   // 어제 임시 저장만 하고 게시 안 함(예산 그대로 3만) → 다시 후보 (11/6)
  vm.runInContext("admgr.fast.boost = { items: {} }; admgrAlert.adjHist = [{ level: 'adset', object_id: 'g', old_value: 15000, new_value: 30000, time: new Date(Date.now() - 36e5).toISOString() }];", ctx); assert.equal(f(base, 11.5), null);   // Meta 이력에 증액
  vm.runInContext("admgrAlert.adjHist = [{ level: 'adset', object_id: 'g', old_value: 60000, new_value: 30000, time: new Date(Date.now() - 2 * 864e5).toISOString() }];", ctx); assert.equal(f(base, 11.5), null);   // 그저께 감액 → 3일 쉼 (11/5)
  vm.runInContext("admgrAlert.adjHist[0].time = new Date(Date.now() - 3 * 864e5).toISOString();", ctx); assert.equal(f(base, 11.5).to, 60000);   // 3일 지나면 다시 후보
  vm.runInContext("admgrAlert.adjHist = [{ level: 'adset', object_id: 'x', old_value: 60000, new_value: 30000, time: new Date().toISOString() }];", ctx); assert.equal(f(base, 11.5).to, 60000);   // 다른 세트 감액은 무관
  vm.runInContext("admgrAlert.adjHist = null; admgrAlert.h7 = null; admgr.fast.boost = null;", ctx);
});
test('admgrTestOffCalc (11/23 테스트 OFF 후보): 도는 소재가 전부 OFF 추천인 켜진 테스트 세트만 · 주말 보류는 따로 · 예산 조정 후보 OFF와 겹치면 뺌 · 상품 합계 30만↑·300% 미만이면 부진', () => {
  const f = g('admgrTestOffCalc'), day = vm.runInContext('todayStr(-3)', ctx), rec = a => a.k ? { k: a.k, weekend: !!a.wk, why: a.k + (a.wk ? ' 주말' : '') } : null;
  const S = (id, name, o = {}) => ({ id, name, status: 'ACTIVE', budget: 15000, ...o });
  const A = (id, set, name, o = {}) => ({ id, adset_id: set, adset_name: name, st: 'eval', spend: 40000, purchases: 0, value: 0, reg_date: day, k: 'off', ...o });
  const sets = [S('a', '폴라 티셔츠_P1_17_261117_test'), S('b', '폴라 티셔츠_P2_17_261117_test'), S('c', '니트_P1_29_261119_test'), S('d', '코트_P1_98_261119_test'),
    S('e', '폴라 티셔츠_P9_17_261001'), S('f', '폴라 티셔츠_P3_17_261117_test', { status: 'PAUSED' }), S('h', '팬츠_P1_23_261117_test'), S('i', '원피스_P1_44_261119_test', { _cbo: true })];
  const ads = [A('1', 'a', sets[0].name, { spend: 200000, purchases: 2, value: 100000 }), A('2', 'b', sets[1].name, { spend: 150000 }), A('3', 'c', sets[2].name, { k: 'wait', wk: true, purchases: 1, value: 80000 }),
    A('4', 'd', sets[3].name), A('5', 'd', sets[3].name, { k: 'good' }), A('6', 'e', sets[4].name), A('7', 'f', sets[5].name, { st: 'off' }), A('8', 'h', sets[6].name), A('9', 'i', sets[7].name),
    A('10', 'a', sets[0].name, { gone: true, spend: 999999 }), A('11', 'b', sets[1].name, { st: 'off', spend: 10000 })];
  const r = f(sets, ads, rec, new Set(['h']));
  assert.equal(r.off.map(x => x.s.id).join(), 'a,b');            // d(우수 소재 섞임) · e(test 아님) · f(꺼짐) · i(CBO) 제외
  assert.equal(r.hold.map(x => x.s.id).join(), 'c'); assert.equal(r.dup, 1);   // 주말 보류 · 예산 조정 후보와 겹침
  const a = r.off[0]; assert.equal(a.sp, 200000); assert.equal(a.p, 2); assert.equal(a.roas, 0.5); assert.equal(a.dp, 3); assert.equal(a.prod, '폴라 티셔츠');
  assert.equal(a.P.n, 5); assert.equal(a.P.sp, 440000); assert.equal(a.P.bad, true);   // 상품 합계 = 종료 안 된 테스트 소재(꺼진 것 포함, 종료 10번 제외) 44만 · 23%
  assert.equal(f(sets, ads.map(x => x.id === '1' ? { ...x, value: 1400000 } : x), rec).off[1].P.bad, false);   // 상품 합계 318% → 부진 아님
  assert.equal(f(sets, ads.map(x => x.id === '2' ? { ...x, st: 'meh' } : x), rec).off.map(x => x.s.id).join(), 'a,h');   // 사용자가 애매로 판정한 소재는 후보 아님 · skip 없으면 h도 후보
});
test('admgrTodoCount (11/5 오늘 할 일 → 알림판): 당일 증액·되돌리기 건수 — 예산 조정 후보(OFF·절반) 겹침은 뺌 · 임시 저장한 세트는 넣고 게시 전 건수로', () => {
  const sets = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id })), up = new Set(['a', 'b', 'c']), back = new Set(['c', 'd', 'e']);
  const r = g('admgrTodoCount')(sets, new Set(['b']), { e: 30000 }, x => up.has(x.id), x => back.has(x.id));
  assert.equal(r.up + ',' + r.back + ',' + r.pend, '2,2,1');   // a·c 증액(b는 예산 조정 후보와 겹침) · d·e 되돌리기(c는 증액이 먼저) · e는 임시 저장만 하고 게시 전 — 건수에 넣고 따로 셈 (11/6)
});
test('admgrWeeklyCalc (11/2 7일 점검표): 공헌이익 = 매출×36% − 광고비 · ROAS · 테스트 지출 비중', () => {
  const w = g('admgrWeeklyCalc')({ campaigns: [{ adsets: [{ id: 'a', name: '니트_R1', spend: 1000000, purchases: 50, value: 6000000 }, { id: 'b', name: '니트_R2_test', spend: 500000, purchases: 10, value: 1500000 }] }] });
  assert.equal(Math.round(w.contrib), 1200000); assert.equal(Math.round(w.roas * 100), 500); assert.equal(Math.round(w.test * 100), 33);
  assert.equal(g('admgrWeeklyCalc')({ campaigns: [] }), null);
});

console.log('주간 리포트');
test('admgrReportBuild: 기간 내 판정·추가소재·새 테스트·종료를 상품별로 묶는다', () => {
  const st = (id, m) => ({ id, adset_id: 's' + id, adset_name: `${m.p || '니트'}_R1_28_260901_test`, name: 'ad' + id, reg_date: m.reg || '2026-09-09',
    effective_status: m.es || 'ACTIVE', status: m.es || 'ACTIVE', gone: !!m.gone, spend: m.spend ?? 1000, purchases: m.pur ?? 1, value: m.val ?? 5000, meta: m.meta || {} });
  const rows = [
    st('1', { meta: { verdict: 'good', verdict_at: '2026-09-10T01:00:00Z', asset_req_at: '2026-09-10T02:00:00Z' }, spend: 5000 }),
    st('2', { meta: { verdict: 'good', verdict_at: '2026-08-01T00:00:00Z' } }),                       // 기간 밖 우수 → 제외
    st('3', { meta: { verdict: 'good', updated_at: '2026-09-11T00:00:00Z' } }),                       // verdict_at 없는 옛 판정 → updated_at
    st('4', { p: '블라우스', meta: { verdict: 'meh', verdict_at: '2026-09-08T00:00:00Z' } }),
    st('5', { p: '블라우스', reg: '2026-09-10' }),                                                    // 새 테스트
    st('6', { reg: '2026-09-10', es: 'PAUSED' }),                                                     // 종료
    st('7', { reg: '2026-08-20', es: 'PAUSED' }),                                                     // 기간 밖 등록 → 제외
    st('8', { reg: '2026-08-01', meta: { asset_req_at: '2026-07-01T00:00:00Z', asset_done_at: '2026-09-11T00:00:00Z' } }), // 제작완료
  ].map(a => ({ ...a, st: g('admgrTestStatusOf')(a, a.meta) }));
  const rep = g('admgrReportBuild')(rows, 7, '2026-09-11');
  assert.equal(rep.from, '2026-09-05');
  const by = Object.fromEntries(rep.secs.map(s => [s.key, s]));
  assert.equal([by.good.n, by.pending.n, by.done.n, by.meh.n, by.fresh.n, by.ended.n].join(), '2,1,1,1,1,1');
  assert.equal(JSON.stringify(by.good.groups.map(x => [x.name, x.ads.map(a => a.id)])), JSON.stringify([['니트', ['1', '3']]]));   // 지출 큰 순 (vm 렐름 차이로 JSON 비교)
  assert.equal(by.meh.groups[0].name, '블라우스');
  assert.equal(rep.all.length, 6);   // 1·3·8·4·5·6 (1은 우수+진행 중 중복 제거)
  const txt = g('admgrReportText')(rep);
  assert.ok(txt.includes('■ 우수 → 추가소재 제작 요청 (2)') && txt.includes('[니트]') && txt.includes('ROAS 1.0') && txt.includes('요청 09/10'), txt);
  const html = g('admgrReportHtml')(rep, { '1': 'https://x/y.jpg' });
  assert.ok(html.includes('src="https://x/y.jpg"') && html.includes('종료·OFF'));
});

test('admgrRecommend: D+2부터, 우수 = 구매 3↑ & ROAS 550%↑, OFF = ROAS 450% 미만 · 구매 0은 3만↑ (10/28 ROAS 기준)', () => {
  vm.runInContext("admgr.products = [{ name: '루즈핏 니트 (자체제작)', price: 50000, supply: 20000 }]; admgrPI = null; admgrTJudge = { ...ADMGR_TJUDGE_DEFAULT };", ctx);
  const ad = (m) => ({ id: 'x', adset_id: 'sx', adset_name: m.set || '루즈핏 니트_R1_28_260901_test', name: 'ad', reg_date: m.reg || '2026-01-01', st: 'eval', meta: m.meta || {}, spend: m.sp ?? 50000, purchases: m.pur, value: m.val ?? m.pur * 50000 });
  const WED = Date.parse('2026-10-28T03:00:00Z'), k = (m, now = WED) => g('admgrRecommend')(ad(m), now).k;   // 평일 기준 — 금~일 보류는 아래에서 따로
  assert.equal(k({ pur: 1 }), 'off');                         // ROAS 100%
  assert.equal(k({ pur: 0 }), 'off');                         // 구매 0 · 5만 씀 (3만↑)
  assert.equal(k({ pur: 0, sp: 20000 }), 'wait');             // 구매 0 · 2만 — 아직
  assert.equal(k({ pur: 6 }), 'good');                        // ROAS 600%
  assert.equal(k({ pur: 5 }), 'wait');                        // ROAS 500% — 450~550%
  const s = g('admgrRecommend')(ad({ pur: 2, val: 300000 }), WED); assert.equal(s.k + ':' + !!s.sample, 'wait:true');   // 600%로 좋지만 2건
  // 10/29: 금·토·일(KST)엔 ROAS 450% 미만 OFF를 월요일로 보류, 구매 0·3만↑ OFF와 우수는 그대로
  const FRI = Date.parse('2026-10-30T03:00:00Z'), SUN23 = Date.parse('2026-11-01T14:30:00Z'), MON = Date.parse('2026-11-01T15:30:00Z');   // 일 23:30 · 월 00:30 KST
  assert.equal([FRI, SUN23, MON].map(n => k({ pur: 1 }, n)).join(), 'wait,wait,off');
  assert.equal(g('admgrRecommend')(ad({ pur: 1 }), FRI).weekend, true);
  assert.equal(k({ pur: 0 }, FRI) + ',' + k({ pur: 6 }, FRI), 'off,good');
  assert.equal(k({ pur: 3, sp: 20000, val: 120000 }), 'good');   // 금액 조건 없음 — 2만원에 3장, ROAS 600%
  assert.equal(k({ pur: 3, reg: g('todayStr')(-1) }), 'watch');   // D+1
  assert.equal(g('admgrRecommend')(ad({ pur: 6, meta: { verdict: 'off' } })), null);   // 확정한 건 추천 안 함
  assert.equal(k({ set: '없는상품_R1_test', pur: 6 }), 'good');   // 상품을 못 찾아도 같은 ROAS 기준
});

test('admgrTestStage: 테스트 중 → 판정할 차례 → 판정 끝, OFF 판정은 상태만 (광고 상태 무관)', () => {
  const f = g('admgrTestStage'), st = g('admgrTestStatusOf');
  const mk = (o) => { const a = { id: '1', reg_date: '2026-01-01', spend: 40000, purchases: 1, effective_status: 'ACTIVE', ...o }; a.meta = o.meta || {}; a.st = st(a, a.meta); return a; };
  assert.equal(f(mk({ reg_date: g('todayStr')(0) })), 'run');
  assert.equal(f(mk({ spend: 10000 })), 'judge');          // 소액이어도 D+2면 판정할 차례
  assert.equal(f(mk({})), 'judge');
  assert.equal(f(mk({ spend: 10000, effective_status: 'PAUSED' })), 'judge');   // 기준 전에 직접 끈 것도 판정 대상
  const off = mk({ meta: { verdict: 'off' } });
  assert.equal(f(off) + ':' + off.st + ':' + off.effective_status, 'done:off:ACTIVE');
  assert.equal(f(mk({ gone: true, meta: { verdict: 'good' } })), 'gone');
  assert.equal(f(mk({ meta: { hidden: true } })), 'hidden');
});

test('admgrFmtOf: 세트명에서 형식·릴스/이미지', () => {
  const f = n => { const r = g('admgrFmtOf')(n); return r.fmt + ':' + r.kind; };
  assert.equal(f('피넛 프릴 블라우스_P2_다나대표_26_261012_test'), '다나대표:이미지');
  assert.equal(f('헤이 나그랑 맨투맨 원피스_R3_착용컷_22_260929_test'), '착용컷:릴스');
  assert.equal(f('로렌 루즈핏 케이블 가디건_인스타게시물_26_261012_test'), '인스타게시물:');
  assert.equal(f('상품명_260901_test'), '기타:');
});

test('admgrFunnelDiag: 중앙값 기준 후크·클릭·랜딩·장바구니·상세 진단', () => {
  const base = g('admgrFunnelBase')([
    { imp: 10000, clicks: 100, v3: 3000, lpv: 80, atc: 10, purchases: 5 }, { imp: 20000, clicks: 240, v3: 5000, lpv: 200, atc: 20, purchases: 8 }, { imp: 500, clicks: 50, v3: 400, lpv: 40, purchases: 1 },   // 노출 500은 기준선에서 제외
  ]);
  assert.equal(base.n, 2); assert.ok(Math.abs(base.ctr - 0.011) < 0.001);
  const d = a => g('admgrFunnelDiag')({ spend: 50000, ...a }, base).k;
  assert.equal(d({ imp: 800, clicks: 10 }), 'nodata');
  assert.equal(d({ imp: 10000, clicks: 110, v3: 1500, lpv: 90, purchases: 3 }), 'hook');            // 3초 15% < 중앙값 27.5%×0.7
  assert.equal(d({ imp: 10000, clicks: 50, v3: 3000, lpv: 40, purchases: 3 }), 'click');           // CTR 0.5% < 1.1%×0.7
  assert.equal(d({ imp: 10000, clicks: 120, v3: 3000, lpv: 50, purchases: 3 }), 'landing');        // 도착 42% < 60%
  assert.equal(d({ imp: 10000, clicks: 120, v3: 3000, lpv: 100, atc: 10, purchases: 1 }), 'cart'); // 장바구니→구매 10% < 중앙값 45%의 절반
  assert.equal(d({ imp: 10000, clicks: 120, v3: 3000, lpv: 100, atc: 1, purchases: 0 }), 'detail');// 클릭 평균 이상, 구매 0, 지출 5만
  assert.equal(d({ imp: 10000, clicks: 120, v3: 3000, lpv: 100, atc: 2, purchases: 8, value: 400000 }), 'good');
  assert.equal(d({ imp: 10000, clicks: 120, v3: 3000, lpv: 100, atc: 2, purchases: 8, value: 30000 }), 'loss');   // 구매는 있는데 ROAS 0.6 < 손익분기
  assert.ok(g('admgrFunnelCell')({ imp: 10000, clicks: 120, v3: 3000, lpv: 100, freq: 3.4, purchases: 8, value: 400000, spend: 50000 }, base).includes('빈도 3.4'));
});

test('admgrTrend: 스냅샷 기준 최근 7일·일별 증분·식음 판정', () => {
  const rows = [['2026-09-04', 100000, 10, 500000], ['2026-09-05', 110000, 11, 550000], ['2026-09-10', 150000, 12, 580000], ['2026-09-11', 170000, 12, 590000]]
    .map(([day, spend, purchases, value]) => ({ ad_id: '1', day, spend, purchases, value }));
  const map = new Map([['1', rows]]);
  const f = g('admgrTrend');
  const tr = f({ id: '1', reg_date: '2026-08-01', spend: 200000, purchases: 13, value: 620000 }, map, '2026-09-12');
  assert.equal(tr.days, 4);
  assert.equal([tr.recent.spend, tr.recent.purchases, tr.recent.value].join(), '90000,2,70000');     // 누적 − 09/05 행(7일 전 이하 최신)
  assert.equal(tr.daily.map(d => d.day + ':' + d.spend).join(), '2026-09-10:40000,2026-09-11:20000,2026-09-12:30000');
  assert.ok(tr.tired);   // 최근 ROAS 0.78 < 누적 3.1의 절반, 지출 9만 ≥ 3만, 구매 13 ≥ 5
  const ok = f({ id: '1', reg_date: '2026-08-01', spend: 200000, purchases: 20, value: 1000000 }, map, '2026-09-12');
  assert.ok(!ok.tired);
  assert.equal(f({ id: '2', spend: 1000 }, map, '2026-09-12'), null);
  const html = g('admgrSparkHtml')(tr, 2);
  assert.ok(html.includes('<svg') && html.includes('식음') && html.includes('7일 0.8'));
  const young = f({ id: '1', reg_date: '2026-08-01', spend: 200000, purchases: 13, value: 620000 }, new Map([['1', rows.slice(3)]]), '2026-09-12');
  assert.ok(g('admgrSparkHtml')(young, 2).includes('추세 1일'));
});

test('admgrProfit: 마진율 × (1−순반품률) 순이익과 S/A/B/C 등급', () => {
  vm.runInContext("admgr.products = [{ no: 10, name: '루즈핏 니트 (자체제작)', price: 50000, supply: 20000 }]; admgrPI = null; admgr.best.nrDay = '2026-09-12'; admgr.best.nrTotal = 12; admgr.best.nr = new Map([[10, { product_no: 10, total_qty: 40, return_qty: 8, net_return_rate: 20 }]]);", ctx);
  const f = g('admgrProfit');
  const pf = f('루즈핏 니트_R1_28_260901_test', { spend: 100000, purchases: 10, value: 500000 });   // 마진율 56% · 반품 20% → 500000×.56×.8 − 100000 = 124,000
  assert.equal(Math.round(pf.net), 124000); assert.equal(pf.grade, 'S'); assert.ok(pf.rrSrc.startsWith('상품'));
  assert.equal(f('루즈핏 니트_R1', { spend: 100000, purchases: 3, value: 150000 }).grade, 'C');     // 67,200 − 100,000 < 0
  assert.equal(f('루즈핏 니트_R1', { spend: 100000, purchases: 5, value: 300000 }).grade, 'B');     // 134,400 − 100,000 = 34,400 → ROI 0.34
  assert.equal(f('없는 상품_R1', { spend: 1, value: 1 }), null);
  vm.runInContext("admgr.best.nr = new Map();", ctx);
  assert.equal(f('루즈핏 니트_R1', { spend: 100000, purchases: 10, value: 500000 }).rrSrc.slice(0, 2), '몰 ');   // 상품 행 없음 → 몰 평균 12%
  assert.ok(g('admgrGradeBadge')(pf).includes('>S<'));
});

test('admgrReportBuild(cmp·dirs): OFF·우수 공통점 비교, 실패 이유 분포, 추가소재 방향', () => {
  vm.runInContext("admgr.products = [{ no: 1, name: '루즈핏 니트 (자체제작)', price: 50000, supply: 20000 }]; admgrPI = null;", ctx);
  const ad = (id, m) => ({ id, adset_id: 's' + id, adset_name: m.set, name: 'ad' + id, reg_date: m.reg || '2026-09-10', gone: false, effective_status: m.es || 'ACTIVE', status: m.es || 'ACTIVE',
    spend: m.spend ?? 50000, purchases: m.pur ?? 0, value: m.val ?? 0, imp: m.imp ?? 10000, clicks: m.clicks ?? 100, v3: m.v3 ?? 0, lpv: m.lpv ?? 90, atc: m.atc ?? 2, meta: m.meta || {} });
  const good = { verdict: 'good', verdict_at: '2026-09-11T00:00:00Z' };
  const rows = [
    ad('1', { set: '루즈핏 니트_R1_사이즈_28_260910_test', pur: 8, val: 400000, v3: 3500, clicks: 300, lpv: 280, meta: good }),
    ad('2', { set: '루즈핏 니트_R2_사이즈_28_260910_test', pur: 7, val: 350000, v3: 3200, clicks: 280, lpv: 260, meta: good }),
    ad('3', { set: '루즈핏 니트_R3_핏_28_260910_test', pur: 6, val: 300000, v3: 3000, clicks: 250, lpv: 240, meta: good }),
    ad('4', { set: '스커트_P1_20_260910_test', es: 'PAUSED', clicks: 40 }),                       // OFF · 클릭 약함
    ad('5', { set: '스커트_P2_20_260910_test', es: 'PAUSED', clicks: 45 }),                       // OFF · 클릭 약함
    ad('6', { set: '블라우스_R1_15_260910_test', es: 'PAUSED', v3: 800, clicks: 250, lpv: 240 }),   // OFF · 후크 약함
    ad('7', { set: '바지_R1_10_260901_test', es: 'PAUSED', reg: '2026-08-01' }),                  // 기간 밖 등록 → 비교 제외
  ].map(a => ({ ...a, st: g('admgrTestStatusOf')(a, a.meta) }));
  const cre = new Map([['1', { kind: 'video', file_name: '루즈핏 니트_R1_사이즈_28_260910_test.mov', created_by_name: '김도희', text: { message: '77사이즈도 편해요' } }],
    ['2', { kind: 'video', file_name: '루즈핏 니트_R2_사이즈_28_260910_test.mov', created_by_name: '김도희', text: { message: '허리 편함' } }],
    ['3', { kind: 'video', file_name: '루즈핏 니트_R3_핏_28_260910_test.mov', created_by_name: '박민규', text: { message: '체형커버 굿' } }]]);
  const ai = { at: '2026-09-12T00:00:00Z', text: 'AI 해석 본문', tags: { '1': { cut: '시연', text: true, size: true }, '2': { cut: '시연', text: true, size: false }, '3': { cut: '시연', text: false, size: false }, '4': { cut: '정면', text: false, size: false } } };
  const rep = g('admgrReportBuild')(rows, 7, '2026-09-12', { cre, ai });
  const c = rep.cmp;
  assert.equal(c.off.n + ',' + c.good.n, '3,3');
  const ax = Object.fromEntries(c.axes.map(x => [x.k, x]));
  assert.equal(JSON.stringify(ax.fmt.good), JSON.stringify([['릴스', 3]]));
  assert.equal(JSON.stringify(ax.fmt.off), JSON.stringify([['이미지', 2], ['릴스', 1]]));
  assert.equal(JSON.stringify(ax.price.good), JSON.stringify([['5~8만', 3]]));
  assert.equal(JSON.stringify(ax.cut.off), JSON.stringify([['정면', 1]]));
  // 영상 태그(프레임 전체 분석)가 있으면 썸네일 태그보다 우선 — 1번 소재는 착용이 아니라 시연으로 잡힌다
  const rep2 = g('admgrReportBuild')(rows, 7, '2026-09-12', { cre, ai, vtags: { '1': { hook: '손 시연', cuts: 9, scenes: [{ t: 0, kind: '시연' }, { t: 2, kind: '시연' }, { t: 5, kind: '착용' }], subtitles: [{ t: 0, text: '77사이즈' }], size_number: { shown: true, t: 1 } } } });
  const ax2 = Object.fromEntries(rep2.cmp.axes.map(x => [x.k, x]));
  assert.equal(JSON.stringify(ax2.vhook.good), JSON.stringify([['손 시연', 1]]));
  assert.equal(JSON.stringify(ax2.cutsB.good), JSON.stringify([['컷 8+', 1]]));
  assert.equal(ax2.cut.goodN, 3);   // 영상 1 + 썸네일 2·3
  assert.equal(JSON.stringify(ax2.size.good), JSON.stringify([['없음', 2], ['사이즈 숫자 노출', 1]]));
  assert.equal(c.reasons.map(r => r.label + r.n).join(), '클릭 약함2,후크 약함1');
  assert.ok(c.commonGood.includes('형식 릴스 100% (OFF 33%)') && c.commonGood.includes('가격대 5~8만 100% (OFF 0%)') && c.commonGood.includes('AI 장면 유형 시연 100% (OFF 0%)'), c.commonGood.join('|'));
  assert.ok(c.commonOff.includes('형식 이미지 67% (우수 0%)'), c.commonOff.join('|'));
  assert.ok(c.thin);
  const D = Object.fromEntries(rep.dirs.map(d => [d.name, d]));
  assert.equal(D['루즈핏 니트'].kind, 'good');
  assert.ok(D['루즈핏 니트'].asks[0].includes('사이즈·핏') && D['루즈핏 니트'].asks.includes('이미지 변형 1개') && D['루즈핏 니트'].asks.includes('문구에 사이즈 숫자·체형커버 훅'));
  assert.ok(D['스커트'].asks[0].startsWith('소구점 바꿔서') && D['블라우스'].asks[0].startsWith('첫 1초'));
  assert.equal(rep.all.length, 6);
  const txt = g('admgrReportText')(rep);
  assert.ok(txt.includes('■ 비교표 (OFF 3 vs 우수 3)') && txt.includes('실패 이유 클릭 약함 2') && txt.includes('■ 이번 주 할 일') && txt.includes('☐ 루즈핏 니트 —') && txt.includes('■ AI 해석 원문') && txt.includes('AI 해석 본문'), txt.slice(0, 600));
  const sum = g('admgrReportText')(rep, 'summary');
  assert.ok(sum.includes('■ 결론') && sum.includes('통한 것:') && sum.includes('☐ 스커트 —') && !sum.includes('비교표'), sum);
  const S = g('admgrReportSummary')(rep);
  assert.equal(S.kpi.good + ',' + S.kpi.off + ',' + S.kpi.rate, '3,3,50');
  assert.ok(S.todo[0].name === '루즈핏 니트' && S.todo.some(t => t.kind === 'off'));
  const html = g('admgrReportHtml')(rep, {});
  assert.ok(html.includes('이번 주 할 일') && html.includes('왜 안 터졌나') && html.includes('<details') && html.includes('AI 해석 본문') && html.includes('OFF·우수 공통점과 비교표 전체'));
});

test('admgrReportBuild(pro): 태그 기여도·예산 누수·팀 속도·회고·식음·패턴', () => {
  vm.runInContext("admgr.products = [{ no: 1, name: '루즈핏 니트 (자체제작)', price: 50000, supply: 20000 }]; admgrPI = null;", ctx);
  const ad = (id, m) => ({ id, adset_id: 's' + id, adset_name: m.set, name: 'ad' + id, reg_date: m.reg || '2026-09-10', gone: false, effective_status: m.es || 'ACTIVE', status: m.es || 'ACTIVE',
    spend: m.spend ?? 50000, purchases: m.pur ?? 0, value: m.val ?? 0, imp: m.imp ?? 10000, clicks: m.clicks ?? 100, v3: m.v3 ?? 0, lpv: m.lpv ?? 90, atc: m.atc ?? 2, meta: m.meta || {} });
  const good = { verdict: 'good', verdict_at: '2026-09-11T00:00:00Z' };
  const rows = [
    ad('1', { set: '루즈핏 니트_R1_사이즈_28_260910_test', pur: 8, val: 400000, v3: 3500, clicks: 300, lpv: 280, meta: good }),
    ad('2', { set: '루즈핏 니트_R2_사이즈_28_260910_test', pur: 7, val: 350000, v3: 3200, clicks: 280, lpv: 260, meta: good }),
    ad('3', { set: '루즈핏 니트_R3_핏_28_260910_test', pur: 6, val: 300000, v3: 3000, clicks: 250, lpv: 240, meta: good }),
    ad('4', { set: '스커트_P1_20_260910_test', es: 'PAUSED', clicks: 40 }),
    ad('5', { set: '스커트_P2_20_260910_test', es: 'PAUSED', clicks: 45 }),
    ad('6', { set: '블라우스_R1_15_260910_test', es: 'PAUSED', v3: 800, clicks: 250, lpv: 240 }),
    ad('8', { set: '루즈핏 니트_R0_28_260820_test', reg: '2026-08-20', meta: { verdict: 'good', verdict_at: '2026-09-02T00:00:00Z' } }),   // 직전 기간 우수 → 회고 대상 (기간 밖이라 기여도엔 안 들어감)
  ].map(a => ({ ...a, st: g('admgrTestStatusOf')(a, a.meta) }));
  const cre = new Map([['1', { kind: 'video', file_name: '루즈핏 니트_R1_사이즈_28_260910_test.mov', created_by_name: '김도희', text: { message: '77사이즈도 편해요' } }],
    ['2', { kind: 'video', file_name: '루즈핏 니트_R2_사이즈_28_260910_test.mov', created_by_name: '김도희', text: { message: '허리 편함' } }],
    ['3', { kind: 'video', file_name: '루즈핏 니트_R3_핏_28_260910_test.mov', created_by_name: '박민규', text: { message: '체형커버 굿' } }]]);
  const trend = new Map([['1', [{ day: '2026-09-03', spend: 10000, purchases: 6, value: 370000 }, { day: '2026-09-04', spend: 15000, purchases: 7, value: 380000 }, { day: '2026-09-10', spend: 30000, purchases: 7, value: 385000 }]]]);
  const rep = g('admgrReportBuild')(rows, 7, '2026-09-12', { cre, trend });
  const p = rep.pro;
  assert.equal(p.attr.n + ',' + p.attr.roasAll, '6,3.5');                      // 기간 안 소재 6개 · 지출 30만 대비 매출 105만
  const A = Object.fromEntries(p.attr.all.map(x => [x.k + ':' + x.v, x]));
  assert.equal(A['fmt:릴스'].n + ',' + A['fmt:릴스'].roas.toFixed(2), '4,5.25');
  assert.equal(A['fmt:이미지'].roas, 0);
  assert.ok(p.attr.up.some(x => x.v === '릴스') && p.attr.down.some(x => x.v === '이미지'));
  assert.ok(!p.attr.all.some(x => /미기입|미상|외부 등록/.test(String(x.v))), JSON.stringify(p.attr.all.map(x => x.v)));   // 태그 없는 값은 기여도에서 제외
  assert.equal(p.leak.n + ',' + p.leak.pct, '3,50');                           // 구매 0 소재 3개에 지출 절반
  assert.equal([p.pipe.perWeek, p.pipe.rate, p.pipe.costPerWin].join(), '3,50,50000');
  assert.equal([p.dec.n, p.dec.good, p.dec.prev.n, p.dec.prev.alive, p.dec.prev.held].join(), '3,3,1,1,0');
  assert.equal(p.fatigue.n, 1);                                                // 최근 7일 ROAS 0.6 < 누적 8.0의 절반
  assert.ok(p.play.verified.some(x => x.v === '릴스'), JSON.stringify(p.play.verified));
  assert.equal(p.conf.length, 0);                                              // 평가중(판정 후보) 소재 없음
  const txt = g('admgrReportText')(rep);
  assert.ok(txt.includes('■ 지금 손 쓸 것') && txt.includes('■ 성과를 만든 것') && txt.includes('■ 다음 소재 규칙') && txt.includes('식음 1개'), txt.slice(0, 900));
  assert.ok(g('admgrReportText')(rep, 'summary').includes('■ 지금 손 쓸 것'));       // 경보는 요약 복사에도
  const html = g('admgrReportHtml')(rep, {});
  assert.ok(html.includes('지금 손 쓸 것') && html.includes('성과를 만든 것') && html.includes('판정 신뢰도') && html.includes('팀 속도와 결정') && html.includes('다음 소재 규칙') && html.includes('부록 — 지표 정의와 한계'));
  assert.ok(html.split('산점도').length === 2 && html.includes('내용이 겹쳐 뺐어요'));    // 시안에서 덜어낸 것 — 부록의 '안 넣은 것' 한 줄로만 남는다
});

test('admgrReportConf: 구매 표본으로 ROAS 범위, 기준선 넘으면 뒤집힐 수 있음', () => {
  vm.runInContext("admgr.products = [{ name: '루즈핏 니트 (자체제작)', price: 50000, supply: 20000 }]; admgrPI = null;", ctx);   // 기준선 = ADMGR_ROAS (우수 5.5 · OFF 4.5, 10/28)
  const ad = (id, m) => ({ id, adset_id: 's' + id, adset_name: '루즈핏 니트_R' + id + '_28_260910_test', name: 'ad' + id, reg_date: '2026-09-01', st: 'eval', gone: false,
    effective_status: 'ACTIVE', spend: 50000, purchases: m.pur, value: m.val, meta: {} });
  const C = g('admgrReportConf')([ad('1', { pur: 6, val: 300000 }), ad('2', { pur: 30, val: 400000 }), ad('3', { pur: 0, val: 0 })]);
  const m = Object.fromEntries(C.map(x => [x.a.id, x]));
  assert.equal(m['1'].lvl + ',' + m['1'].risky, '참고 가능,true');     // ROAS 6.0인데 범위 3.6~8.4 → 우수 기준 5.5 아래까지 걸친다
  assert.equal(m['2'].lvl + ',' + m['2'].risky, '판정 가능,false');    // 구매 30 → 범위 6.5~9.5, 기준선 위
  assert.equal(m['3'].lvl + ',' + m['3'].r.k, '구매 없음,off');
  assert.ok(Math.abs(m['1'].lo - 3.551) < 0.01 && Math.abs(m['1'].hi - 8.449) < 0.01);
});

test('admgrTodoMerge: 저장본 done 유지 · 지난주 미완료 이어받기 · 지난주 완료율', () => {
  const cur = [{ name: '루즈핏 니트', text: '릴스 2개', kind: 'good', why: '우수 3' }, { name: '스커트', text: '점검', kind: 'off', why: 'OFF 2' }];
  const saved = [{ key: '루즈핏니트|good', name: '루즈핏 니트', text: '옛 문장', kind: 'good', done: true, doneAt: '2026-09-10T00:00:00Z', doneBy: '김도희', addedAt: '2026-09-10T00:00:00Z' },
    { key: '블라우스|good', name: '블라우스', text: '이미지 1개', kind: 'good', done: false, addedAt: '2026-09-10T00:00:00Z' },
    { key: '오래된|off', name: '오래된', text: 'x', kind: 'off', done: false, addedAt: '2026-06-01T00:00:00Z' }];
  const m = g('admgrTodoMerge')(cur, saved, '2026-09-17');
  assert.equal(m.items.map(x => `${x.name}:${x.done ? 1 : 0}:${x.carried ? 1 : 0}`).join(), '루즈핏 니트:1:0,스커트:0:0,블라우스:0:1');   // 완료 유지 · 새 항목 · 지난주 미완료 이어받기(30일 지난 건 제외)
  assert.equal(m.items[0].text, '릴스 2개');   // 문장은 이번 리포트 것
  assert.equal(m.prev.n + '/' + m.prev.done, '3/1');
});

test('admgrBestReportBuild: 스냅샷 기준 기간 증분·전주 대비·패턴·상품 판단·테스트 효율', () => {
  const ad = (id, m) => ({ id, adset_id: 's' + id, adset_name: m.set, name: 'ad' + id, reg_date: m.reg || '2026-08-01', gone: false,
    effective_status: m.es || 'ACTIVE', status: m.es || 'ACTIVE', spend: m.spend, purchases: m.pur, value: m.val, meta: m.meta || {} });
  const tests = [
    ad('1', { set: '루즈핏 니트_R1_28_260801_test', spend: 100000, pur: 10, val: 500000, meta: { verdict: 'good', verdict_at: '2026-09-10T00:00:00Z' } }),
    ad('2', { set: '루즈핏 니트_R2_28_260801_test', spend: 50000, pur: 2, val: 60000 }),
    ad('3', { set: '스커트_P1_20_260908_test', reg: '2026-09-08', spend: 40000, pur: 4, val: 200000, meta: { verdict: 'good', verdict_at: '2026-09-11T00:00:00Z' } }),
    ad('4', { set: '블라우스_R1_15_260810_test', spend: 90000, pur: 1, val: 30000, es: 'PAUSED', meta: { verdict: 'meh', verdict_at: '2026-09-09T00:00:00Z' } }),
    ad('5', { set: '바지_R1_10_260909_test', reg: '2026-09-09', spend: 3000, pur: 0, val: 0, es: 'PAUSED' }),
  ].map(a => ({ ...a, st: g('admgrTestStatusOf')(a, a.meta) }));
  const best = [{ adset_id: 's1', adset_name: '루즈핏 니트_R1_28_260801_test', created_at: '2026-08-20T00:00:00Z' }, { adset_id: 's2', adset_name: '루즈핏 니트_R2_28_260801_test', created_at: '2026-09-06T00:00:00Z' },
    { adset_id: 's3', adset_name: '스커트_P1_20_260908_test', created_at: '2026-09-11T00:00:00Z' }, { adset_id: 's4', adset_name: '블라우스_R1_15_260810_test', created_at: '2026-08-15T00:00:00Z' }];
  const bestAds = [{ id: '1', adset_id: 's1', effective_status: 'ACTIVE', is_video: true }, { id: '2', adset_id: 's2', effective_status: 'ACTIVE', is_video: true },
    { id: '3', adset_id: 's3', effective_status: 'ACTIVE', is_video: false }, { id: '4', adset_id: 's4', effective_status: 'PAUSED', is_video: true }];
  // 1: 기준선 둘 다 있음(증분 = 20,000/3/100,000 · 이전 = 30,000) · 2: 이번 기준선만(옛 소재 → 이전 미상) · 4: 스냅샷 없음(누적, approx) · 3·5: 기간 안 등록(누적 = 증분)
  const dayRows = [{ ad_id: '1', day: '2026-08-29', spend: 50000, purchases: 5, value: 250000 }, { ad_id: '1', day: '2026-09-05', spend: 80000, purchases: 7, value: 400000 },
    { ad_id: '2', day: '2026-09-04', spend: 45000, purchases: 2, value: 60000 }];
  const cre = new Map([['1', { file_name: '니트_R1_사이즈_28_260801_test.mov', created_by_email: 'kim@x.com', text: { message: '77사이즈도 편해요' } }], ['3', { file_name: '스커트_P1_핏_20_260908_test.jpg', created_by_email: 'kim@x.com', text: { message: '가을에 딱' } }],
    ['5', { file_name: '바지_R1_10_260909_test.mov', created_by_email: 'lee@x.com' }]]);
  const products = [{ name: '루즈핏 니트 (자체제작)', price: 39000, supply: 15000 }, { name: '스커트', price: 89000, supply: 30000 }];
  const rep = g('admgrBestReportBuild')({ tests, best, bestAds, dayRows, cre, products }, 7, '2026-09-11');
  assert.equal(rep.from + ' ' + rep.prevFrom, '2026-09-05 2026-08-29');
  assert.equal(rep.approx, 1);
  assert.equal([rep.S.best.n, rep.S.best.active, rep.S.best.cur.spend, rep.S.best.cur.purchases, rep.S.best.prev.spend].join(), '4,3,155000,8,30000');   // 1:20000+2:5000+3:40000+4:90000 / 구매 3+0+4+1
  assert.equal(rep.newBest.join('|'), '루즈핏 니트_R2_28_260801_test|스커트_P1_20_260908_test');
  assert.equal(rep.offBest.join('|'), '블라우스_R1_15_260810_test');
  assert.equal(rep.top[0].name, '스커트_P1_20_260908_test');   // ROAS 5.0 동률(니트1 20,000·스커트 40,000) → 지출 큰 순
  assert.equal(rep.fmt.map(b => b.k + b.n).join(), '이미지1,릴스3');
  assert.equal(rep.tags.map(b => b.k).join(), '사이즈,핏,미기입');
  assert.equal(rep.price.map(b => b.k + ':' + b.n).join(), '8만 이상:1,3~5만:2,가격 미상:1');
  assert.equal(rep.formula.hit + '/' + rep.formula.n, '1/2');
  assert.equal(rep.prods.map(p => p.name + ':' + p.v).join(), '루즈핏 니트:expand,스커트:more,블라우스:replace');
  assert.equal([rep.eff.reg, rep.eff.good, rep.eff.meh, rep.eff.off].join(), '2,2,1,1');
  assert.equal(JSON.stringify(rep.eff.by), JSON.stringify([{ who: 'kim', n: 1, good: 1 }, { who: 'lee', n: 1, good: 0 }]));
  assert.ok(rep.actions.md[0].includes('니트') && rep.actions.ct.some(x => x.includes("'사이즈'")));
  assert.equal(rep.top5.map(a => a.id).join(), '1,3,4,2');   // 순이익 없음(pf 미주입) → 기간 ROAS순 (1·3 동률 5.0, 4는 0.3, 2는 0)
  assert.ok(rep.lines.hero.includes('루즈핏 니트') && rep.lines.next.includes('확장 1개'), JSON.stringify(rep.lines));
  assert.equal(rep.todoRule.filter(t => t.kind === 'md').length, 3);
  assert.equal(rep.todoRule.filter(t => t.kind === 'ct').map(t => t.name).join(), '루즈핏 니트,스커트');   // 교체 검토(블라우스)는 변형 요청 없음
  const txt = g('admgrBestReportText')(rep, { text: '■ 이번 주 한 줄 평\nAI 한 줄 평\n■ 왜 터졌나\nAI 이유', at: '2026-09-11T09:00:00Z' });
  assert.ok(txt.includes('■ 결론') && txt.includes('주인공: AI 한 줄 평') && txt.includes('[확장] 루즈핏 니트') && txt.includes('[MD팀]') && txt.includes('■ AI 해석 원문'), txt.slice(0, 500));
  const sum = g('admgrBestReportText')(rep, null, 'summary');
  assert.ok(sum.includes('주인공: 루즈핏 니트') && sum.includes('☐ 루즈핏 니트 — 재고 확인') && !sum.includes('상품 판단'), sum);
  const html = g('admgrBestReportHtml')(rep, null);
  assert.ok(html.includes('베스트 소재 리포트') && html.includes('교체 검토') && html.includes('rp-cards') && html.includes('경보') && html.includes('<details'));
});

console.log('⑤ 소재 메뉴 단독 화면 (테스트 소재·베스트소재)');
test('showMenu(atest): 광고관리자 섹션을 test 탭만으로, admgr 복귀 시 이전 탭 복원', () => {
  vm.runInContext("admgr.view = 'camp';", ctx);
  g('showMenu')('atest'); assert.equal(g('admgr').solo, 'test'); assert.equal(g('admgr').view, 'test'); assert.equal(els['sec-admgr'].style.display, 'block');
  assert.ok(!els['admgr-body'].innerHTML.includes('class="mtabs"')); assert.ok(els['admgr-title'].innerHTML.includes('테스트 소재'));
  g('showMenu')('abest'); assert.equal(g('admgr').view, 'best');
  g('showMenu')('admgr'); assert.equal(g('admgr').solo, null); assert.equal(g('admgr').view, 'camp'); assert.ok(els['admgr-body'].innerHTML.includes('class="mtabs"'));
});

console.log('⑥ 로컬 Claude 실행기 (문구생성·주간 해석)');
{
  const C = await import(new URL('scripts/claude.mjs', root));
  test('claudeError: 한도·로그인·미설치·기타를 한국어 한 문장으로', () => {
    assert.ok(C.claudeError("You've reached your Fable limit. Switch to another model").startsWith('Claude 사용량 한도 초과'));
    assert.ok(C.claudeError('Not logged in · Please run /login').startsWith('로그인이 필요'));
    assert.ok(C.claudeError('', { code: 'ENOENT', message: 'spawn claude ENOENT' }).startsWith('claude 명령을 찾을 수 없'));
    assert.equal(C.claudeError('\n  Something broke\nmore', null), 'Claude Code 실행 실패: Something broke');
  });
  const calls = [];
  const fail = (stdout, status = 1) => Object.assign(new Error('Command failed: claude'), { stdout, stderr: '', status });
  const fake = (_c, args) => { const m = args[args.indexOf('--model') + 1]; calls.push(m); if (m === 'claude-fable-5-1') throw fail("You've reached your Fable limit."); return '카피 본문'; };
  const log = process.stdout.write; process.stdout.write = () => true;
  let out; try { out = await C.runClaude('p', ['--x'], { exec: fake }); out += '|' + await C.runClaude('p2', [], { exec: fake }); } finally { process.stdout.write = log; }
  test('runClaude: Fable 한도면 Opus 5로 넘어가고 이후 호출도 Opus 5', () => {
    assert.equal(out, '카피 본문|카피 본문');
    assert.equal(calls.join(), 'claude-fable-5-1,claude-opus-5,claude-opus-5');
    assert.equal(C.claudeModel(), 'Opus 5 · 중간');
  });
  const allLimitErr = await C.runClaude('p', [], { exec: () => { throw fail("You've reached your Opus limit."); } }).then(() => null, e => e.message);
  const killedErr = await C.runClaude('p', [], { exec: async () => { throw Object.assign(new Error('killed'), { killed: true, stdout: '', stderr: '' }); }, timeoutMs: 12 * 60000 }).then(() => null, e => e.message);
  const ticks = []; const slow = await C.runClaude('p', [], { exec: () => new Promise(r => setTimeout(() => r('느린 응답'), 2300)), onTick: s => ticks.push(s) });
  test('runClaude: 마지막 모델도 한도면 한국어 오류, 시간 초과는 전환 없이 중단, 기다리는 동안 onTick', () => {
    assert.ok(/사용량 한도 초과/.test(allLimitErr), allLimitErr);
    assert.ok(/^시간 초과 — 12분/.test(killedErr), killedErr);
    assert.equal(slow, '느린 응답'); assert.ok(ticks.length >= 2 && ticks[ticks.length - 1] >= 1, ticks.join());   // 초 계산은 내림이라 첫 틱이 0일 수 있다
  });
  const seen = [];
    const fake2 = (_c, args) => { const m = args[args.indexOf('--model') + 1], e = args[args.indexOf('--effort') + 1]; seen.push(m + ':' + e); if (seen.length === 1) throw fail("You've reached your Opus limit."); return '문구'; };
    const log2 = process.stdout.write; process.stdout.write = () => true;
    let o; try { o = await C.runCopy('p', ['--y'], { exec: fake2 }) + '|' + await C.runCopy('p', [], { exec: fake2 }); } finally { process.stdout.write = log2; }
  test('runCopy: 광고 문구는 Opus 5 · 높음, 한도면 Fable 5.1 · 높음 (리포트 목록과 따로 기억)', () => {
    assert.equal(o, '문구|문구');
    assert.equal(seen.join(), 'claude-opus-5:high,claude-fable-5-1:high,claude-fable-5-1:high');
    assert.equal(C.claudeModel(C.COPY_MODELS), 'Fable 5.1 · 높음');
    assert.equal(C.claudeModel(), 'Opus 5 · 중간');   // 리포트용 목록 위치는 그대로
  });
}

console.log('상품 보드 (판매 순위 × 광고 효율)');
test('admgrBoardCalc: 매칭·순위·판정 4칸·유지선·표본·연결 안 됨', () => {
  const calc = g('admgrBoardCalc'), d = { prodOf: g('admgrProductOf'), norm: g('admgrNorm'), PJ: r => r.purchases || 0, VJ: r => r.value || 0, keep: 5.5 };
  const idx = [{ no: 1, name: '슬리즈 셔츠 원피스' }, { no: 2, name: '로렌 루즈핏 니트' }, { no: 3, name: '스완 플리츠 스커트' }, { no: 4, name: '헤이 나그랑' }, { no: 5, name: '품절 가디건' }]
    .map(p => ({ ...p, n: g('admgrProdKey')(p.name) })).sort((a, b) => b.n.length - a.n.length);
  const S = (name, spend, purchases, roas) => ({ name, spend, purchases, value: spend * roas });
  const H = (...sets) => ({ campaigns: [{ adsets: sets }] });
  const cur = [{ product_no: 1, paid_qty: 120, order_amount: 6e6 }, { product_no: 3, paid_qty: 50 }, { product_no: 2, paid_qty: 40 }, { product_no: 4, paid_qty: 30 }, { product_no: 5, paid_qty: 20 }];
  const prev = [{ product_no: 2, paid_qty: 80 }, { product_no: 1, paid_qty: 100 }, { product_no: 3, paid_qty: 60 }, { product_no: 4, paid_qty: 2 }, { product_no: 5, paid_qty: 20 }];
  const h7 = H(S('슬리즈 셔츠_R1_x', 1e6, 50, 7), S('상품CBO_슬리즈 셔츠 R2_y', 1e6, 50, 7), S('로렌 루즈핏 니트_P1', 1e6, 30, 6), S('스완 플리츠_R1', 1e6, 30, 6), S('헤이 나그랑_R1', 1e6, 30, 6), S('품절 가디건_R1', 1e6, 30, 6), S('리타겟팅 전체', 5e5, 10, 4));
  const h3 = H(S('슬리즈 셔츠_R1_x', 3e5, 20, 5), S('상품CBO_슬리즈 셔츠 R2_y', 3e5, 20, 5), S('로렌 루즈핏 니트_P1', 3e5, 20, 8), S('스완 플리츠_R1', 3e5, 10, 4), S('헤이 나그랑_R1', 3e5, 10, 9), S('품절 가디건_R1', 3e5, 10, 9));
  const { rows, unmatched } = calc(cur, prev, h7, h3, idx, d);
  const R = no => rows.find(r => r.no === no);
  assert.equal(R(1).metaNames.length, 1, '짧은 이름·상품CBO 접두 → 같은 상품 하나로');
  assert.equal(R(1).sp7, 2e6); assert.equal(R(1).rank, 1); assert.equal(R(1).prevRank, 2);
  assert.equal(R(1).v, 'fatigue', '판매 +20% · ROAS 700→500');
  assert.equal(Math.round(R(1).mer * 100), 300, '매출 600만 ÷ 광고비 200만');
  assert.equal(R(2).v, 'reach', '판매 −50% · ROAS 600→800 (3일 550%↑)');
  assert.equal(R(3).v, 'cool', '판매 −17% · ROAS 600→400');
  assert.equal(R(4).v, 'few', '직전 7일 판매 2개 → 표본 적음');
  assert.equal(R(5).v, 'flat', '판매 그대로 · ROAS 600→900 → 보합 (재고는 안 봄)');
  assert.equal(unmatched.map(x => x.name).join(), '리타겟팅 전체');
  const up = calc([{ product_no: 1, paid_qty: 150 }], [{ product_no: 1, paid_qty: 100 }], H(S('슬리즈 셔츠', 1e6, 50, 5)), H(S('슬리즈 셔츠', 3e5, 10, 5.4)), idx, d).rows[0];
  assert.equal(up.v, 'flat', '판매↑ 효율↑여도 3일 ROAS 540% < 550%면 보합');
  const noC = calc(null, null, h7, h3, idx, d).rows;
  assert.ok(noC.every(r => r.v === 'few' && r.mer == null && r.rank == null), '카페24 실패 → 광고 칸만');
});
test('admgrBoardCalc: 세트 목록(켜짐·예산·3일)·켜진 세트 수·광고 안 하는 판매 상위·광고 있을 수도', () => {
  const calc = g('admgrBoardCalc'), d = { prodOf: g('admgrProductOf'), norm: g('admgrNorm'), PJ: r => r.purchases || 0, VJ: r => r.value || 0, keep: 5.5 };
  const idx = [{ no: 1, name: '슬리즈 셔츠 원피스' }, { no: 2, name: '울케이프 구스다운 패딩' }, { no: 3, name: '텀블 워밍 밴딩 팬츠' }].map(p => ({ ...p, n: g('admgrProdKey')(p.name) }));
  const S = (id, name, status, budget, spend, purchases, roas) => ({ id, name, status, budget, spend, purchases, value: spend * roas });
  const h7 = { campaigns: [{ status: 'ACTIVE', budget: 0, adsets: [S('a1', '슬리즈 셔츠_R1', 'ACTIVE', 50000, 3e5, 10, 6), S('a2', '슬리즈 셔츠_P1', 'PAUSED', 30000, 1e5, 2, 3)] },
    { status: 'PAUSED', budget: 0, adsets: [S('a3', '슬리즈 셔츠_R2', 'ACTIVE', 20000, 5e4, 1, 4)] },
    { status: 'ACTIVE', budget: 200000, adsets: [S('c1', '상품CBO_슬리즈 셔츠 R3', 'ACTIVE', 0, 2e5, 8, 7), S('u1', '울케이프 구스 패딩 블랙_R1', 'ACTIVE', 0, 8e4, 3, 5)] }] };
  const h3 = { campaigns: [{ status: 'ACTIVE', adsets: [S('a1', '슬리즈 셔츠_R1', 'ACTIVE', 50000, 1e5, 3, 5)] }] };
  const cur = [{ product_no: 2, product_name: '(신상) 울케이프 구스다운 패딩', paid_qty: 90, order_amount: 9e6 }, { product_no: 1, paid_qty: 80 }, { product_no: 3, product_name: '텀블 워밍 밴딩 팬츠', paid_qty: 70, order_amount: 2e6 }];
  const { rows, noAd, unmatched } = calc(cur, [{ product_no: 3, paid_qty: 35 }], h7, h3, idx, d);
  const r = rows[0];
  assert.equal(rows.length, 1); assert.equal(r.setList.length, 4); assert.equal(r.liveSets, 2, '세트 켜짐 + 캠페인 켜짐만 (꺼진 캠페인 안 켜진 세트는 꺼짐)');
  assert.equal(r.setList.reduce((a, x) => a + x.sp, 0), r.sp7, '펼친 세트 지출 합 = 상품 줄 지출');
  assert.equal(r.setList[0].on, true, '켜진 세트 먼저');
  const a1 = r.setList.find(x => x.id === 'a1'), c1 = r.setList.find(x => x.id === 'c1');
  assert.equal(a1.budget, 50000); assert.equal(Math.round(a1.r3 * 100), 500); assert.equal(c1.cboBudget, 200000, 'CBO 세트는 캠페인 예산');
  assert.equal(r.setList.find(x => x.id === 'a2').r3, null, '3일 지출 없으면 3일 ROAS 없음');
  assert.equal(unmatched.map(x => x.name).join(), '울케이프 구스 패딩 블랙');
  assert.equal(noAd.map(x => x.no).join(), '2,3', '판매 상위 중 연결된 광고 없는 상품');
  assert.equal(noAd[0].maybe.join(), '울케이프 구스 패딩 블랙', '연결 안 됨 이름 앞 4글자 겹침 → 광고 있을 수도');
  assert.equal(noAd[1].maybe.length, 0); assert.equal(noAd[1].rank, 3); assert.equal(noAd[1].prevRank, 1);
  assert.equal(calc(null, null, h7, h3, idx, d).noAd.length, 0, '카페24 없으면 빈 목록');
});
test('admgrBoardCalc: 핵심명 같은 상품 — 세트명 ver 단어로 고르고, 없으면 ver 없는 기본 상품', () => {
  const calc = g('admgrBoardCalc'), d = { prodOf: g('admgrProductOf'), norm: g('admgrNorm'), PJ: r => r.purchases || 0, VJ: r => r.value || 0, keep: 5.5 };
  const idx = [{ no: 1668, name: '(기모ver.) 클레르 블라우스 (2 colors, 빅사이즈 옵션)' }, { no: 1383, name: '[Best] (2사이즈) 클레르 블라우스 (5 colors)' }].map(p => ({ ...p, n: g('admgrProdKey')(p.name) }));
  const S = (id, name) => ({ id, name, status: 'ACTIVE', spend: 1e5, purchases: 5, value: 5e5 });
  const h7 = { campaigns: [{ status: 'ACTIVE', adsets: [S('k1', '기모ver 클레르 블라우스_P1_끌올_26_261027'), S('k2', '클레르 블라우스 25000_260819 릴스2')] }] };
  const cur = [{ product_no: 1668, paid_qty: 65 }, { product_no: 1383, paid_qty: 60 }];
  const { rows, noAd } = calc(cur, cur, h7, h7, idx, d), by = no => rows.find(r => r.no === no);
  assert.equal(by(1668).setList.map(x => x.id).join(), 'k1', '기모ver 세트 → 기모 상품');
  assert.equal(by(1383).setList.map(x => x.id).join(), 'k2', '일반 세트 → ver 없는 기본 상품');
  assert.equal(noAd.length, 0);
});

test('admgrRestoreCalc: 기준 시각 뒤 첫 변경의 옛 예산으로 — 켜진 세트·CBO 캠페인만, 이미 같은 값·꺼진 세트 제외', () => {
  const ev = (time, id, o, n, level = 'adset') => ({ time, level, object_id: id, old_value: o, new_value: n });
  const camps = [
    { id: 'c1', status: 'ACTIVE', budget: 0, adsets: [
      { id: 'a', name: 'A', status: 'ACTIVE', budget: 5000 },      // 9만 → 15만 → 5천: 9만으로
      { id: 'b', name: 'B', status: 'ACTIVE', budget: 40000 },     // 기준 전에만 바뀜: 제외
      { id: 'c', name: 'C', status: 'PAUSED', budget: 5000 },      // 꺼짐: 제외
      { id: 'd', name: 'D', status: 'ACTIVE', budget: 30000 },     // 3만 → 6만 → 3만: 이미 같음, 제외
      { id: 'e', name: 'E', status: 'ACTIVE', budget: 100000 } ] },// 1.5만 → 10만: 1.5만으로(내림)
    { id: 'c2', status: 'ACTIVE', budget: 80000, adsets: [{ id: 'f', name: 'F', status: 'ACTIVE', budget: 0 }] },   // CBO 10만 → 8만
    { id: 'c3', status: 'PAUSED', budget: 0, adsets: [{ id: 'g', name: 'G', status: 'ACTIVE', budget: 5000 }] } ];  // 캠페인 꺼짐: 제외
  const hist = [ev('2026-11-11T12:45:00Z', 'a', 150000, 5000), ev('2026-11-08T14:00:00Z', 'b', 20000, 40000), ev('2026-11-10T15:16:00Z', 'a', 90000, 150000), ev('2026-11-09T01:00:00Z', 'c', 30000, 5000),
    ev('2026-11-09T02:00:00Z', 'd', 30000, 60000), ev('2026-11-10T02:00:00Z', 'd', 60000, 30000), ev('2026-11-10T03:00:00Z', 'e', 15000, 100000), ev('2026-11-11T12:45:00Z', 'c2', 100000, 80000, 'campaign'), ev('2026-11-10T03:00:00Z', 'g', 40000, 5000)];
  const R = ctx.admgrRestoreCalc(camps, hist, '2026-11-09T00:00:00+09:00');
  assert.equal(R.map(r => `${r.id}:${r.level}:${r.from}>${r.to}`).join(' '), 'a:adset:5000>90000 c2:campaign:80000>100000 e:adset:100000>15000');
  const J = ctx.admgrRestoreAdj(R, { a: 108000, e: 0, c2: 80000, zz: 5000 });   // +20% · 끄기 · 조정값이 지금 예산과 같으면 빠짐 · 목록에 없는 id는 무시
  assert.equal(J.map(r => `${r.id}:${r.to}:${r.base || ''}:${r.off ? 'off' : ''}`).join(' '), 'a:108000:90000: e:15000::off');
});

test('admgrHolidayCalc: 약한 세트 절반·크기별 감액·큰 세트와 CBO 그대로, 이미 낮춘 세트는 되돌리기 줄로·손으로 바꾼 세트는 건드리지 않음', () => {
  assert.equal([[100000, true], [9000, true], [20000, false], [44000, false], [45000, false], [60000, false], [100000, false], [6000, false], [3000, true]].map(([b, w]) => g('admgrHolidayTo')(b, w)).join(' '),
    '50000 5000 14000 31000 39000 52000 100000 5000 3000');   // 5,000원 밑으로 안 내림 · 이미 그보다 작으면 그대로(올리지 않음)
  const camps = [
    { id: 'c1', status: 'ACTIVE', budget: 0, adsets: [
      { id: 'w', name: 'W', status: 'ACTIVE', budget: 80000 },     // 약한 세트: 절반
      { id: 's', name: 'S', status: 'ACTIVE', budget: 20000 },     // 4.5만 미만: −30%
      { id: 'm', name: 'M', status: 'ACTIVE', budget: 60000 },     // 4.5~10만: −14%
      { id: 'L', name: 'L', status: 'ACTIVE', budget: 250000 },    // 10만 이상: 그대로
      { id: 'off', name: 'O', status: 'PAUSED', budget: 20000 },   // 꺼짐: 제외
      { id: 'done', name: 'D', status: 'ACTIVE', budget: 14000 },  // 이미 낮춤(2만 → 1.4만): 되돌리기 줄
      { id: 'hand', name: 'H', status: 'ACTIVE', budget: 30000 },  // 낮춘 뒤 손으로 3만: 건드리지 않음
      { id: 'fail', name: 'F', status: 'ACTIVE', budget: 20000 } ] },   // 저장만 되고 게시 실패(아직 2만): 다시 낮출 줄
    { id: 'c2', status: 'ACTIVE', budget: 150000, adsets: [{ id: 'x', name: 'X', status: 'ACTIVE', budget: 0 }] },   // CBO: 그대로
    { id: 'c3', status: 'PAUSED', budget: 0, adsets: [{ id: 'y', name: 'Y', status: 'ACTIVE', budget: 20000 }] } ];  // 캠페인 꺼짐: 제외
  const C = ctx.admgrHolidayCalc(camps, { done: [20000, 14000], hand: [20000, 14000], fail: [20000, 14000] }, new Set(['w']));
  assert.equal(C.cut.map(r => `${r.id}:${r.from}>${r.to}`).join(' '), 'w:80000>40000 m:60000>52000 s:20000>14000 fail:20000>14000');
  assert.equal(C.back.map(r => `${r.id}:${r.from}>${r.to}`).join(' '), 'done:14000>20000');
  assert.equal(C.changed, 1);
  // 되돌리기(낮춘 값 → 낮추기 전 값)는 '올린 적'이 아니다 — 다른 값으로 올린 건 그대로 '올린 적'
  const A = g('admgrAlert'), keepH = A.adjHist, keepHol = A.holiday, now = new Date().toISOString(), ev = (id, o, n) => ({ time: now, level: 'adset', object_id: id, old_value: o, new_value: n });
  A.adjHist = [ev('done', 14000, 20000), ev('hand', 14000, 30000), ev('s', 20000, 14000)]; A.holiday = { done: [20000, 14000], hand: [20000, 14000], s: [20000, 14000] };
  assert.equal(['done', 'hand', 's'].map(id => `${ctx.admgrHistMoved({ id }, 1)}/${ctx.admgrHistMoved({ id }, -1)}`).join(' '), 'false/false true/false false/true');
  A.holiday = null; assert.equal(ctx.admgrHistMoved({ id: 'done' }, 1), true, '기록이 없으면 평소대로 올린 적');
  A.adjHist = keepH; A.holiday = keepHol;
});

test('판정에서 빼는 날: 깨끗한 날 n개·이어진 범위 묶기·창에 걸리는지', () => {
  const skip = ['2026-11-11', '2026-11-12'];
  assert.equal(ctx.admgrCleanDays(7, '2026-11-13', skip).join(' '), '2026-11-04 2026-11-05 2026-11-06 2026-11-07 2026-11-08 2026-11-09 2026-11-10');
  assert.equal(ctx.admgrCleanDays(3, '2026-11-15', skip).join(' '), '2026-11-10 2026-11-13 2026-11-14');
  assert.equal(ctx.admgrDayRanges(ctx.admgrCleanDays(7, '2026-11-16', skip)).map(r => r.since.slice(8) + '-' + r.until.slice(8)).join(' '), '07-10 13-15');
  assert.equal(ctx.admgrCleanDays(7, '2026-11-20', skip).join(' '), ctx.admgrCleanDays(7, '2026-11-20', []).join(' '));
  assert.equal([ctx.admgrSkipHit(7, '2026-11-19', skip), ctx.admgrSkipHit(7, '2026-11-20', skip), ctx.admgrSkipHit(3, '2026-11-15', skip), ctx.admgrSkipHit(3, '2026-11-16', skip)].join(' '), 'true false true false');
});
test('admgrAdjNote (11/16): 방금 게시한 증액이 이력에 바로 들어가 같은 세트가 다시 증액 후보로 안 뜬다', () => {
  const out = vm.runInContext(`(() => { const keep = { d: admgr.data, demo: admgr.demo, h: admgrAlert.adjHist, l: admgrAlert.adjLocal };
    admgr.demo = false; admgr.data = { campaigns: [{ id: 'c1', name: '테스트3', status: 'ACTIVE', budget: 0, adsets: [{ id: 'sx', name: '니트_R1_28_261001', status: 'ACTIVE', budget: 20000 }] }] };
    admgrAlert.adjHist = []; admgrAlert.adjLocal = [];
    const sets = [{ id: 'sx', name: '니트_R1_28_261001', status: 'ACTIVE', budget: 20000 }], s7 = new Map([['sx', { name: '니트_R1_28_261001', spend: 70000, value: 840000, purchases: 15 }]]), s3 = new Map([['sx', { name: '니트_R1_28_261001', spend: 30000, value: 360000, purchases: 6 }]]);
    const before = admgrAdjCalc(sets, s7, s3, admgrAlert.adjHist, todayStr(0), 1).map(x => x.act).join(',');
    admgrAdjNote({ level: 'adset', object_id: 'sx', object_name: 'S', new_budget: 26000 }); admgrAdjNote({ level: 'adset', object_id: 'sx', new_budget: 20000 });   // 같은 값은 기록 안 함
    sets[0].budget = 26000;
    const after = admgrAdjCalc(sets, s7, s3, admgrAlert.adjHist, todayStr(0), 1).map(x => x.act).join(',');
    const r = [before, after, admgrAlert.adjHist.length, admgrAlert.adjLocal.length, admgrAlert.adjHist[0].old_value, admgrAlert.adjHist[0].new_value].join(' | ');
    admgr.data = keep.d; admgr.demo = keep.demo; admgrAlert.adjHist = keep.h; admgrAlert.adjLocal = keep.l; return r; })()`, ctx);
  assert.equal(out, 'up |  | 1 | 1 | 20000 | 26000');
});
test('admgrRepeatHits (11/16 게시 직전 경고): 3일 안에 같은 방향으로 이미 바꾼 것만 — 원복·되돌리기·4일 전·켜기끄기는 아님', () => {
  const T = '2026-11-16', ev = (id, time, o, n) => ({ time, level: 'adset', object_id: id, old_value: o, new_value: n });
  const hist = [ev('a', '2026-11-16T02:06:00+0000', 22000, 26000), ev('a', '2026-11-15T16:24:00+0000', 18000, 22000), ev('b', '2026-11-15T03:00:00+0000', 60000, 30000), ev('c', '2026-11-12T03:00:00+0000', 20000, 24000), ev('d', '2026-11-15T03:00:00+0000', 40000, 20000), ev('e', '2026-11-15T03:00:00+0000', 20000, 40000)];
  const tg = (id, from, to, kind = 'budget') => ({ id, kind, level: 'adset', name: id, from, to });
  const r = ctx.admgrRepeatHits([tg('a', 26000, 31000), tg('b', 30000, 60000), tg('c', 24000, 29000), tg('d', 20000, 10000), tg('e', 40000, 20000), tg('a', 0, 0, 'status'), tg('z', 20000, 24000)], hist, T);
  assert.equal(r.map(h => `${h.t.id}${h.dir > 0 ? '+' : '-'}${h.e.new_value}`).join(' '), 'a+26000 d-20000');   // a: 최근 것(11:06 KST)을 보여줌 · b: 줄였다 되올림 · c: 4일 전 · e: 올렸다 되돌림
});
test('admgrAdjCutting (11/16): 증액 후보와 겹치는 예산 조정 후보 = OFF·절반·보류 — 유지·증액·대기는 아님', () => {
  assert.equal(['off', 'half', 'hold', 'watch', 'up', 'cool', 'back'].filter(a => ctx.admgrAdjCutting({ act: a })).join(' '), 'off half hold');
});
test('admgrHalfOf (11/17 OFF 후보 [절반]): 일예산 절반을 천 원 단위로 — 규칙의 절반과 같은 값, 세트 예산 없으면(CBO) 0', () => {
  const h = vm.runInContext('admgrHalfOf', ctx);
  assert.deepEqual([30000, 15000, 2000, 1500, 0, undefined].map(h), [15000, 8000, 1000, 0, 0, 0]);
});
test('admgrStepOf (12/7 [더 보기] −/+ 5천·1만): 누를 때마다 그만큼 더 빼거나 더하고 1,000원 ~ 세트 상한을 안 벗어남', () => {
  const m = vm.runInContext('admgrStepOf', ctx);
  assert.deepEqual([m(120000, -5000), m(m(120000, -5000), -10000), m(8000, -10000), m(1000, -5000)], [115000, 105000, 1000, 1000]);
  assert.deepEqual([m(120000, 5000), m(m(120000, 5000), 10000), m(295000, 10000), m(295000, 10000, 500000)], [125000, 135000, 300000, 305000]);
});
test('admgrFastItem·admgrFastKeep (12/7 증액 기록): 임시 저장만 한 새 기록이 덮어도 지금 예산과 맞는 옛 기록을 읽는다 — 되돌리기 후보가 안 사라짐', () => {
  const keep = vm.runInContext('admgrFastKeep', ctx), item = b => vm.runInContext(`(function (bud) { const o = admgr.fast.boost; admgr.fast.boost = { items: { z: ${JSON.stringify(b)} } }; try { return admgrFastItem({ id: 'z', budget: bud }); } finally { admgr.fast.boost = o; } })`, ctx);
  const old = { from: 15000, to: 30000, day: '2026-12-03', name: 'a' };
  const J = JSON.stringify;   // vm 안에서 만든 객체라 구조만 비교
  assert.equal(J(keep(old, 30000)), J({ prev: old }));                                   // 지금 예산(3만)과 맞는 기록을 달아 둠
  assert.equal(J(keep({ from: 30000, to: 35000, day: 'd', name: 'a', prev: old }, 30000)), J({ prev: old }));   // 또 덮어도 게시 안 된 3.5만 기록이 아니라 맞는 쪽
  assert.equal(J([keep(null, 30000), keep(old, 20000)]), '[{},{}]');
  const nw = { from: 30000, to: 35000, day: '2026-12-07', name: 'a', prev: old };
  assert.equal(item(nw)(30000).to, 30000);   // 게시 안 함(예산 그대로 3만) → 옛 기록
  assert.equal(item(nw)(35000).to, 35000);   // 게시함 → 새 기록
  assert.equal(item(old)(30000).day, '2026-12-03');
});
test('admgrRepeatPick (12/9 중복 경고에서 체크 푼 것만 빼기): 경고에 뜬 것 중 고른 것만 — 경고에 없던 id·안 고른 것은 그대로', () => {
  const P = ctx.admgrRepeatPick;
  assert.deepEqual([...P(['a', 'b', 'c'], ['b', 'x'])], ['b']);
  assert.deepEqual([...P(['a', 'b'], [])], []);
  assert.deepEqual([...P(undefined, ['a'])], []);
});
test('admgrPubProgress (11/18 게시 진행률): 끝난 비율 %와 남은 초 — 시작 전·완료 뒤엔 남은 시간 없음', () => {
  const P = ctx.admgrPubProgress;
  assert.deepEqual([P(0, 15, 0), P(3, 15, 4500), P(15, 15, 22000), P(0, 0, 0)].map(x => [x.pct, x.left]), [[0, null], [20, 18], [100, null], [0, null]]);
});
test('admgrAlertBrief: 알림 문구에서 태그·작은 설명을 뺀 한 줄 (폰 접힌 알림판)', () => {
  assert.equal(ctx.admgrAlertBrief('<b>예산 조정 후보</b> OFF 2 · 절반 2 <small>최근 7일 ROAS · <b>기본값</b></small>'), '예산 조정 후보 OFF 2 · 절반 2');
});
test('admgrHierMerge: 지표는 더하고 상태·예산은 나중 기간 것, 한쪽에만 있는 세트·광고도 남김', () => {
  const a = { preset: 'custom', campaigns: [{ id: 'c1', name: 'C', status: 'ACTIVE', budget: 0, spend: 100, value: 500, purchases: 2, adsets: [
    { id: 's1', name: 'S1', status: 'ACTIVE', budget: 10000, spend: 60, value: 300, purchases: 1, purchases_7d: 1, ads: [{ id: 'a1', spend: 60, value: 300, purchases: 1, roas: 5 }] },
    { id: 's2', name: 'S2', status: 'ACTIVE', budget: 5000, spend: 40, value: 200, purchases: 1 }] }] };
  const b = { preset: 'custom', campaigns: [{ id: 'c1', name: 'C', status: 'ACTIVE', budget: 0, spend: 50, value: 100, purchases: 1, adsets: [
    { id: 's1', name: 'S1 새이름', status: 'PAUSED', budget: 20000, spend: 40, value: 100, purchases: 1, ads: [{ id: 'a1', spend: 30, value: 60, purchases: 1, roas: 2 }, { id: 'a2', spend: 10, value: 40, purchases: 0, roas: 4 }] },
    { id: 's3', name: 'S3', status: 'ACTIVE', budget: 7000, spend: 10, value: 0, purchases: 0 }] }] };
  const m = ctx.admgrHierMerge([a, b]), c = m.campaigns[0], S = Object.fromEntries(c.adsets.map(s => [s.id, s]));
  assert.equal([c.spend, c.value, c.purchases, c.adsets.length].join(' '), '150 600 3 3');
  assert.equal([S.s1.spend, S.s1.value, S.s1.purchases, S.s1.purchases_7d, S.s1.status, S.s1.budget, S.s1.name].join(' '), '100 400 2 1 PAUSED 20000 S1 새이름');
  assert.equal(S.s1.ads.map(x => `${x.id}:${x.spend}:${x.roas}`).join(' '), 'a1:90:4 a2:10:4');
  assert.equal([S.s2.spend, S.s3.spend, a.campaigns[0].adsets[0].spend].join(' '), '40 10 60');   // 원본은 안 건드림
});

test('bydateOnPlan: 소재 꺼짐 → 소재만 · 세트 꺼짐 → 세트(같이 도는 소재 수) · 둘 다 → 둘 다 · 캠페인 꺼짐·거부는 막음', () => {
  const f = g('bydateOnPlan'), A = { id: 'a1', adset_id: 's1', adset_name: '세트1', status: 'PAUSED', effective_status: 'PAUSED' },
    B = { id: 'a2', adset_id: 's2', adset_name: '세트2', status: 'ACTIVE', effective_status: 'ADSET_PAUSED' }, B2 = { ...B, id: 'a3' }, B3 = { ...B, id: 'a4', status: 'PAUSED', effective_status: 'PAUSED' };
  assert.equal(f(A, [A, B]).jobs.map(j => j.level + j.id).join(','), 'ada1');
  const p = f(B, [A, B, B2, B3]); assert.equal(p.jobs.map(j => j.level + j.id).join(','), 'adsets2'); assert.equal(p.jobs[0].with, 1);
  assert.equal(f(B3, [B, B3]).jobs.map(j => j.level + j.id).join(','), 'ada4,adsets2');
  assert.ok(f({ ...A, effective_status: 'CAMPAIGN_PAUSED' }, []).block); assert.ok(f({ ...A, effective_status: 'DISAPPROVED' }, []).block); assert.ok(f({ ...A, effective_status: '' }, []).block);
});

test('재테스트 후보: 상품 목록(체크한 것 먼저·켜짐/꺼짐 수·소재 없는 체크 상품 유지) · 상품 소재 ROAS순 · 저장 안 된 변경 얹기', () => {
  const mk = (id, set, st, roas, d) => ({ id, adset_name: set, st, roas, spend: 100, reg_date: d });
  const flat = [mk('1', '가 코트_P1_x_30_261101', 'off', 2, '2026-11-01'), mk('2', '가 코트_R1_x_30_261110', 'live', 5, '2026-11-10'), mk('3', '나 니트_P1_x_30_261120', 'off', null, '2026-11-20')];
  const P = g('bydateRtProducts')(flat, { '가 코트': { at: 'x' }, '없는 상품': { at: 'x' } });
  assert.equal(P.map(p => `${p.name}:${p.on}/${p.off}:${p.picked ? 1 : 0}`).join(' | '), '가 코트:1/1:1 | 없는 상품:0/0:1 | 나 니트:0/1:0');
  assert.equal(g('bydateRtRows')(flat, '가 코트').map(r => r.id).join(','), '2,1');
  const A = g('bydateRtApply')({ a: { at: '1' }, b: { at: '1' } }, new Map([['b', false], ['c', true]]));
  assert.equal(Object.keys(A).sort().join(','), 'a,c');
});

test('bydateOffDay: UTC 끈 시각 → 한국 날짜·며칠 전 (자정 넘김 포함), 없으면 null', () => {
  const f = g('bydateOffDay'), a = f('2026-11-26T06:51:05.000Z', '2026-12-04'), b = f('2026-12-03T15:30:00.000Z', '2026-12-04'), c = f('2026-12-02T16:00:00+0000', '2026-12-04');
  assert.equal(`${a.md} ${a.ago}`, '11/26 8일 전'); assert.equal(`${b.md} ${b.ago}`, '12/4 오늘'); assert.equal(`${c.md} ${c.ago}`, '12/3 어제');
  assert.equal(f(''), null); assert.equal(f(undefined), null);
});

test('bydateRetest: 하루 넘게 꺼졌다 켠 것만, 켠 뒤 14일까지', () => {
  const f = g('bydateRetest'), now = Date.parse('2026-12-08T03:00:00Z');
  assert.equal(f({ reon_at: '2026-12-08T01:40:00Z', reon_off: '2026-11-02T10:49:00Z' }, now), true);    // 35일 꺼졌다 오늘 켬
  assert.equal(f({ reon_at: '2026-10-31T14:44:30Z', reon_off: '2026-10-31T14:44:12Z' }, now), false);   // 올릴 때 꺼진 채 만들고 바로 켬
  assert.equal(f({ reon_at: '2026-11-01T01:00:00Z', reon_off: '2026-10-28T14:00:00Z' }, now), false);   // 켠 지 14일 넘음
  assert.equal(f({}, now), false);
});

/* 계정 전환 (2026-12-08): 일본 = 보기 전용. 저장 키는 계정별로 따로, 서버 호출은 Meta 읽기만 acct를 붙여 나가고 나머지는 막힌다 */
await (async () => {
  const sbCall = g('sbCall'), acctKey = g('acctKey'), setAcct = a => vm.runInContext(`ACCT = '${a}'`, ctx);
  const rejects = async (fn, re) => { let m = ''; try { await fn(); } catch (e) { m = e.message; } assert.match(m, re); };
  assert.equal(acctKey('adc_admgr_draft', ''), 'adc_admgr_draft'); assert.equal(acctKey('adc_admgr_draft', 'jp'), 'jp:adc_admgr_draft'); assert.equal(acctKey('adc_reg_tags', 'jp'), 'adc_reg_tags');   // 광고관리자 키만 가른다
  let urls = []; ctx.fetch = async (url) => { urls.push(String(url)); return { ok: true, status: 200, text: async () => '{"campaigns":[],"acct":"jp"}' }; };
  await sbCall('meta-ads', { action: 'hierarchy', preset: 'today' }); assert.ok(!urls[0].includes('acct='));   // 국내: 요청이 전과 같다
  setAcct('jp');
  try {
    g('lsSet')('adc_admgr_draft', { a: 1 }); assert.equal(store['jp:adc_admgr_draft'], '{"a":1}'); assert.equal(g('dnrbCan')('budget'), false);
    urls = []; await sbCall('meta-ads', { action: 'hierarchy', preset: 'today' }); assert.ok(urls[0].includes('acct=jp'));
    await sbCall('meta-ads', { action: 'mycre', preset: 'upload60' }); assert.ok(urls[1].includes('action=mycre') && urls[1].includes('acct=jp')); urls.length = 1;   // 광고 소재 현황(12/8)
    await rejects(() => sbCall('meta-budget', { action: 'status' }), /국내 계정에서/);                       // 예산 함수는 읽기도 안 나감
    await rejects(() => sbCall('meta-upload', { action: 'marker_sync' }, {}), /국내 계정에서/);
    await rejects(() => sbCall('meta-ads', { action: 'state_save' }, { rows: [] }), /국내 계정에서/);         // Meta 읽기 함수라도 쓰기는 막힘
    await rejects(() => sbCall('meta-ads', { action: 'testads' }), /국내 계정에서/);                          // 허용 목록 밖 액션
    await rejects(() => sbCall('client-log', { action: 'state_set' }, { key: 'k' }), /국내 계정에서/);        // 공유 설정 쓰기
    assert.equal(urls.length, 1);                                                                         // 막힌 요청은 서버로 안 나갔다
    ctx.fetch = async () => ({ ok: true, status: 200, text: async () => '{"campaigns":[{"id":"1"}]}' });   // 배포 전 서버: 일본 표시 없이 국내 숫자를 돌려줌
    await rejects(() => sbCall('meta-ads', { action: 'hierarchy' }), /아직 연결 전/);
    ctx.fetch = async () => ({ ok: true, status: 200, text: async () => '{"error":"not_connected","message":"일본 광고 계정이 아직 연결 전이에요","acct":"jp"}' });
    await rejects(() => sbCall('meta-ads', { action: 'hierarchy' }), /아직 연결 전/);
    /* 소재 등록(12/8): 일본 보관함·일본 등록 목록. 쓰기는 서버가 일본 계정을 안다고 답한 뒤에만 나간다 */
    assert.equal(g('dnrbCan')('creative'), true); assert.equal(g('dnrbCan')('upload'), true); assert.equal(g('dnrbCan')('toggle'), false);
    const sent = []; let stamp = false;
    ctx.fetch = async (url, init) => { sent.push(((init && init.method) || 'GET') + ' ' + String(url).split('?')[1]); return { ok: true, status: 200, text: async () => stamp ? '{"rows":[],"acct":"jp"}' : '{"rows":[]}' }; };
    await rejects(() => sbCall('meta-upload', { action: 'creative_add' }, { file_name: 'a.jpg' }), /아직 연결 전/);   // 배포 전 서버: 쓰기 전에 확인(status)만 나가고 멈춤
    assert.deepEqual(sent, ['GET action=status&acct=jp']);
    stamp = true; sent.length = 0;
    await sbCall('meta-upload', { action: 'creatives_list', status: 'all' }); await sbCall('meta-upload', { action: 'creative_add' }, { file_name: 'a.jpg' });
    assert.deepEqual(sent, ['GET action=creatives_list&status=all&acct=jp', 'POST action=creative_add&acct=jp']);
    await sbCall('meta-upload', { action: 'create' }, { name: 'x' }); assert.equal(sent[2], 'POST action=create&acct=jp');   // 광고 만들기(12/8)
    await rejects(() => sbCall('meta-upload', { action: 'ad_copy' }, { ads: [] }), /국내 계정에서/);   // 복사·끌올은 여전히 막힘
    assert.equal(sent.length, 3);
  } finally { setAcct(''); delete store['jp:adc_admgr_draft']; delete sbCall.jpUp; }
  assert.equal(g('dnrbCan')('budget'), true);
  n++; console.log('  ✓ 계정 전환(12/8): 저장 키 분리 · 일본은 Meta 읽기·소재 등록·광고 만들기만 acct=jp로 · 예산/복사/그 밖의 쓰기 차단 · 배포 전 서버엔 쓰기를 안 보냄');
})();
/* 광고 업로드 줄의 X (12/21): 등록 소재는 등록까지 지우고, 방금 고른 파일·이미 광고가 된 줄은 목록에서만 뺀다. 취소·실패면 줄이 남는다 */
await (async () => {
  const upl = g('upl'), del = g('uplDelFile'), keep = upl.files, sent = [];
  const mk = () => { upl.files = [{ id: 'a', creative_id: 'c1', name: '등록 소재', status: '' }, { id: 'b', file: {}, name: '방금 고른 파일', status: '' }, { id: 'c', creative_id: 'c3', result: { ad_id: '1' }, name: '광고 된 줄', status: '' }]; };
  let ok = true;
  ctx.fetch = async (url, init) => { sent.push(((init && init.method) || 'GET') + ' ' + String(url).split('?')[1] + ' ' + ((init && init.body) || '')); return { ok, status: ok ? 200 : 500, text: async () => ok ? '{"ok":true,"deleted":1,"rows":[]}' : '{"error":"서버 오류"}' }; };
  try {
    mk(); await del('b'); await del('c'); assert.equal(sent.filter(x => /creative_del/.test(x)).length, 0); assert.deepEqual(upl.files.map(f => f.id), ['a']);
    ctx.confirm = () => false; await del('a'); assert.equal(upl.files.length, 1); assert.equal(sent.filter(x => /creative_del/.test(x)).length, 0);   // 취소
    ctx.confirm = () => true; ok = false; await del('a'); assert.equal(upl.files.length, 1);                                                          // 서버 실패 → 줄 유지
    ok = true; await del('a'); assert.equal(upl.files.length, 0);
    const d = sent.filter(x => /creative_del/.test(x)); assert.equal(d.length, 2); assert.ok(d[1].startsWith('POST action=creative_del') && d[1].includes('"id":"c1"'));
  } finally { upl.files = keep; ctx.confirm = () => true; }
  n++; console.log('  ✓ 광고 업로드 X(12/21): 등록 소재는 확인 후 등록까지 삭제 · 고른 파일·광고 된 줄은 목록에서만 · 취소·실패면 그대로');
})();
/* 이미 만든 광고의 문구 바꾸기 (12/22): 같은 상품의 광고가 된 줄만(대기·인스타 게시물·다른 상품 제외), 광고마다 한 번씩, PIN이 틀리면 바로 멈춤 */
await (async () => {
  const reg = g('reg'), targets = g('regAdTextTargets'), AT = g('AD_TEXT'), run = g('regAdTextRun'), keep = reg.list, sent = [];
  const row = (id, o) => ({ id, file_name: id + '.mp4', product_no: 7, status: 'ad_created', ad_id: '1' + id, url: 'https://x/p', media: { type: 'video' }, ...o });
  const A = row('a'), B = row('b'), list = [A, B, row('c', { status: 'registered', ad_id: null }), row('d', { media: { type: 'ig_post' } }), row('e', { product_no: 8 })];
  assert.equal(targets(list, A, true).map(r => r.id).join(), 'a,b'); assert.equal(targets(list, A, false).map(r => r.id).join(), 'a');
  assert.deepEqual(targets(list, { ...A, product_no: null }, true).length, 1);   // 상품을 모르면 그 광고만
  let pinBad = false;
  ctx.fetch = async (url, init) => { sent.push(String(url).split('?')[1] + ' ' + init.body); return pinBad ? { ok: false, status: 403, text: async () => '{"error":"PIN이 올바르지 않습니다 (남은 시도 4회)"}' } : { ok: true, status: 200, text: async () => '{"ok":true}' }; };
  const t = { message: '새 문구', title: '', description: '', link: 'https://x/new', cta: 'LEARN_MORE' };
  try {
    reg.list = list; els['at-pin'] = { value: '1234' }; els['at-all'] = { checked: true };
    Object.assign(AT, { row: A, text: t, busy: false }); pinBad = true; await run();
    assert.equal(sent.length, 1); assert.equal(A.text, undefined);                       // PIN 오류 → 두 번째 광고는 안 보냄, 기록도 그대로
    pinBad = false; sent.length = 0; Object.assign(AT, { row: A, text: t, busy: false }); await run();
    assert.equal(sent.length, 2); assert.ok(sent.every(x => x.startsWith('action=ad_text ') && x.includes('"pin":"1234"')));
    assert.ok(sent[0].includes('"id":"a"') && sent[0].includes('https://x/new') && sent[1].includes('"id":"b"') && sent[1].includes('"link":"https://x/p"'));   // 누른 광고는 고친 링크, 나머지는 자기 링크
    assert.equal(A.text.message, '새 문구'); assert.equal(B.text.link, 'https://x/p');
  } finally { reg.list = keep; delete els['at-pin']; delete els['at-all']; vm.runInContext("pinSet(null)", ctx); }
  n++; console.log('  ✓ 광고 문구 바꾸기(12/22): 같은 상품의 광고 된 줄만 · 광고마다 한 번씩 PIN과 함께 · PIN 오류면 바로 멈춤');
})();

test('bydateStaleAt: 서버가 받아 둔 것을 줬을 때만 한국 시각으로', () => {
  const f = g('bydateStaleAt');
  assert.equal(f({ fetched_at: '2026-12-14T03:50:54.282Z', _meta: { stale: true, stale_error: 'Meta API 400' } }), '12/14 12:50');
  assert.equal(f({ fetched_at: '2026-12-14T03:50:54.282Z', _meta: { cached: true } }), '');
  assert.equal(f({ fetched_at: '2026-12-14T03:50:54.282Z' }), ''); assert.equal(f(null), '');
});

await (async () => {   // 서버 코드(Deno)에서 함수 하나만 떼어 타입을 지우고 가짜 저장소·가짜 Meta로 돌린다
  const { stripTypeScriptTypes } = await import('node:module');
  const ts = fs.readFileSync(new URL('supabase/functions/meta-ads/index.ts', root), 'utf8'), at = ts.indexOf('async function testadsGuarded');
  const body = stripTypeScriptTypes(ts.slice(at, ts.indexOf('\n}\n', at) + 3));
  const run = async (cache, meta) => { const calls = [], fresh = new Set(Object.keys(cache)), limit = e => e.code === 4;
    const f = new Function('cacheGet', 'cacheGetAny', 'cacheSet', 'fetchTestads', 'isRateLimit', 'addDays', 'TESTADS_PAUSE_MS', body + '; return testadsGuarded;')(
      async k => fresh.has(k) ? cache[k] : null, async k => cache[k] ?? null, async (k, v) => { cache[k] = v; fresh.add(k); }, async () => { calls.push(1); return meta(); }, limit, () => '2026-12-14', 1);
    let r, err; try { r = await f({}, 'test', '2026-12-15'); } catch (e) { err = e; } return { r, err, calls: calls.length, cache }; };
  const no = () => { throw Object.assign(new Error('Meta API 403: Application request limit reached'), { code: 4 }); }, Y = 'meta:testads:test:2026-12-14', T = 'meta:testads:test:2026-12-15', P = 'meta:testads:pause:test';
  let x = await run({}, () => ({ ads: [1] })); assert.deepEqual(x.r, { body: { ads: [1] } }); assert.deepEqual(x.cache[T], { ads: [1] });                     // 정상 — 오늘 키에 저장
  x = await run({ [Y]: { ads: ['y'] } }, no); assert.deepEqual(x.r.body, { ads: ['y'] }); assert.match(x.r.stale, /^4 Meta API 403/); assert.ok(x.cache[P]); assert.equal(x.cache[T], undefined);   // 거절 — 어제 것 + 쉼 기록, 오늘 키는 안 건드림
  x = await run({ [Y]: { ads: ['y'] }, [T]: { ads: ['t'] } }, no); assert.deepEqual(x.r.body, { ads: ['t'] });                                                  // 오늘 받아 둔 게 있으면 그것 먼저
  x = await run({ [Y]: { ads: ['y'] }, [P]: { error: 'e' } }, () => ({ ads: [1] })); assert.equal(x.calls, 0); assert.deepEqual(x.r, { body: { ads: ['y'] }, stale: 'e' });   // 쉬는 동안엔 Meta를 안 부름
  x = await run({}, no); assert.equal(x.err.code, 4); assert.equal(x.cache[P], undefined);                                                                       // 받아 둔 게 없으면 예전처럼 전체 대기로
  x = await run({ [Y]: { ads: ['y'] } }, () => { throw Object.assign(new Error('Meta API 400: Service temporarily unavailable'), { code: 2 }); }); assert.equal(x.err.code, 2); assert.equal(x.cache[P], undefined);   // 한도 오류가 아니면 그대로 던짐(staleOr가 처리)
  n++; console.log('  ✓ testadsGuarded(12/15): 테스트 소재 조회가 한도로 거절되면 받아 둔 결과 + 그 조회만 30분 쉼 — 전체 한도 대기는 안 건다');
})();

await (async () => {   // 굳은 세트 가르기 (2026-12-15 · 10일) — 서버 함수만 떼어 타입을 지우고 돌린다
  const { stripTypeScriptTypes } = await import('node:module');
  const ts = fs.readFileSync(new URL('supabase/functions/meta-ads/index.ts', root), 'utf8'), at = ts.indexOf('function testadsFrozenSets');
  const f = new Function(stripTypeScriptTypes(ts.slice(at, ts.indexOf('\n}\n', at) + 3)) + '; return testadsFrozenSets;')();
  const snaps = [{ ad_id: 'a1', adset_id: 's1', spend: 30000 }, { ad_id: 'a2', adset_id: 's1', spend: '1500.4' },   // s1: 둘 다 10일 전과 같음 → 굳음
    { ad_id: 'b1', adset_id: 's2', spend: 30000 }, { ad_id: 'b2', adset_id: 's2', spend: 800 },                    // s2: b2가 그 뒤로 더 씀 → 새로
    { ad_id: 'c1', adset_id: 's3', spend: 5000 },                                                                  // s3: 10일 전 기록 없음(새 소재) → 새로
    { ad_id: 'd1', adset_id: 's4', spend: 5000 },                                                                  // s4: 숫자는 같지만 켜져 있음(또는 최근 손댐) → 새로
    { ad_id: 'g1', adset_id: 'gone', spend: 1 }];                                                                  // 이름에서 test가 빠진 세트 — 목록에 없음
  const old = { a1: 30000, a2: 1500, b1: 30000, b2: 500, d1: 5000, g1: 1 };
  const sets = [{ id: 's1', active: false }, { id: 's2', active: false }, { id: 's3', active: false }, { id: 's4', active: true }, { id: 's5', active: false }];   // s5: 보관된 소재 없음 → 새로
  assert.deepEqual([...f(sets, snaps, old)], ['s1']);
  assert.deepEqual([...f(sets, [], old)], []); assert.deepEqual([...f(sets, snaps, {})], []);                     // 보관분·옛 기록을 못 읽으면 전부 새로(예전 동작)
  n++; console.log('  ✓ testadsFrozenSets(12/15): 꺼져 있고 소재 전부의 지출이 10일 전과 같은 세트만 보관된 숫자 사용 — 하나라도 다르거나 기록이 없으면 새로 묻는다');
})();

test('admgrPick(12/15): Shift+클릭은 직전에 고른 줄부터 이 줄까지, 누른 줄이 바뀌는 상태로', () => {
  const f = g('admgrPick'), A = g('admgr'), sel = new Set(); A._dispIds = ['a', 'b', 'c', 'd', 'e']; A._pickAt = null;
  f(sel, 'b'); assert.deepEqual([...sel], ['b']);                                   // 그냥 클릭 = 한 줄
  f(sel, 'e', { shiftKey: true }); assert.deepEqual([...sel].sort(), ['b', 'c', 'd', 'e']);   // 아래로 범위
  f(sel, 'c', { shiftKey: true }); assert.deepEqual([...sel], ['b']);               // 켜진 줄을 Shift+클릭 = e~c 해제
  f(sel, 'a', { shiftKey: true }); assert.deepEqual([...sel].sort(), ['a', 'b', 'c']);        // 위로 범위
  A._pickAt = 'zz'; f(sel, 'e', { shiftKey: true }); assert.deepEqual([...sel].sort(), ['a', 'b', 'c', 'e']);   // 직전 줄이 화면에 없으면 한 줄만
});
test('admgrCkShift(12/15): 후보 창 Shift+클릭 — 직전 체크박스부터 같은 상태로, data-skip 줄은 그대로', () => {
  const f = g('admgrCkShift'), mk = (id, skip) => ({ dataset: skip ? { id, skip: '1' } : { id }, checked: false, classList: { contains: c => c === 'm-ck' } });
  const L = ['a', 'b', 'c', 'd', 'e'].map(id => mk(id, id === 'c')), on = () => L.filter(e => e.checked).map(e => e.dataset.id).join('');
  L[0].checked = true; f({ target: L[0] }, L); assert.equal(on(), 'a');
  L[4].checked = true; f({ target: L[4], shiftKey: true }, L); assert.equal(on(), 'abde');     // c는 data-skip이라 빠짐
  L[1].checked = false; f({ target: L[1], shiftKey: true }, L); assert.equal(on(), 'a');       // 푼 줄을 Shift+클릭 = e~b 해제
  L[3].checked = true; f({ target: L[3] }, L); assert.equal(on(), 'ad');                       // Shift 없으면 한 줄
  f({ target: { classList: { contains: () => false }, dataset: {} }, shiftKey: true }, L); assert.equal(on(), 'ad');   // 체크박스가 아닌 곳 클릭은 무시
});
await (async () => {   // 만든 사람 추가·빼기 (12/16) — 서버는 shared_state 흉내
  const M = g('MAKERS'), st = g('makersState'), reg = g('reg'), box = () => document.getElementById('reg-maker').innerHTML, wait = () => new Promise(r => setTimeout(r, 20));
  let db = { data: { items: [{ key: 'dohee', name: '김도희' }, { key: 'dana', name: '다나대표' }] }, ver: 'v1' }, down = false, seq = 1;
  ctx.fetch = async (url, init) => {
    const u = String(url), reply = (status, o) => ({ ok: status < 300, status, text: async () => JSON.stringify(o) });
    if (down) return reply(500, { error: '서버 점검' });
    if (u.includes('state_get')) return reply(200, db);
    if (u.includes('state_set')) { const b = JSON.parse(init.body); assert.equal(b.key, 'maker_list'); if (b.base !== db.ver) return reply(200, { conflict: true, ...db }); db = { data: b.data, ver: 'v' + (++seq) }; return reply(200, { ok: true, ver: db.ver }); }
    return reply(200, {});
  };
  const ask = v => { ctx.prompt = () => v; }, names = () => Object.values(M).join();
  localStorage.removeItem('adc_reg_maker'); reg.maker = null; reg.makerFix = false; st.items = null;
  down = true; ask('홍길동'); await g('regMakerAdd')(); down = false; assert.equal(db.data.items.length, 2);          // 목록을 못 읽었으면 저장 안 함 (기존 이름 보호)
  await g('regMakerAdd')(); assert.equal(names(), '김도희,다나대표,홍길동'); assert.equal(M[reg.maker], '홍길동'); assert.match(box(), /홍길동/);   // 추가 = 바로 선택
  const key = reg.maker;
  await g('regMakerAdd')(); assert.equal(db.data.items.length, 3);                                                     // 같은 이름은 중복 안 됨
  reg.maker = null; reg.makerFix = false; st.items = null; delete M[key]; g('regMakerRender')(); await g('makersLoad')(); assert.equal(reg.maker, key);   // 새로고침해도 추가한 사람 선택이 유지됨
  ask('없는사람'); g('regMakerRemove')(); await wait(); assert.equal(names(), '김도희,다나대표,홍길동');
  ask('홍길동'); g('regMakerRemove')(); await wait(); assert.equal(names(), '김도희,다나대표'); assert.equal(reg.maker, null); assert.equal(g('MAKER_NAMES')[key], '홍길동');   // 빼면 선택 해제 · 옛 소재 이름은 유지
  await g('regMakerAdd')(); assert.equal(reg.maker, key); assert.equal(db.data.items.length, 3);                       // 다시 추가 = 같은 사람으로 되살림
  db = { ...db, ver: 'other' }; ask('김철수'); await g('regMakerAdd')(); assert.equal(db.data.items.length, 3);         // 다른 사람이 먼저 바꿨으면 덮어쓰지 않음
  ctx.prompt = () => null; n++; console.log('  ✓ 만든 사람 추가·빼기(12/16): 추가하면 선택 · 중복/불러오기 실패/동시 수정 보호 · 빼도 옛 이름 유지 · 새로고침 뒤 선택 유지');
})();
test('admgrProdStale(12/16): 상품 목록이 없거나 6시간 넘었으면 다시 받기, 방금 시도했으면 10분 쉼', () => {
  const f = g('admgrProdStale'), A = g('admgr'), keep = [A.products, A.productsTriedAt], now = 1e12, H = 3600e3;
  A.products = null; assert.equal(f(now), true);
  A.products = [{ no: 1, name: 'a', price: 1 }]; A.productsTriedAt = 0; store.adc_admgr_aliases = '[]';
  delete store.adc_admgr_products2_at; assert.equal(f(now), true);                    // 받은 시각 기록이 없는 옛 저장분
  store.adc_admgr_products2_at = String(now - 7 * H); assert.equal(f(now), true);
  A.productsTriedAt = now - 60e3; assert.equal(f(now), false);                         // 방금 시도(실패) → 옛 목록으로 10분
  A.productsTriedAt = now - 11 * 60e3; assert.equal(f(now), true);
  store.adc_admgr_products2_at = String(now - 5 * H); assert.equal(f(now), false);
  delete store.adc_admgr_aliases; assert.equal(f(now), true);                          // 이름 기록을 한 번도 안 받은 브라우저
  [A.products, A.productsTriedAt] = keep; delete store.adc_admgr_products2_at;
});
test('admgrBoardCalc(12/16): 상품명이 바뀐 세트는 소재 등록 때 저장된 이름 → 상품 기록으로 잇는다', () => {
  const calc = g('admgrBoardCalc'), norm = g('admgrNorm'), d = { prodOf: g('admgrProductOf'), norm, PJ: r => r.purchases || 0, VJ: r => r.value || 0, keep: 5.5 };
  const idx = [{ no: 7, name: '(made) 앙젤 숄 니트 스커트 셋업 (2 colors)' }, { no: 8, name: '에센셜 캡내장 원피스' }].map(p => ({ ...p, n: g('admgrProdKey')(p.name) }));
  const S = (id, name, spend) => ({ id, name, status: 'ACTIVE', budget: 15000, spend, purchases: 1, value: spend * 5 });
  const h7 = { campaigns: [{ status: 'ACTIVE', budget: 0, adsets: [S('p1', '앙젤 숄 니트 스커트 셋업_P1_다나대표_43_261215_test', 1e4), S('r1', '앙젤 숄 니트 스커트 세트_R1_다나대표_43_261215_test', 2e4), S('e1', '에센셜 원피스_R1_40_260915', 3e4)] }] };
  const alias = new Map([[norm('앙젤 숄 니트 스커트 세트'), 7], [norm('없어진 상품 이름'), 99]]);
  const off = calc(null, null, h7, null, idx, d), on = calc(null, null, h7, null, idx, { ...d, alias });
  assert.equal(off.unmatched.map(x => x.name).join(), '에센셜 원피스,앙젤 숄 니트 스커트 세트');
  assert.equal(on.unmatched.map(x => x.name).join(), '에센셜 원피스', '기록에 없는 줄임 이름은 그대로 연결 안 됨');
  assert.equal(on.rows.length, 1); assert.equal(on.rows[0].no, 7); assert.equal(on.rows[0].sp7, 3e4); assert.equal(on.rows[0].sets, 2);
});
console.log('시즌 상품 관리');
test('season: 주 번호·계절·주 이름', () => {
  const wk = g('seasonWk'), day = g('seasonWkDay'), lab = g('seasonWkLabel'), som = g('seasonOfMonth');
  assert.equal(wk('2024-12-30'), 0); assert.equal(wk('2025-01-05'), 0); assert.equal(wk('2025-01-06'), 1); assert.equal(wk('2026-12-17'), 102);
  assert.equal(day(102), '2026-12-14'); assert.equal(day(102, 6), '2026-12-20'); assert.equal(lab(102), '12월 3주'); assert.equal(lab(46), '11월 3주');
  assert.equal([1, 2, 3, 5, 6, 8, 9, 11, 12].map(som).join(''), '겨울겨울봄봄여름여름가을가을겨울');
  const gs = g('seasonGuessOf'), nm = g('seasonName');
  assert.equal(gs('(2사이즈,여름ver.) 썸머 클레르 블라우스', '2026-04-25').join(), '여름'); assert.equal(gs('에센셜 봄가을 원피스', '2026-01-01').join(), '봄,가을'); assert.equal(gs('멜로우 밴딩 스커트', '2026-10-27').join(), '겨울', '이름에 없으면 등록 45일 뒤');
  assert.equal(nm('영상_하울 브이 니트 ops 2'), '영상_하울 브이 니트 원피스 2'); assert.equal(nm('소프트 랩ops'), '소프트 랩원피스'); assert.equal(nm('밴딩 체크 페릴 bl'), '밴딩 체크 페릴 블라우스'); assert.equal(nm('blops table'), 'blops table');
});
test('seasonRuns: 한 주를 통째로 쉬면 다음 번, 잔돈 주는 안 센다', () => {
  const f = g('seasonRuns'), m = new Map([[10, { sp: 5e4, p: 1, v: 1e5 }], [11, { sp: 5e4, p: 2, v: 2e5 }], [12, { sp: 500, p: 0, v: 0 }], [13, { sp: 4e4, p: 0, v: 0 }], [20, { sp: 3e4, p: 1, v: 9e4 }]]);
  const r = f(m); assert.equal(r.map(x => `${x.from}-${x.to}:${x.sp}:${x.p}`).join(' '), '10-11:100000:3 13-13:40000:0 20-20:30000:1');
  assert.equal(f(new Map()).length, 0);
});
test('seasonTagApply: 얹기·비우면 지움·광고 잇기', () => {
  const f = g('seasonTagApply'), saved = { items: { 1: { s: ['겨울'], k: 're' }, 2: { d: '2026-11-01' } }, links: { 옛이름: 9 } };
  const r = f(saved, new Map([['i:1', { s: [], k: '', d: '' }], ['i:3', { s: ['봄', '가을'], k: 'new', d: '' }], ['l:옛이름', null], ['l:새이름', 3]]));
  assert.equal(JSON.stringify(r), JSON.stringify({ items: { 2: { d: '2026-11-01' }, 3: { s: ['봄', '가을'], k: 'new' } }, links: { 새이름: 3 } }));
  assert.equal(JSON.stringify(saved.items[1]), '{"s":["겨울"],"k":"re"}', '원본은 그대로');
});
test('seasonCalc: 켠 횟수·한 번 더·작년 광고·추천 시점·같은 이름 상품 가르기', () => {
  const f = g('seasonCalc'), today = '2026-12-17';
  const products = [{ product_no: 1, name: '(울) 알파 코트 (2 colors)', created: '2025-10-01' }, { product_no: 2, name: '베타 니트', created: '2026-11-20' }, { product_no: 3, name: '감마 원피스', created: '2026-10-01' },
    { product_no: 4, name: '오메가 자켓', created: '2026-12-01' }, { product_no: 5, name: '(기모ver.) 델타 블라우스', created: '2025-01-01' }, { product_no: 6, name: '델타 블라우스 (2 colors)', created: '2025-01-01' }];
  const sr = []; [60, 50, 40, 30, 20, 10, 5].forEach((q, i) => sr.push([i, 1, q])); [5, 10, 20, 40, 60, 80, 70].forEach((q, i) => sr.push([44 + i, 1, q])); [10, 20, 30, 40, 50, 60].forEach((q, i) => sr.push([96 + i, 1, q]));
  sr.push([100, 5, 50], [70, 6, 50]);
  const sales = { names: { 1: '(울) 알파 코트 (2 colors)', 7: '옛날 코트' }, rows: sr };
  const sets = [['s0', '알파 코트_R1_다나대표_79_261020_test'], ['s1', '영상_알파 코트'], ['s2', '베타 니트_R1_다나대표_30_261121_test'], ['s3', '감마 원피스_R1_다나대표_30_261012_test'], ['s4', '오메가 자켓_R1_다나대표_30_261205_test'],
    ['s5', '델타 블라우스_R1_다나대표_30_261101_test'], ['s6', '영상_제타 팬츠'], ['s7', '옛날 코트 영상']];
  const rows = [[92, 0, 5e4, 1, 1e5], [93, 0, 4e4, 1, 8e4], [47, 1, 1e5, 10, 6e5], [48, 1, 1e5, 10, 6e5], [98, 2, 3e4, 1, 3e4], [99, 2, 2e4, 0, 0], [92, 3, 2e4, 0, 2e4], [95, 3, 2e4, 0, 2e4],
    [101, 4, 5e4, 5, 5e5], [100, 5, 1e4, 1, 5e4], [70, 5, 1e4, 1, 5e4], [90, 6, 4e4, 0, 0], [10, 7, 5e4, 2, 1e5]];
  const ads = { sets, rows, live: [['s4', '오메가 자켓_R1_다나대표_30_261205_test']], off: { s0: '2026-11-02T03:00:00Z' } };
  const R = f({ products, sales, ads, tags: {} }, today), by = no => R.rows.find(r => r.no === no);
  assert.equal(R.cur, 102);
  const a = by(1);   // 작년 겨울에 팔린 재진행 상품 — 10월(시즌 전)에 한 번 켰다 약해서 꺼짐 → 지금(12월) 한 번 더
  assert.equal(a.seasons.join(), '겨울'); assert.equal(a.kind, 're'); assert.equal(a.date, ''); assert.equal(a.n, 1); assert.equal(a.on, false); assert.equal(a.offDay, '2026-11-02');
  assert.equal(a.again, 'now'); assert.equal(a.inNow, true); assert.equal(a.adLy.sp, 2e5); assert.equal(a.adLy.roas, 6); assert.equal(a.adLy.best.join(), '11,12');
  assert.equal(a.q4.join(), '180,200'); assert.equal(a.rec.lyW, 46); assert.equal(a.rec.w, 98); assert.equal(a.rec.instant, false);
  const b = by(2);   // 작년 기록 없는 신상 — 11월에 올려 바로 켰다 약함 → 계절(겨울, 등록 한 달 뒤 기준)이 되면 한 번 더
  assert.equal(b.seasons.join(), '겨울'); assert.equal(b.seasonsAuto, true); assert.equal(b.kind, 'new'); assert.equal(b.date, '2026-11-20'); assert.equal(b.again, 'now'); assert.equal(b.offWk, 99); assert.equal(b.rec, null);
  assert.equal(by(3).n, 2); assert.equal(by(3).again, 'used', '두 번 켜서 둘 다 약하면 기회 다 씀');
  assert.equal(by(4).on, true); assert.equal(by(4).again, ''); assert.equal(by(4).n, 1);
  assert.equal(by(5).adTy.sp, 1e4, '같은 핵심명 — 그 주에 팔린 쪽(기모)'); assert.equal(by(6).adTy.sp, 1e4, '여름엔 일반 쪽');
  assert.equal(by(7).selling, false, '지금 안 팔아도 작년에 광고한 상품은 줄로'); assert.equal(by(7).adLy.sp, 5e4);
  assert.equal(R.unmatched.map(u => u.name + ':' + u.sp).join(), '제타 팬츠:40000');
  // 세트 단위(12/18): 켜짐 n/m · 처음 켠 날 = 만든 날(처음 지출 주와 같은 주일 때만, 아니면 그 주 월요일 '쯤') · 세트별 꺼진 날
  const ads2 = { ...ads, sets: [...sets, ['s8', '오메가 자켓_R2_인스타_30_261124_test'], ['s9', '오메가 자켓_R3_착용컷_30_261216_test']], rows: [...rows, [99, 8, 3e4, 0, 0], [100, 8, 2e4, 1, 4e4]],
    live: [...ads.live, ['s9', '오메가 자켓_R3_착용컷_30_261216_test']], off: { ...ads.off, s8: '2026-12-10T05:00:00Z' }, born: { s4: '2026-12-08', s8: '2026-11-20', s9: '2026-12-16' } };
  const o = f({ products, sales, ads: ads2, tags: {} }, today).rows.find(r => r.no === 4);
  assert.equal(o.nOn + '/' + o.sets.length, '2/3'); assert.equal(o.on, true); assert.equal(o.firstDay, '2026-11-23', 's8: 만든 주(98)와 처음 지출 주(99)가 달라 그 주 월요일'); assert.equal(o.firstX, false);
  assert.equal(o.sets.map(u => [u.id, u.from, u.fromX ? 'x' : '~', u.live ? 'on' : u.off || 'w' + u.offWk].join(' ')).join(' | '), 's8 2026-11-23 ~ 2026-12-10 | s4 2026-12-08 x on | s9 2026-12-16 x on');
  assert.equal(a.sets.length, 1, '작년 세트(s1)는 빼고 최근 26주 세트만'); assert.equal(a.sets[0].off, '2026-11-02'); assert.equal(a.firstDay, '2026-10-05'); assert.equal(a.nOn, 0);
  assert.equal([o.nMain, o.nMainOn, o.nTest, o.nTestOn].join(), '0,0,3,2', '이름 끝이 _test면 테스트 세트'); assert.equal([a.nMain, a.nTest].join(), '0,1'); assert.equal(g('seasonIsTest')('알파 코트_R2_착용컷_24_261124 [→상품CBO_알파 코트_261216]'), false);
  // 다시 켤 날짜·처리 표시(12/18): 시즌 중 = 꺼진 날 + 14일 · 시즌 전 = 시즌 시작 주 · 팀이 적은 날짜가 먼저 · 켜진 상품엔 없음 · 가장 최근 켠 기간보다 먼저 남긴 표시는 지난 일
  assert.equal(a.re.day, '2026-11-16'); assert.equal(a.re.auto, true); assert.equal(g('seasonReTxt')(a.re, R.cur), '이번 주'); assert.equal(b.re.day, '2026-12-13', '꺼진 날을 모르면 마지막으로 지출이 잡힌 주의 일요일 + 14일');
  assert.equal(by(4).re, null, '켜져 있으면 없음'); assert.equal(by(3).re, null, '두 번 다 켜 본 상품은 자동 날짜 없음'); assert.equal(a.st, '');
  const RM = f({ products, sales, ads, tags: { items: { 1: { st: 'no', rd: '2026-12-28', m: '소재 다시 찍기', by: '김도희', at: '2026-12-01T03:00:00Z' }, 2: { st: 'go', at: '2026-09-01T00:00:00Z' }, 3: { rd: '2026-12-30', at: '2026-12-10T00:00:00Z' }, 4: { st: 'prep', m: '메모만' } } } }, today), bm = no => RM.rows.find(r => r.no === no);
  assert.equal([bm(1).st, bm(1).stBy, bm(1).re.day, bm(1).re.auto, bm(1).memo].join(), 'no,김도희,2026-12-28,false,소재 다시 찍기'); assert.equal(g('seasonReTxt')(bm(1).re, RM.cur), '12/28'); assert.equal(g('seasonReTxt')({ wk: 103, day: '2026-12-21' }, 102), '다음 주 (12/21)');
  assert.equal(bm(2).st, '', '9월에 남긴 표시 — 그 뒤 11월에 다시 켰으니 지난 일'); assert.equal(bm(2).re.auto, true); assert.equal(bm(3).re.day, '2026-12-30', '자동 날짜가 없는 상품도 팀이 적으면 할 일'); assert.equal(bm(4).st, '', '켜진 상품의 표시는 안 본다'); assert.equal(bm(4).memo, '메모만');
  assert.equal(JSON.stringify(g('seasonTagApply')({}, new Map([['i:9', { s: [], k: '', st: 'go', rd: '', m: '', by: '김', at: 'T' }], ['i:8', { m: '메모', by: '김', at: 'T' }]])).items), '{"8":{"m":"메모"},"9":{"st":"go","at":"T","by":"김"}}', '누가·언제는 표시·날짜에만');
  // 성적표(12/18): 두 번 켠 상품의 1차 vs 2차 — 한 번에 3만 원 미만 쓴 기간은 비교 안 함 · 이어진 비율 · 상품 없는 광고(-1)
  const sc = g('seasonScore'), run = (from, sp, v) => ({ from, to: from, sp, p: 1, v });
  const S = sc([{ no: 1, name: 'A', mine: [run(90, 5e4, 1e5), run(95, 8e4, 4e5)] }, { no: 2, name: 'B', mine: [run(90, 5e4, 1e5), run(95, 4e4, 1e5)] }, { no: 3, name: 'C', mine: [run(90, 5e4, 3e5), run(95, 9e4, 1e5)] }, { no: 4, name: 'D', mine: [run(90, 5e4, 1e5), run(95, 2e4, 9e5)] }, { no: 5, name: 'E', mine: [run(90, 5e4, 1e5)] }]);
  assert.equal(S.list.map(x => x.no + x.res).join(), '3good,1saved,2both', '2차 지출 큰 순 · 3만 원 미만(D)·한 번만(E)은 빠짐'); assert.equal([S.sum.n, S.sum.saved, S.sum.roasA, S.sum.roasB.toFixed(2)].join(), '2,1,2,4.17');
  const S2 = sc([{ no: 1, name: 'A', mine: [run(60, 5e4, 1e5), run(95, 8e4, 4e5)] }, { no: 2, name: 'B', mine: [run(90, 5e4, 1e5), run(95, 4e4, 1e5)] }]); assert.equal([S2.list.find(x => x.no === 1).far, S2.sum.n, S2.sum.saved, S2.sum.nearN, S2.sum.nearSaved].join(), 'true,2,1,1,0', '20주 넘게 쉬었으면 다른 시즌');
  assert.equal(sc(R.rows).list.length, 0, '감마 원피스는 두 번 켰지만 한 번에 2만 원이라 비교 안 함');
  assert.equal(JSON.stringify(R.cover), '{"all":540000,"hit":500000,"none":0}'); const RN = f({ products, sales, ads, tags: { links: { 제타팬츠: -1 } } }, today);
  assert.equal(JSON.stringify(RN.cover), '{"all":540000,"hit":500000,"none":40000}'); assert.equal(RN.unmatched.length, 0); assert.equal(RN.rows.some(r => r.no === -1), false, '상품 없는 광고는 줄로 안 나온다');
  // 옷 분류(12/18): 대분류 › 중분류 — 중분류에만 있어도 그 대분류, 세트는 대분류 둘, 분류에 없으면 빈 목록
  const cats = { cats: [{ no: 24, name: 'OUTER', parent: 0 }, { no: 30, name: 'Jacket/Coat', parent: 24 }, { no: 31, name: 'Cardigan/Zip-up', parent: 24 }, { no: 25, name: 'TOP', parent: 0 }, { no: 55, name: 'knit', parent: 25 }, { no: 27, name: 'ACC', parent: 0 }],
    map: { 1: [24, 30], 2: [55], 3: [24, 31, 25], 4: [27] } };
  const RC = f({ products, sales, ads, tags: {}, cats }, today), cs = no => RC.rows.find(r => r.no === no).cat.map(m => m.name + (m.subs.length ? '>' + m.subs.map(x => x.name).join('+') : '')).join(' | ');
  assert.equal(cs(1), 'OUTER>Jacket/Coat'); assert.equal(cs(2), 'TOP>knit'); assert.equal(cs(3), 'OUTER>Cardigan/Zip-up | TOP'); assert.equal(cs(4), 'ACC'); assert.equal(cs(5), ''); assert.equal(by(1).cat.length, 0, '분류를 못 받았으면 빈 목록');
  // 팀이 계절을 봄으로 고치면 → 봄이 되면 한 번 더 · 안 이어진 광고를 상품에 잇기
  const R2 = f({ products, sales, ads, tags: { items: { 2: { s: ['봄'], k: 're', d: '2026-11-22' } }, links: { 제타팬츠: 3 } } }, today), b2 = R2.rows.find(r => r.no === 2);
  assert.equal(b2.again, 'wait'); assert.equal(g('seasonWkLabel')(b2.next), '3월 1주'); assert.equal(b2.kind, 're'); assert.equal(b2.kindAuto, false); assert.equal(b2.date, '2026-11-22');
  assert.equal(R2.unmatched.length, 0); assert.equal(R2.rows.find(r => r.no === 3).adTy.sp, 8e4);
});
console.log(`\n모두 통과 (${n}개)`);

function loadSource() {
  // 분리 전(단일 index.html) / 분리 후(js/*.js) 둘 다 지원
  const idx = fs.readFileSync(new URL('index.html', root), 'utf8');
  const files = [...idx.matchAll(/<script src="\.\/(js\/[^"]+)"><\/script>/g)].map(m => m[1]);
  if (files.length) return files.map(f => fs.readFileSync(new URL(f, root), 'utf8')).join('\n');
  return idx.slice(idx.lastIndexOf('<script>') + 8, idx.lastIndexOf('</script>'));
}
