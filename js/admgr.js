/* ④-3 광고관리자 (Meta): 상태·서버 호출·정렬·계층 3탭 렌더·오늘의 판정
   (index.html에서 분리 — 2026-09-08 2단계. 파일 순서는 index.html의 <script> 순서, 전역 함수·변수를 그대로 공유) */
'use strict';

/* ═══════════ ④-3 광고관리자 (Meta) — DNRB 이식 1단계: 읽기 전용 계층 뷰 ═══════════
   원본: danarobe/dnrb-dashboard #admgr (docs/광고관리자-이식-가이드.md 기준)
   지킨 것: 토큰은 서버에만(metaGet은 Edge Function만 호출) · 17자리 ID 문자열 비교 ·
            기본 정렬 최근 생성 순 · '기간 중 게재' 합집합 · 재렌더 시 표 스크롤 유지        */
const admgr = {
  view: 'camp',              // camp | set | ad | test | offad | best
  preset: 'today',
  activeOnly: true,          // 켜짐 또는 기간 중 지출>0 (원본 기본값)
  q: '',
  selCamps: new Set(), selSets: new Set(),
  mSelect: false,             // 폰 롱프레스 선택 모드 (2026-09-18)
  sort: [],                  // [{key, dir}] — 먼저 누른 열이 1순위
  data: null, demo: false, loading: false,
  /* 이식 2·3단계 탭 상태 (원본 admgrState.test/offad/best 그대로) */
  test:  { data: null, state: new Map(), filter: 'all', showHidden: false, sel: new Set(), loaded: false, loading: false },
  offad: { data: null, loading: false, loaded: false, start: null, end: null },   // 기간은 첫 조회 때 최근 7일로
  best:  { rows: null, ads: null, loading: false, loaded: false },                 // rows=best_ads 테이블, ads=creatives 응답
  /* '최근 변경' 열 — Meta 활동 로그의 오늘 예산 변경 이벤트 (byObj = Map(캠페인·세트 id → 이벤트[] 최신순)), seven = 최근 7일(모달) */
  budget: { byObj: null, loading: false, error: false, seven: null, sevenLoading: false },
  chgFilter: 'all',          // 오늘 예산 변경 필터: all / changed / up / down
  /* 예산 쓰기(4단계): st = meta-budget status 응답, pin = 인증된 PIN(메모리만 — 저장 금지), pendingByObj = Map(대상 id → 옛 23:45 예약 행), timedByObj = 시각 예약 */
  write: { st: null, pin: pinGet(), pendingByObj: null },   // pin: 잠그기 전까지 유지 (2026-09-04 사용자 요청 — 이 브라우저에만 저장, 서버는 매 요청 검증)
  /* 오늘의 판정(광고세트 탭, 오늘 칩): round r1(11시경)/r2(14시경) 수동 전환, judgeFilter = all/cut/warn/up/manual/reup,
     margins = 세트별 마진 수동 입력(id → 원), products = 카페24 상품(판매가·공급가) 캐시 */
  selAds: new Set(),
  customRange: lsGet('adc_admgr_range', null),   // 직접 지정 기간 {since, until} (2026-09-16)   // 광고 탭 선택 (복사용 — 2026-09-16)
  judgeFilter: 'all', role: 'ops', margins: lsGet('adc_admgr_margin', {}), products: lsGet('adc_admgr_products2', null), productsLoading: false, aliases: lsGet('adc_admgr_aliases', []),   // products2: product_no 포함 (2026-09-12 순이익 등급용)
};
const ADMGR_PRESETS = { today:'오늘', yesterday:'어제', last_7d:'최근 7일', last_30d:'최근 30일' };
const ADMGR_OWN = ['test', 'offad', 'best', 'board'];   // 자체 컨트롤을 쓰는 탭 (기간 칩·'활성만' 숨김)
const ADMGR_USER = '대시보드';                  // 판정·담기 기록자 이름 (원본은 로그인 이름 — 이 대시보드는 로그인 없음)

/* 판정 칩·오늘 예산 칩·최근 변경 열을 보여주는 기간 — 오늘 + 직접 지정 (2026-09-17 사용자 요청: 날짜를 직접 골라도 같은 화면). 판정은 그 기간의 지출·구매로, 예산 변경 칩은 오늘 이력 */
const admgrJudgeView = () => admgr.preset === 'today' || admgr.preset === 'custom';
/* 클릭 후 7일 구매·전환값 (2026-10-25 사용자: '구매(클릭7일)'·'ROAS(클릭7일)' 열과 판정을 클릭 후 1일 → 클릭 후 7일로, 조회 기여 제외).
   서버 캐시가 아직 옛 응답이면 purchases_7d가 없다 → 기본 창 − 조회 후 1일 (메타 실측: 기본 = 클릭7일 + 조회1일, 겹침 없음)로 계산 */
const admgrP7 = r => r.purchases_7d != null ? r.purchases_7d : Math.max(0, (r.purchases || 0) - (r.purchases_1dv || 0));
const admgrV7 = r => r.value_7d != null ? r.value_7d : (r.purchases > 0 ? (r.value || 0) * admgrP7(r) / r.purchases : (r.value || 0));   // 캐시 전 응답: 전환값을 구매 비율로 나눠 근사
/* 판정 = ROAS (2026-10-28 사용자 확정: 구매당 비용÷마진 대신 ROAS, 최소 550%). 예산 조정·빠른 증액·주말 모드·피로·테스트 판정·브리핑이 모두 이 선을 쓴다.
   판정 창: 10/29~11/11 2주는 메타 기본값(클릭 7일 + 조회 1일)으로 시험 → 카페24 매출과 비교해 클릭 7일로 갈지 정한다 (attr: 'click'으로 바꾸면 전부 클릭 7일) */
const ADMGR_ROAS = { attr: 'def', off: 4.5, keep: 5.5, up: 9, upBig: 11 };   // 7일 ROAS: 450% 미만 OFF · 450~550% 절반 · 550~900% 유지 · 900%↑ +20% · 1100%↑ +30%
const admgrPJ = r => ADMGR_ROAS.attr === 'click' ? admgrP7(r) : (r.purchases || 0);   // 판정용 구매 수
const admgrVJ = r => ADMGR_ROAS.attr === 'click' ? admgrV7(r) : (r.value || 0);   // 판정용 전환값
/* 증액 판정을 클릭 ROAS로 보는 세트 (2026-12-09 사용자 확정): 세트 7일 조회 구매 비중 40%↑(구매 5건↑) 이거나 상품 카페24 판매가 Meta 구매의 절반 미만(sw.low — admgrSoldCalc).
   11/25~12/8 구매 5건↑ 세트: 조회 비중 10% 미만은 ROAS 578%·클릭 550%로 거의 같은데 40%↑는 721%·클릭 374% — 화면 ROAS만 보면 조회 구매 많은 고가 아우터 세트가 증액되고
   실판매 받쳐 주는 세트가 밀린다 (.insight-tmp/camp-q.mjs). 한 줄로 둘 것 — scripts/daily-brief-data.mjs가 이 두 줄을 그대로 가져다 쓴다 */
const ADMGR_SOFT = { view: 0.4, pur: 5 };
const admgrSoftOf = (w, sw, C = ADMGR_SOFT) => { if (!w || !(w.spend > 0)) return null; const p = w.purchases || 0, vr = p > 0 ? (w.purchases_1dv || 0) / p : 0, view = p >= C.pur && vr >= C.view, sold = !!(sw && sw.low); return view || sold ? { view, sold, vr, r7c: admgrV7(w) / w.spend, p: sw ? sw.p : null, q: sw ? sw.q : null } : null; };   // → null | { view, sold, vr: 조회 비중, r7c: 클릭 7일 ROAS, p·q: 상품 Meta 구매·카페24 판매 }
function admgrSoftSet(r) { const w = admgrHistOf(r, 'h7'), m = typeof admgrSoldMap === 'function' ? admgrSoldMap() : null; return admgrSoftOf(w, m && m.get(r.id)); }   // 어제까지 7일 기준 (당일 증액용)
const admgrAttrTxt = () => ADMGR_ROAS.attr === 'click' ? '클릭 7일' : '기본값(클릭 7일+조회 1일)';
/* PIN은 이 탭에서만(sessionStorage) — 2026-10-26 보안 점검: localStorage 평문은 같은 주소의 다른 페이지 구멍으로 새나갈 수 있어서. 예전 localStorage 값은 지운다 */
function pinGet() { try { localStorage.removeItem('adc_admgr_pin'); return sessionStorage.getItem('adc_admgr_pin') || null; } catch { return null; } }
function pinSet(pin) { try { if (pin) sessionStorage.setItem('adc_admgr_pin', pin); else sessionStorage.removeItem('adc_admgr_pin'); } catch { /* 무시 */ } }
function admgrCfg() {
  const c = window.DASH_CFG || {};
  return (c.SUPABASE_URL && c.SUPABASE_ANON_KEY) ? c : null;
}
function metaHeaders(cfg) {
  const tok = (AUTH.session && AUTH.session.access_token) || cfg.SUPABASE_ANON_KEY;   // 로그인 세션이 있으면 사용자 토큰, 아니면 anon(+로컬 DASH_KEY)
  return { apikey: cfg.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + tok,
    ...(cfg.DASH_KEY ? { 'x-dash-key': cfg.DASH_KEY } : {}) };
}
/* 서버 함수 공통 호출 (2026-09-08 1단계) — 모든 API 오류가 사람이 읽는 한 문장으로 나오는 유일한 자리.
   payload 없음 = GET, FormData = 그대로 POST, 그 외 = JSON POST. 게이트웨이 HTML 응답·네트워크 끊김도 여기서 문장으로 바꾼다. */
async function sbCall(fn, params, payload, _retried) {
  const cfg = admgrCfg();
  if (!cfg) throw new Error('config.js에 Supabase 연동 정보를 먼저 채워주세요 (SETUP 문서 참고)');
  // 로그인 확인(authInit)이 진행 중이면 끝날 때까지 기다린다(최대 8초) — 어떤 화면이 먼저 요청을 보내든 로그인 전 401이 안 생기게 (2026-10-27 구조적 방지)
  if (fn !== 'auth-admin' && typeof AUTH === 'object' && AUTH.initializing) { for (let i = 0; i < 80 && AUTH.initializing; i++) await new Promise(r => setTimeout(r, 100)); }
  /* 일본 계정 = 보기 전용 (2026-12-08): Meta 읽기 몇 가지만 acct를 붙여 보내고, 그 밖의 Meta 함수(예산·업로드)와 모든 쓰기 요청은 여기서 막는다 — 버튼을 숨기는 것과 별개의 마지막 문 */
  if (ACCT) {
    if (fn === 'meta-ads' && payload === undefined && ACCT_READ.includes((params || {}).action)) params = { ...params, acct: ACCT };
    else if (fn === 'meta-upload' && ACCT_UP.includes((params || {}).action)) {   // 소재 등록 (2026-12-08) — 일본 보관함·일본 등록 목록
      if (payload !== undefined && !sbCall.jpUp) await sbCall('meta-upload', { action: 'status' });   // 쓰기 전에 서버가 일본 계정을 아는지 먼저 확인 — 배포 전 서버는 acct를 무시하고 국내 보관함에 올려 버린다
      params = { ...params, acct: ACCT };
    }
    else if (fn.startsWith('meta-') || (payload !== undefined && fn !== 'auth-admin')) throw new Error('일본 계정에는 아직 이 기능이 없어요 — 국내 계정에서 써 주세요');
  }
  const url = cfg.SUPABASE_URL + '/functions/v1/' + fn + '?' + new URLSearchParams(params);
  const headers = metaHeaders(cfg);
  const ds = typeof dnrbSession === 'function' ? dnrbSession() : null;
  if (ds) headers['x-dnrb-token'] = ds.token;   // 워크스페이스 SSO 세션 — 서버 getAuth가 워크스페이스 verify로 확인
  const init = payload === undefined ? { headers }
    : payload instanceof FormData ? { method: 'POST', headers, body: payload }
    : { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) };
  let res;
  init.signal = AbortSignal.timeout(120_000);   // 2026-10-26 점검: 응답이 영영 안 오면 loading 플래그가 영구히 남던 것 — 2분이면 끊는다 (영상 4MB 조각 업로드도 충분)
  try { res = await fetch(url, init); }
  catch (e) { throw new Error(e && e.name === 'TimeoutError' ? '서버 응답이 2분 넘게 없어요 — 잠시 후 다시 시도하세요' : `서버에 연결할 수 없어요 (${e.message}) — 인터넷 연결 또는 서버 상태를 확인하세요`); }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : {}; } catch { /* JSON 아님 — 아래에서 처리 */ }
  if (body && !body.error && res.ok) {
    // 일본 요청인데 응답에 일본 표시가 없다 = 서버가 아직 계정 전환을 모른다(배포 전) → 국내 숫자를 일본이라고 보여주지 않는다
    if (ACCT && (fn === 'meta-ads' || fn === 'meta-upload') && body.acct !== ACCT) throw new Error(`일본 계정이 아직 연결 전이에요 — 서버 함수(${fn})를 배포하면 열려요`);
    if (ACCT && fn === 'meta-upload') sbCall.jpUp = true;
    return body;
  }
  /* 워크스페이스(SSO) 세션과 401 (2026-09-21):
     · 우리 서버가 401을 줘도 바로 세션을 지우지 않는다 — 워크스페이스에 직접 다시 물어 진짜 거절(401 만료·403 권한 해제)일 때만 지운다. 인증 서버가 잠깐 느려도 로그아웃되지 않게.
     · 7일 토큰이 화면을 켜둔 채 만료되면 ds가 null이라 토큰 없이 나가 401 → "새로고침 후 로그인"이라고 하면 워크스페이스 계정은 자체 로그인 화면에서 막힌다. 다시 들어오는 길을 알려준다.
     ⚠ 403은 세션과 무관 — 2026-09-22 실사고: 서버에 '메뉴 권한 없으면 403'을 넣었더니 마케터의 소재 미리보기(adstats) 403에 세션이 통째로 지워져 그 뒤 화면이 전부 안 보였다. 403 = 그 동작만 권한 없음 */
  if (res.status === 401 && fn !== 'auth-admin' && typeof dnrbSession === 'function') {   // auth-admin(로그인 화면의 status 호출)은 제외 — 로그인 화면이 다시 로그인 화면을 부르는 되돌이 방지
    if (ds) {
      let dead = false;
      try { await dnrbApi({ action: 'verify', token: ds.token }); } catch (e) { dead = e.status === 401 || e.status === 403; }
      if (dead) { localStorage.removeItem(DNRB_KEY); authGate(DNRB_RELOGIN); }   // 만료 확정 → 바로 로그인 화면 + 다시 들어오는 길 안내 (2026-10-06)
      throw new Error(dead ? DNRB_RELOGIN : '로그인 확인이 잠시 안 됐어요 — 잠시 후 다시 시도하세요');
    }
    if (localStorage.getItem(DNRB_KEY)) {
      // 요청을 보낼 땐 세션이 없었는데 응답이 올 때쯤 생겼다 = 워크스페이스 자동 로그인(sso_redeem)과 첫 화면 요청의 경합 (2026-10-27 친구 제보: 들어오자마자 '만료' 화면).
      // 방금 받은 새 세션을 지우면 안 된다 → 그 토큰으로 같은 요청을 한 번 다시 보낸다. 진짜 기한(7일)이 지난 저장본일 때만 지운다
      if (!_retried && dnrbSession()) return sbCall(fn, params, payload, true);
      localStorage.removeItem(DNRB_KEY); authGate(DNRB_RELOGIN); throw new Error(DNRB_RELOGIN);
    }
    if (AUTH.session) {
      /* 직접 로그인 토큰이 서버에서 거부됨. 폰 탭이 뒤에 오래 있으면 자동 갱신 타이머가 멈춰 1시간짜리 토큰이 만료된 채 나간다(iOS) —
         먼저 한 번 갱신해 같은 요청을 다시 보내고, 갱신도 안 될 때만 로그인 화면으로. (2026-10-06)
         ⚠ signOut은 반드시 scope:'local' — 기본값(global)은 이 계정의 모든 기기 세션을 지워 다른 기기·탭이 새로고침마다 풀리던 실사고 */
      if (!_retried && AUTH.sb) {
        const { data } = await AUTH.sb.auth.refreshSession().catch(() => ({ data: {} }));
        if (data && data.session) { AUTH.session = data.session; return sbCall(fn, params, payload, true); }
      }
      const m = '로그인이 만료됐어요 — 다시 로그인하세요';
      AUTH.session = null; if (AUTH.sb) AUTH.sb.auth.signOut({ scope: 'local' }).catch(() => {}); authGate(m); throw new Error(m);
    }
  }
  if (!body) body = {};   // HTML·빈 응답: 상태 코드로 문장을 만든다 (성공(2xx)인데 JSON이 아니면 그것도 오류)
  const msg = body.error ? (body.message || body.error)              // 우리 서버 함수가 준 오류 (한국어)
    : SB_HTTP_MSG[res.status] || (res.status === 404 ? `서버 함수 '${fn}'가 아직 배포되지 않았어요` : res.status >= 500 ? `서버 오류 (HTTP ${res.status}) — 잠시 후 다시 시도`
    : res.ok ? `서버 응답을 읽을 수 없어요 (HTTP ${res.status}, JSON 아님)` : body.message || ('HTTP ' + res.status));   // 게이트웨이 오류
  const err = new Error(msg); err.status = res.status; throw err;   // status: 호출한 쪽이 입력 오류(4xx)와 일시 오류를 가르게 (광고 업로드 자동 재시도, 2026-11-04)
}
const SB_HTTP_MSG = { 401: '로그인이 필요해요 (세션 만료 — 새로고침 후 다시 로그인)', 403: '권한이 없어요 (관리자만)', 413: '보내는 데이터가 너무 커요 (서버 한도 초과)', 429: '요청이 너무 잦아요 — 잠시 후 다시 시도' };
const ACCT_READ = ['hierarchy', 'usage', 'creatives', 'preview', 'adstats', 'adcopy', 'targeting', 'hourlystats', 'mycre'];   // 일본 계정에서 부르는 Meta 읽기 (서버 JP_ACTIONS 안)
const ACCT_UP = ['status', 'creatives_list', 'aliases', 'jp_products', 'video_src', 'video_status', 'media_urls', 'image', 'video_start', 'video_chunk', 'video_finish', 'creative_add', 'creative_save', 'creative_del', 'model', 'diagnose', 'validate', 'verify', 'create', 'ad_text'];   // 일본 계정에서 부르는 소재 등록·광고 만들기 (서버 meta-upload JP_ACTIONS와 같은 목록)
function metaGet(params) { return sbCall('meta-ads', params); }
function metaPost(params, payload) { return sbCall('meta-ads', params, payload); }
/* meta-budget 함수 (예산 쓰기) — 읽기 함수와 분리된 별도 엔드포인트 */
function metaBudgetCall(params, payload) {
  const p = sbCall('meta-budget', params, payload);
  if (params && params.action === 'apply' && payload) p.then(() => { if (typeof admgrAdjNote === 'function') admgrAdjNote(payload); }).catch(() => {});   // 방금 바꾼 예산을 화면의 예산 이력에 바로 얹는다 — 예산을 쓰는 모든 길이 여기를 지난다 (2026-11-16)
  return p;
}

async function admgrFetch() {
  if (!admgrCfg()) { toast('config.js에 Supabase 연동 정보를 먼저 채워주세요 (SETUP 문서 참고)'); return; }
  admgr.loading = true; admgr.demo = false; admgr.acctErr = ''; renderAdmgr();
  try {
    const cr = admgr.preset === 'custom' && admgr.customRange ? admgr.customRange : null;
    admgr.data = await metaGet({ action: 'hierarchy', preset: admgr.preset, ...(cr ? { since: cr.since, until: cr.until } : {}) });
    if (ACCT) ACCT_CUR = admgr.data.currency || 'KRW';
    lsSet('adc_admgr_last', { preset: admgr.preset, range: admgr.customRange, data: admgr.data });   // 새로고침해도 마지막 데이터 유지 (2026-09-05 사용자 요청)
    admgr.budget = { byObj: null, loading: false, error: false, seven: null, sevenLoading: false };
    if (admgrJudgeView() && !ACCT) admgrBudgetFetch();   // '최근 변경' 열은 오늘·직접 지정 기간에서 (예산 변경 이력은 오늘 것)
    admgrWriteInit();                                     // 예산 쓰기 가능 여부(토큰·PIN 설정) 확인
    metaGet({ action: 'usage' }).then(u => { admgr.usage = u; renderAdmgr(true); }).catch(() => {});
    if (typeof admgrPromoEnsure === 'function' && typeof admgrAlert === 'object') { admgrAlert.h7At = 0; admgrPromoEnsure(); }   // 새로고침마다 승격 후보(7일)도 새로 (2026-10-26 사용자 요청)
    admgrMarkerSync();   // 소재가 들어간 캠페인 표시 정리 (우리 서버 → Meta 이름만, 10분에 한 번)   // Meta 사용량·쿨다운 표시 (우리 서버만 조회)
  } catch (e) {
    if (ACCT) admgr.acctErr = e.message;   // 일본: 연결 전·권한 없음 안내를 화면에 남긴다
    toast('Meta 불러오기 실패: ' + e.message);   // 실패해도 보고 있던 데이터는 유지
  }
  admgr.loading = false; renderAdmgr();
}
/* 메뉴 진입: 마지막으로 받아둔 데이터만 보여준다. Meta 조회는 사용자가 'Meta 불러오기'를 누를 때만 (2026-09-05 사용자 지정 — 자동 갱신 안 함) */
/* 단독 화면(소재 메뉴의 테스트 소재·베스트소재): 같은 섹션·같은 코드, 탭 스트립만 숨기고 제목을 바꾼다. 광고관리자로 돌아오면 이전 탭 복원 */
/* 일본 계정 안내 줄 — 알림판 자리 (알림판은 국내 규칙·국내 DB 기록이라 일본에선 안 띄운다) */
function admgrAcctNote() {
  return `<div class="ag-acct-note"><b><i class="fa-solid fa-eye"></i> 일본 광고 계정 · 보기 전용</b><span>${admgr.acctErr ? esc(admgr.acctErr) : '예산 변경 · 켜기/끄기 · 게시 · 알림판은 국내 계정에서만 돼요. 임시 저장과 열 설정은 계정마다 따로 저장돼요.'}</span></div>`;
}
function admgrSolo(view) {
  if (!admgr.solo) admgr.prevView = admgr.view;
  admgr.solo = view;
  $('admgr-title').innerHTML = view === 'test' ? '<i class="fa-solid fa-flask" style="color:#4f46e5;font-size:.9em;"></i> 테스트 소재' : '<i class="fa-solid fa-star" style="color:#4f46e5;font-size:.9em;"></i> 베스트소재';
  $('admgr-note').style.display = 'none';
  admgrSetView(view);
}
function admgrOpen() {
  admgr.role = ACCT ? 'all' : 'ops'; admgr.judgeFilter = 'all';   // 일본은 역할 구분(이름 규칙)이 아직 없어 전체부터 · 메뉴로 들어오면 늘 운영 역할부터 (2026-10-01 '항상 운영중으로 열리게')
  if (admgr.solo) { admgr.view = admgr.prevView || 'camp'; admgr.solo = null; $('admgr-note').style.display = ''; $('admgr-title').innerHTML = '<i class="fa-brands fa-meta" style="color:#4f46e5;font-size:.9em;"></i> 광고관리자 (Meta)'; }
  if (!admgr.data && !admgr.demo && admgrCfg()) {
    const c = lsGet('adc_admgr_last', null);
    if (c && c.data) { admgr.data = c.data; admgr.preset = c.preset || admgr.preset; if (c.range) admgr.customRange = c.range; if (ACCT) ACCT_CUR = c.data.currency || 'KRW'; admgrWriteInit(); }   // 예산 편집 버튼용 상태만 (우리 서버, Meta 호출 아님)
  }
  if (ACCT && !admgr.acctTried) { admgr.acctTried = true; admgrFetch(); return; }   // 일본으로 넘어오면 한 번 바로 받는다 (서버 5분 캐시)
  renderAdmgr();
}
function admgrSetPreset(p) {
  admgr.preset = p; admgr.chgFilter = 'all';
  if (admgr.demo) { admgr.data = admgrDemoData(); renderAdmgr(); }
  else if (admgr.data) admgrFetch();
  else renderAdmgr();
}
/* 탭 전환 — 자체 데이터 탭은 첫 진입 때 자동 조회 */
function admgrSetView(v) {
  admgr.view = v;
  admgr.mSelect = false;   // 탭·뷰 전환 시 선택 모드는 나가되, selCamps/selSets는 그대로 둔다 (다음 탭의 필터로 씀 — D)
  const t = admgr.test, o = admgr.offad, b = admgr.best;
  /* 첫 진입: 마지막에 받아둔 데이터만 보여준다. 새로 받는 건 '새로고침'을 누를 때만 (자동 조회 없음 — 2026-09-05 사용자 지정) */
  if (v === 'test' && !t.loaded) {
    const c = lsGet('adc_admgr_test', null);
    if (c && c.data) { t.data = c.data; t.state = new Map(c.state || []); t.loaded = true; }
  }
  if (v === 'offad' && !o.loaded) {
    const c = lsGet('adc_admgr_off', null);
    if (c && c.data) { o.data = c.data; o.start = c.start; o.end = c.end; o.loaded = true; }
  }
  if (v === 'best' && !b.loaded) {
    const c = lsGet('adc_admgr_best', null);
    if (c && c.rows) { b.rows = c.rows; b.ads = c.ads || []; b.loaded = true; }
  }
  if (v === 'board' && !admgr.board.loaded) admgrBoardLoadCache();
  renderAdmgr();
}
function admgrRefresh() {
  admgr.test.creatives = null; admgrMakerLoad();   // 만든 사람 기록도 같이 최신으로
  if (admgr.view === 'test') admgrTestFetch();
  else if (admgr.view === 'offad') admgrOffFetch();
  else if (admgr.view === 'best') admgrBestFetch();
  else if (admgr.view === 'board') admgrBoardFetch();
  else admgrFetch();
}
function admgrBusy() {
  return admgr.view === 'test' ? admgr.test.loading : admgr.view === 'offad' ? admgr.offad.loading
    : admgr.view === 'best' ? admgr.best.loading : admgr.view === 'board' ? admgr.board.loading : admgr.loading;
}
function admgrToggleActive() { admgr.activeOnly = !admgr.activeOnly; renderAdmgr(); }
let admgrQTimer = null;
function admgrSearchToggle() {   // 폰 검색 아이콘 — 열면 입력칸 표시·포커스, 닫으면 검색어도 지움 (2026-09-18)
  admgr.mSearch = !(admgr.mSearch || admgr.q);
  if (!admgr.mSearch) admgr.q = '';
  if (document.activeElement && document.activeElement.id === 'admgr-q') document.activeElement.blur();   // 포커스가 있으면 부분 렌더로 검색줄이 안 닫힘
  renderAdmgr(true);
  if (admgr.mSearch) setTimeout(() => { const i = $('admgr-q'); if (i) i.focus(); }, 0);
}
function admgrPeriodMenu(ev) {   // 폰 기간 드롭다운 — 오늘·어제·7일·30일·직접 지정
  admgrPopAt(ev, `<div class="ag-menu">${Object.entries(ADMGR_PRESETS).map(([k, t]) =>
    agItem(admgr.preset === k ? 'fa-check' : 'fa-calendar-day', t, `admgrSetPreset('${k}')`)).join('')}${agItem(admgr.preset === 'custom' ? 'fa-check' : 'fa-calendar', '기간 직접 지정', 'admgrRangeModal()')}</div>`, 220);
}
function admgrSearch(v) { clearTimeout(admgrQTimer); admgrQTimer = setTimeout(() => { admgr.q = v.trim().toLowerCase(); renderAdmgr(true); }, 200); }

/* 정렬: 클릭 = 오름 → 내림 → 해제, 먼저 누른 열이 1순위 (원본 다중 정렬) */
/* 폰 정렬 — 한 번에 한 기준만: 큰 순 → 작은 순 → 해제 (PC 머리글은 다중 정렬·오름차순부터) */
function admgrSortM(key) {
  const cur = admgr.sort.length === 1 && admgr.sort[0].key === key ? admgr.sort[0].dir : 0;
  admgr.sort = cur === 0 ? [{ key, dir: -1 }] : cur === -1 ? [{ key, dir: 1 }] : [];
  renderAdmgr();
}
function admgrSortClick(key) {
  const i = admgr.sort.findIndex(s => s.key === key);
  if (i < 0) admgr.sort.push({ key, dir: 1 });
  else if (admgr.sort[i].dir === 1) admgr.sort[i].dir = -1;
  else admgr.sort.splice(i, 1);
  renderAdmgr(true);
}
/* ⚠ Meta id는 17자리 — Number() 비교는 2^53 초과로 정밀도가 깨진다 → 자릿수→사전순 문자열 비교 (가이드 §7-3) */
function admgrIdCmp(a, b) {
  a = String(a || ''); b = String(b || '');
  return a.length !== b.length ? a.length - b.length : (a < b ? -1 : a > b ? 1 : 0);
}
function admgrVal(r, key) {
  switch (key) {
    case 'name':  return r.name || '';
    case 'aname': return r.adset_name || '';          // 테스트 소재 탭 대표명 = 광고세트명
    case 'reg':   return r.reg_date || '';             // 등록일 (문자열 비교로 충분 — YYYY-MM-DD)
    case 'offd':  return r.off_time || '';             // OFF 시각
    case 'budget':return (r.budget || 0) + (r.budget_life || 0);
    case 'spend': return r.spend || 0;
    case 'clicks':return r.clicks || 0;
    case 'purch': case 'purchases': return r.purchases || 0;
    case 'cpa':   return r.purchases ? r.spend / r.purchases : -1;   // 구매 0은 최하위
    case 'cpc':   return r.clicks ? r.spend / r.clicks : -1;
    case 'value': return r.value || 0;
    case 'roas':  return r.spend ? r.value / r.spend : -1;
    case 'purch1': return admgrP7(r);
    case 'p7d': return (admgrHistOf(r, 'h7') || {}).purchases || 0;
    case 'p3d': return (admgrHistOf(r, 'h3') || {}).purchases || 0;
    case 'roas1': return r.spend ? admgrV7(r) / r.spend : -1;
    default: return 0;
  }
}
const ADMGR_STR_KEYS = ['name', 'aname', 'reg', 'offd'];
function admgrCmp(x, y) {
  const ox = x.status === 'ACTIVE' ? 0 : 1, oy = y.status === 'ACTIVE' ? 0 : 1;   // 꺼진 것(기간 중 게재 포함)은 어떤 정렬이든 맨 아래 (2026-10-22 사용자 요청)
  if (ox !== oy) return ox - oy;
  for (const s of admgr.sort) {
    if (ADMGR_STR_KEYS.includes(s.key)) {
      const c = String(admgrVal(x, s.key)).localeCompare(String(admgrVal(y, s.key)), 'ko');
      if (c) return c * s.dir; continue;
    }
    const vx = admgrVal(x, s.key), vy = admgrVal(y, s.key);
    if (vx !== vy) return (vx - vy) * s.dir;
  }
  /* 기본 = 메타 광고관리자와 같은 '최근 생성 순' (created 내림차순, 없으면 id — id도 시간순) */
  const cx = x.created || x.created_time || '', cy = y.created || y.created_time || '';
  if (cx && cy && cx !== cy) return cx < cy ? 1 : -1;
  return -admgrIdCmp(x.id, y.id);
}

/* 계층 평탄화 — 부모 참조를 붙여 선택 연동에 쓴다 */
function admgrRows() {
  const d = admgr.data;
  if (!d || !d.campaigns) return { camps: [], sets: [], ads: [] };
  const camps = [], sets = [], ads = [];
  for (const c of d.campaigns) {
    camps.push(c);
    for (const s of (c.adsets || [])) {
      s._campId = c.id; s._campName = c.name; s._cbo = c.budget > 0 || c.budget_life > 0; sets.push(s);   // 역할 보기 (2026-10-26): 캠페인 예산 = CBO
      for (const a of (s.ads || [])) {
        a._setId = s.id; a._setName = s.name; a._campId = c.id; a._cbo = s._cbo; a._test = admgrIsTest(s); ads.push(a);
      }
    }
  }
  return { camps, sets, ads };
}
function admgrVisible(rows) {
  let r = rows;
  if (admgr.activeOnly) r = r.filter(x => x.status === 'ACTIVE' || (x.spend || 0) > 0);
  if (admgr.q) r = r.filter(x => String(x.name || '').normalize('NFC').toLowerCase().includes(admgr.q.normalize('NFC')));   // NFD 세트명도 검색되게
  return r.slice().sort(admgrCmp);
}

/* 선택 연동: 캠페인 선택 해제 시 그 밖의 세트 선택 자동 정리 (원본 admgrPruneSel — 몰래 필터 남는 사고 방지) */
function admgrPruneSel() {
  if (!admgr.selCamps.size) return;
  const { sets } = admgrRows();
  const ok = new Set(sets.filter(s => admgr.selCamps.has(s._campId)).map(s => s.id));
  for (const id of [...admgr.selSets]) if (!ok.has(id)) admgr.selSets.delete(id);
}
/* Shift+클릭 — 직전에 고른 줄부터 이 줄까지 한 번에 (2026-12-15). 범위는 지금 표에 보이는 순서(admgr._dispIds), 상태는 누른 줄이 바뀌는 쪽으로 통일 */
function admgrPick(sel, id, ev) {
  const ids = admgr._dispIds || [], on = !sel.has(id), a = ids.indexOf(admgr._pickAt), b = ids.indexOf(id);
  const range = ev && ev.shiftKey && a >= 0 && b >= 0 ? ids.slice(Math.min(a, b), Math.max(a, b) + 1) : [id];
  range.forEach(x => on ? sel.add(x) : sel.delete(x));
  admgr._pickAt = id;
}
function admgrToggleCamp(id, ev) {
  admgrPick(admgr.selCamps, id, ev);
  admgrPruneSel(); renderAdmgr(true);
}
function admgrToggleSet(id, ev) {
  admgrPick(admgr.selSets, id, ev);
  renderAdmgr(true);
}
function admgrDrill(kind, id) {
  if (kind === 'camp') { admgr.selCamps = new Set([id]); admgrPruneSel(); admgr.view = 'set'; }
  else { admgr.selSets = new Set([id]); admgr.view = 'ad'; }
  renderAdmgr();
}
function admgrToggleAd(id, ev) {
  admgrPick(admgr.selAds, id, ev);
  renderAdmgr(true);
}
function admgrClearSel() { admgr.selCamps.clear(); admgr.selSets.clear(); admgr.selAds.clear(); renderAdmgr(true); }
/* 헤더 체크박스 — 지금 표에 보이는 행(검색·활성만·필터 반영) 전체 선택/해제 */
function admgrSelAllDisp() {
  const isCamp = admgr.view === 'camp';
  const set = isCamp ? admgr.selCamps : admgr.view === 'ad' ? admgr.selAds : admgr.selSets;
  const ids = admgr._dispIds || [];
  const all = ids.length && ids.every(id => set.has(id));
  ids.forEach(id => all ? set.delete(id) : set.add(id));
  if (isCamp) admgrPruneSel();
  renderAdmgr(true);
}

/* 게재 열 — Meta식 점 + 글자 */
function admgrStBadge(st) {
  if (st === 'ACTIVE') return '<span class="mdot"></span>활성';
  if (!st) return '<span class="mdot off"></span><span style="color:#65676b;" title="현재 목록엔 없지만 기간 중 지출이 있던 광고">기간 중 게재</span>';
  if (/PAUSED/.test(st)) return '<span class="mdot off"></span>꺼짐';
  if (st === 'IN_PROCESS' || st === 'PENDING_REVIEW') return '<span class="mdot warn"></span>검토 중';
  if (st === 'DISAPPROVED' || st === 'WITH_ISSUES') return '<span class="mdot bad"></span>문제 있음';
  return '<span class="mdot off"></span>' + esc(st);
}
/* 켜기/끄기 토글 (2026-09-07) — 쓰기 가능(토큰·PIN)하면 클릭으로 status 변경, 아니면 보기용 */
/* 토글은 즉시 반영이 아니라 '임시 저장'(id → {level,name,status}) — '임시 저장 전체 게시'에서 예산과 함께 반영 (2026-09-07 사용자 요청) */
const admgrSDraft = lsGet('adc_admgr_sdraft', {});
function admgrOnOff(r, level) {
  if (!r.status) return '<span style="color:#ccd0d5;">—</span>';
  const d = admgrSDraft[r.id];
  const on = d ? d.status === 'ACTIVE' : r.status === 'ACTIVE';
  const can = admgr.write.st && admgr.write.st.allowed && !admgr.demo && dnrbCan('toggle');
  const tip = d ? `임시 저장됨 (${on ? '켜기' : '끄기'} 예정) — 클릭하면 취소, 게시는 위의 '임시 저장 전체 게시'` : `${on ? '켜짐' : '꺼짐'}${can ? ' — 클릭하면 ' + (on ? '끄기' : '켜기') + ' 임시 저장' : ''}`;
  return `<span class="mtg ${on ? '' : 'off'} ${d ? 'pend' : ''} ${can ? '' : 'ro'}" title="${tip}" ${can ? `onclick="event.stopPropagation();admgrToggleStatus('${r.id}','${level}')"` : ''}></span>${d ? '<div style="font-size:.6rem;color:#b45309;">임시</div>' : ''}`;
}
function admgrToggleStatus(id, level) {
  const R = admgrRows();
  const node = (level === 'campaign' ? R.camps : level === 'adset' ? R.sets : R.ads).find(x => x.id === id); if (!node) return;
  if (admgrSDraft[id]) { delete admgrSDraft[id]; toast('켜기/끄기 임시 저장을 취소했어요'); }
  else {
    const next = node.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE';
    admgrSDraft[id] = { level, name: node.name, status: next };
    toast(`${next === 'ACTIVE' ? '켜기' : '끄기'} 임시 저장 — '임시 저장 전체 게시'에서 반영돼요`);
  }
  lsSet('adc_admgr_sdraft', admgrSDraft); renderAdmgr(true);
}
function admgrBudget(r) {
  if (r.budget) return '일 ' + won(r.budget);
  if (r.budget_life) return '총 ' + won(r.budget_life);
  return '<span style="color:#d1d5db;">—</span>';
}
function admgrAgo(iso) {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return s < 60 ? s + '초 전' : Math.round(s / 60) + '분 전';
}
/* 조회 의존 (2026-10-22, 10-25 클릭7일 기준으로): 클릭 후 7일 구매와 조회 후 1일 구매를 나란히 놓고, 조회 쪽이 클릭 쪽 이상이면(=전체의 절반↑) '조회 의존'. 합이 3건↑일 때만.
   (메타 기본 창 = 클릭7일 + 조회1일, 겹침 없음 — 10/25 실측) */
const admgrViewDep = r => { const c = admgrP7(r), v = r.purchases_1dv || 0; return c + v >= 3 && v >= c; };
/* 어제까지 최근 7일·3일 (기본값 창 = 클릭 7일 + 조회 1일) — 알림판이 받아 둔 h7(last_7d)·h3(admgr-alerts.js admgrPromoEnsure)에서 같은 id를 찾는다. 선택한 기간과 무관 (2026-11-01 사용자 요청: '구매(7일)'·'구매(3일)' 열) */
function admgrHistOf(r, k) {   // k: 'h7' | 'h3' → {spend, purchases, value} · 아직 안 받았으면 null
  const A = typeof admgrAlert !== 'undefined' ? admgrAlert : null, h = A && A[k];
  if (!h) { if (A && !A.h7Loading && admgr.data && !admgr.demo && typeof admgrPromoEnsure === 'function') setTimeout(() => admgrPromoEnsure(), 0); return null; }
  if (A['_' + k + 'src'] !== h) { const m = new Map(); for (const c of h.campaigns || []) { m.set(String(c.id), c); for (const s of c.adsets || []) { m.set(String(s.id), s); for (const x of s.ads || []) m.set(String(x.id), x); } } A['_' + k + 'src'] = h; A['_' + k + 'map'] = m; }
  return A['_' + k + 'map'].get(String(r.id)) || { spend: 0, purchases: 0, value: 0 };
}
/* '7일'·'3일' 칸: 구매 수 → 구매당 비용 → 지출 → ROAS 네 줄 (2026-11-01 사용자: 한눈에). ROAS 색은 판정선(550% 초록 · 450% 미만 빨강) */
function admgrHistCell(w, days) {
  if (!w) return '<span style="color:#9ca3af;">…</span>';
  const sp = w.spend || 0, p = w.purchases || 0, roas = sp ? (w.value || 0) / sp : null;
  const rc = roas == null ? '#9ca3af' : roas >= ADMGR_ROAS.keep ? '#15803d' : roas < ADMGR_ROAS.off ? '#dc2626' : '#1c1e21';
  return `<div class="ag-hist" title="어제까지 ${days}일 · 기본값(클릭 7일 + 조회 1일)"><b>${comma(p)}건</b><small>구매당 ${p ? comma(Math.round(sp / p)) + curUnit() : '—'}</small><small>지출 ${sp ? admgrW(Math.round(sp)) + curUnit() : '0' + curUnit()}</small><small style="color:${rc};font-weight:700;">ROAS ${roas == null ? '—' : Math.round(roas * 100).toLocaleString() + '%'}</small></div>`;
}
const admgrHistTd = (r, k) => admgrHistCell(admgrHistOf(r, k), k === 'h7' ? 7 : 3);
const admgrViewBadge = r => admgrViewDep(r) ? ` <span class="status-badge badge-yellow" style="font-size:.6rem;padding:1px 5px;" title="클릭 후 7일 구매 ${comma(admgrP7(r))}건 · 조회 후 1일 구매 ${comma(r.purchases_1dv || 0)}건 — 광고를 누르지 않고 산 사람이 누른 사람보다 많아요. 판단은 ROAS(클릭7일)·구매(클릭7일) 열로">조회 의존</span>` : '';
const admgrRoas1Td = r => r.spend ? (admgrV7(r) / r.spend < 1 ? `<b style="color:#dc2626;">${(admgrV7(r) / r.spend).toFixed(2)}</b>` : (admgrV7(r) / r.spend).toFixed(2)) : '—';   // 클릭 1일 ROAS (2026-10-22) — 조회 의존 배지는 세트명 옆 (사용자 요청)
const admgrRoasTd = r => r.spend ? (r.value / r.spend < 1 ? `<b style="color:#dc2626;">${(r.value / r.spend).toFixed(2)}</b>` : (r.value / r.spend).toFixed(2)) : '—';   // 1 미만만 강조 (전부 색칠하면 소음)
const admgrMoney = v => v ? won(v) : '—';
const admgrCpa = r => r.purchases ? won(r.spend / r.purchases) : '—';
/* 정렬 표시 머리글 */
function admgrTh(key, label, cls, title) {
  const i = admgr.sort.findIndex(s => s.key === key);
  const ar = i < 0 ? '' : (admgr.sort[i].dir === 1 ? ' ▲' : ' ▼') + (admgr.sort.length > 1 ? '<sup>' + (i + 1) + '</sup>' : '');
  return `<th class="sortable ${cls || ''}" onclick="admgrSortClick('${key}')" title="${esc(title || '클릭: 오름차순 → 내림차순 → 해제')}">${label}${ar}</th>`;
}
const admgrTile = (label, val) => `<div class="kpi-tile"><div class="kt-label">${label}</div><div class="kt-value" style="font-size:1.15rem;">${val}</div></div>`;

/* ═══ 메인 렌더 — 공통(배너·컨트롤·탭) + 탭별 본문 ═══ */
function renderAdmgr(keepScroll) {
  const body = $('admgr-body');
  const cfg = admgrCfg();
  if (!admgr.mk.tried && !ACCT) { admgr.mk.tried = true; admgrMakerLoad(); }   // 세트별 수동 지정분 — 첫 렌더에 한 번만
  /* 재렌더 시 표 스크롤 유지 (가이드 §7-10) + 검색창 포커스 유지 */
  const wrap = body.querySelector('.table-wrap');
  const sc = keepScroll && wrap ? { t: wrap.scrollTop, l: wrap.scrollLeft } : null;
  const pageY = window.scrollY;   // innerHTML 교체 순간 페이지가 줄었다 늘어나며 스크롤이 튀는 것 방지 (2026-09-06 사용자 지적)
  const hadFocus = document.activeElement && document.activeElement.id === 'admgr-q';

  /* ── 상단 도구 바 (2026-09-14 리디자인 A+B): 상태 알약 + 주 동작 1개(새로고침) + 23:45 세팅 + ⋯ 메뉴. 설명문은 툴팁으로 ── */
  const own = ADMGR_OWN.includes(admgr.view);
  const busy = admgrBusy();
  const w = admgr.write;
  let status = '';
  if (!cfg && !admgr.demo) status = `<span class="ag-pill warn" title="SETUP-광고관리자.md 순서대로 Supabase·Meta 토큰을 준비하고 config.js를 채우면 실데이터가 나와요">연동 전</span>`;
  else if (admgr.demo) status = `<span class="ag-pill" title="실제 연동 후에는 이 자리에 내 광고계정이 나와요">데모 데이터</span>`;
  else if (!own && admgr.data) {
    const m = admgr.data._meta || {}, u = admgr.usage || {};
    const until = m.cooldown_until || u.cooldown_until;
    const pct = u.usage_pct != null ? u.usage_pct : m.usage_pct;
    const range = admgr.data.range ? admgr.data.range.start + ' ~ ' + admgr.data.range.end : '';
    status = until
      ? `<span class="ag-pill warn" title="Meta 조회 한도 대기 중 — ${admgrKstLabel(until)} 이후 자동 재시도 · 마지막으로 받은 데이터를 보여주고 있어요${u.cooldown_error ? '\n원인: ' + esc(u.cooldown_error) : ''}"><span class="dot"></span>한도 대기 · ${admgrKstLabel(until)}까지</span>`
      : `<span class="ag-pill ok" title="${esc(range)} 기준 · ${m.sync_at ? '서버가 5분마다 Meta에서 받아 저장해 두고, 화면은 저장된 것만 읽어요 (새로고침해도 Meta 호출이 늘지 않아요)' : '서버 5분 캐시'}${pct != null ? ' · Meta 사용량 ' + Math.round(pct) + '%' : ''}"><span class="dot"></span><span class="ag-hide-m">${m.sync_at ? '자동 수집' : '캐시'} · </span>${admgrAgo(admgr.data.fetched_at)}</span>`;
    if (admgr.data.truncated) status += `<span class="ag-pill warn" title="500개 한도로 일부가 잘렸어요">일부 잘림</span>`;
  }
  const canWrite = !own && !admgr.demo && !!w.st && dnrbCan('budget');
  const nd = canWrite ? admgrDraftTargets().length : 0;
  /* 폰 전용 상태를 body 클래스로 — .mnav는 #sec-admgr 밖이라 CSS로 여기서만 훅을 걸 수 있다 (2026-09-18) */
  document.body.classList.toggle('admgr-selecting', admgr.mSelect && admgrMobile());
  document.body.classList.toggle('admgr-pending', admgrMobile() && !admgr.mSelect && nd > 0);
  const toolbar = `<div class="ag-bar">
      <b class="ag-mtitle">${admgr.solo === 'test' ? '테스트 소재' : admgr.solo === 'best' ? '베스트소재' : '광고관리자'}</b>
      ${status}
      <span style="flex:1;"></span>
      ${nd ? `<button class="btn-analyze ag-btn ag-btn-publish" style="background:#0a7c3f;" onclick="admgrPublishDrafts()" title="임시 저장해둔 예산·켜기/끄기를 한 번에 Meta에 게시"><i class="fa-solid fa-paper-plane"></i> 게시 ${nd}</button>` : ''}
      ${cfg && !admgr.demo ? `<button class="btn-analyze ag-btn" onclick="admgrRefresh()" ${busy ? 'disabled' : ''} title="${own ? '서버에서 다시 불러오기' : 'Meta에서 다시 불러오기'}"><i class="fa-solid ${busy ? 'fa-spinner fa-spin' : 'fa-rotate'}"></i><span class="ag-hide-m"> ${busy ? '불러오는 중' : '새로고침'}</span></button>` : ''}
      ${!cfg || admgr.demo ? `<button class="btn-sample ag-btn" onclick="admgrDemo()"><i class="fa-solid fa-wand-magic-sparkles"></i> 데모 데이터로 보기</button>` : ''}
      <button class="btn-ghost ag-btn ag-icon-m ${admgr.mSearch || admgr.q ? 'on' : ''}" onclick="admgrSearchToggle()" aria-label="검색"><i class="fa-solid fa-magnifying-glass"></i></button>
      <button class="btn-ghost ag-btn ag-more" onclick="admgrMoreMenu(event)" title="더 보기 — PIN · 열 · 임시 저장 · 예약 목록"><i class="fa-solid fa-ellipsis"></i></button>
    </div>`;
  const filters = `<div class="ag-filters ${admgr.mSearch || admgr.q ? 'm-open' : ''}">
      ${own ? '' : `<span class="ag-seg">${Object.entries(ADMGR_PRESETS).map(([k, t]) => `<button class="${admgr.preset === k ? 'on' : ''}" onclick="admgrSetPreset('${k}')">${t.replace('최근 ', '')}</button>`).join('')}<button class="${admgr.preset === 'custom' ? 'on' : ''}" onclick="admgrRangeModal()" title="기간 직접 지정"><i class="fa-regular fa-calendar"></i>${admgr.preset === 'custom' && admgr.customRange ? ` ${esc(admgr.customRange.since.slice(5))}~${esc(admgr.customRange.until.slice(5))}` : ' 직접'}</button></span>
      <label class="ag-check" title="켜져 있는 것만 표시"><input type="checkbox" ${admgr.activeOnly ? 'checked' : ''} onchange="admgrToggleActive()" /> 활성만</label>${admgr.view === 'set' && !ACCT ? admgrMakerBtn('ag-hide-m') : ''}`}
      <span class="ag-search"><i class="fa-solid fa-magnifying-glass"></i><input class="inp" id="admgr-q" placeholder="${own ? '세트명·소재명 검색' : '이름 검색'}" value="${esc(admgr.q)}" oninput="admgrSearch(this.value)" /></span>
      <span style="flex:1;"></span>
      ${!own ? `<button class="btn-ghost ag-btn ag-hide-m" onclick="admgrColsMenu(event)" title="표시할 열 선택 · 드래그로 순서 변경 (기본은 핵심 열만, 나머지는 행 끝 ∨로 펼치기)"><i class="fa-solid fa-table-columns"></i> 열</button>` : ''}
    </div>`;
  const controls = toolbar + filters;
  const banner = ACCT ? admgrAcctNote() : typeof admgrAlertPanel === 'function' ? admgrAlertPanel() : '';   // 알림판 (admgr-alerts.js) — 켜진 일예산 합계·상한·검사 항목
  if (admgr.data && !admgr.demo && !ACCT && typeof admgrAlertCfgEnsure === 'function') setTimeout(() => admgrAlertCfgEnsure(), 0);

  /* 탭 (건수 포함 — 조회 전이면 숫자 생략) */
  const R = admgrRows();
  const setsInSel = admgr.selCamps.size ? R.sets.filter(s => admgr.selCamps.has(s._campId)) : R.sets;
  const adsInSel = admgr.selSets.size ? R.ads.filter(a => admgr.selSets.has(a._setId))
    : admgr.selCamps.size ? R.ads.filter(a => admgr.selCamps.has(a._campId)) : R.ads;
  const t = admgr.test;
  const testCount = t.loaded ? ((t.data || {}).ads || []).filter(a => !(t.state.get(a.id) || {}).hidden).length : null;
  const tabDefs = [
    ['camp', '캠페인', admgr.data ? admgrVisible(R.camps).length : null],
    ['set', '광고세트', admgr.data ? admgrVisible(setsInSel).length : null],
    ['ad', '광고', admgr.data ? admgrVisible(adsInSel).length : null],
    ['test', '테스트 소재', testCount],
    ['offad', 'OFF 광고', admgr.offad.loaded ? admgr.offad.data.count : null],
    ['best', '베스트', admgr.best.loaded ? (admgr.best.rows || []).length : null],
    ['board', '상품 보드', null],
  ];
  if (ACCT) tabDefs.length = 3;   // 일본 1단계: 캠페인·광고세트·광고만 (테스트·OFF·베스트·상품 보드는 국내 DB 기록을 쓰는 탭)
  /* 밑줄형 탭 스트립 (캠페인 / 광고세트 / 광고 | 테스트 소재 / OFF / 베스트) — 선택 표시줄은 하단 동작 바로 이동 (2026-09-14) */
  const perLabel = admgr.preset === 'custom' && admgr.customRange ? `${admgr.customRange.since.slice(5)}~${admgr.customRange.until.slice(5)}` : (ADMGR_PRESETS[admgr.preset] || '오늘');
  const periodBtn = own ? '' : `<button class="ag-period" onclick="admgrPeriodMenu(event)" aria-label="기간"><span>${esc(perLabel)}</span><i class="fa-solid fa-chevron-down"></i></button>`;
  const tabs = `<div class="ag-tabrow">${periodBtn}<div class="mtabs">${tabDefs.map(([k, label, n], i) =>
    `${i === 3 ? '<span class="mtab-sep"></span>' : ''}<button class="mtab ${admgr.view === k ? 'on' : ''} ${i >= 3 ? 'mtab-x' : ''}" onclick="admgrSetView('${k}')">${label}${n == null ? '' : ` <span class="n">${n}</span>`}</button>`).join('')}</div></div>`;

  let main;
  if (admgr.view === 'test') main = renderAdmgrTest();
  else if (admgr.view === 'offad') main = renderAdmgrOff();
  else if (admgr.view === 'best') main = renderAdmgrBest();
  else if (admgr.view === 'board') main = renderAdmgrBoard();
  else main = renderAdmgrHier(R, setsInSel, adsInSel, cfg);

  /* 검색창에 커서가 있을 때(타이핑 중)는 컨트롤 바를 그대로 두고 그 아래만 다시 그린다 — 입력칸까지 새로 만들면 폰에서 키보드가
     닫혔다 열리며 화면이 깜빡이고 한글 조합이 끊겼다 (2026-09-13 사용자 제보) */
  /* 임시 저장 게시 대기 바 (C, 폰 전용) — 선택 모드 중엔 하단이 선택 패널 차지라 숨김 */
  const pubBar = (admgrMobile() && !admgr.mSelect && nd > 0)
    ? `<div class="ag-pubbar"><div><b>임시 저장 ${nd}개</b><small>Meta엔 아직 반영 전</small></div><button onclick="admgrPublishDrafts()">게시</button></div>` : '';
  const rest = (admgr.solo ? '' : tabs) + main + pubBar;
  if (hadFocus && $('admgr-rest') && $('admgr-banner')) { $('admgr-banner').innerHTML = banner; $('admgr-rest').innerHTML = rest; }
  else body.innerHTML = `<div id="admgr-banner">${banner}</div>${controls}<div id="admgr-rest">${rest}</div>`;
  if (['camp', 'set', 'ad'].includes(admgr.view)) admgrColsApply();   // 열 표시/순서 (Meta의 '열' 메뉴) — 너비 적용보다 먼저
  admgrColResize();   // 표를 새로 그릴 때마다 핸들 재부착 + 저장된 너비 재적용 (원본 규칙)
  /* 스크롤 복원은 열 숨김·너비 적용 뒤에 — 그 전엔 줄 높이가 달라서 위치가 잘리거나 다른 줄을 가리켰다 (2026-12-13 줄 클릭 시 화면 이동 제보) */
  if (sc) { const w = body.querySelector('.table-wrap'); if (w) { w.scrollTop = sc.t; w.scrollLeft = sc.l; } }
  window.scrollTo(0, pageY);
}

/* ═══ 계층 3탭 (1단계) ═══ */
function renderAdmgrHier(R, setsInSel, adsInSel, cfg) {
  if (!admgr.data) {
    return `<div class="empty-state"><div class="es-icon"><i class="fa-brands fa-meta"></i></div>
      <p>${admgr.loading ? '불러오는 중…' : ACCT && admgr.acctErr ? esc(admgr.acctErr) : cfg
        ? '<b>새로고침</b>을 누르면 캠페인 → 광고세트 → 광고 현황이 나옵니다.'
        : '연동 전이라면 <b>데모 데이터로 보기</b>로 화면을 먼저 구경해 보세요.'}</p></div>`;
  }
  const isCamp = admgr.view === 'camp', isSet = admgr.view === 'set';
  const VIEW_LABEL = isCamp ? '캠페인' : isSet ? '광고세트' : '광고';
  let vis = isCamp ? admgrVisible(R.camps) : isSet ? admgrVisible(setsInSel) : admgrVisible(adsInSel);
  /* 만든 사람 거르기 (2026-09-20): 광고세트 탭 — 평소엔 아무 표시 없고, '만든 사람 ▾'로 골랐을 때만 그 사람 세트 + 알림 한 줄 */
  let mkBan = '';
  if (isSet && admgr.mk.filter !== 'all') { vis = vis.filter(r => admgrMakerPass(null, r.id, r.name)); mkBan = admgrMakerBanner(vis, true); }
  /* 역할 보기 (2026-10-26 사용자 승인): 전체 · 테스트 · 운영 · CBO — 세 탭 공통 필터, 버튼에 그 역할의 개수·예산·지출(10/28부터, 구매 뺌). 캠페인 탭은 CBO/세트 예산 둘만 */
  /* 2026-10-28 사용자 요청: 칩 = 개수 · 예산(켜진 일예산 합) · 지출(선택 기간) — 구매 건수는 뺌. 예산은 알림판 '켜진 일예산'(admgrBudgetTotal)과 같은 셈:
     켜진 캠페인 안 켜진 세트 예산 + 켜진 CBO 캠페인 예산(한 번만). 광고 탭은 광고가 속한 세트로 센다 */
  const wan = v => v >= 1e4 ? (Math.round(v / 1000) / 10).toLocaleString() + '만' : comma(Math.round(v));
  const campById = new Map(R.camps.map(c => [c.id, c])), setById = new Map(R.sets.map(x => [x.id, x]));
  const roleBudget = L => { const seen = new Set(); let b = 0;
    const camp = c => { if (!c || c.status !== 'ACTIVE' || seen.has('c' + c.id)) return; seen.add('c' + c.id); if (c.budget > 0) b += c.budget; else for (const x of (c.adsets || [])) if (x.status === 'ACTIVE') b += x.budget || 0; };
    const set = x => { if (!x) return; const c = campById.get(x._campId); if (!c || c.status !== 'ACTIVE' || x.status !== 'ACTIVE') return; if (x._cbo) return camp(c); if (seen.has('s' + x.id)) return; seen.add('s' + x.id); b += x.budget || 0; };
    for (const r of L) { if (r.adsets) camp(r); else if (r._setId) set(setById.get(r._setId)); else set(r); }
    return b; };
  const roleSum = L => { const sp = L.reduce((t, r) => t + (r.spend || 0), 0); return `예산 ${wan(roleBudget(L))} · 지출 ${wan(sp)}`; };
  const ROLES = isCamp ? [['all', '전체'], ['ops', '세트 예산'], ['cbo', 'CBO']] : [['all', '전체'], ['test', '테스트'], ['ops', '운영'], ['cbo', 'CBO']];
  const roleCur = isCamp && admgr.role === 'test' ? 'ops' : admgr.role;
  const roleRow = `<div class="filter-tabs ag-role" style="margin-bottom:10px;"><span class="ag-lbl">역할</span>${ROLES.map(([k, l]) => { const L = vis.filter(r => admgrRolePass(r, k)); return `<button class="filter-tab ${roleCur === k ? 'active' : ''}" onclick="admgrRoleSet('${k}')" title="${k === 'test' ? '테스트 캠페인 안 _test 세트' : k === 'ops' ? (isCamp ? '캠페인 예산이 없는 캠페인' : '테스트 캠페인 안 test 없는 세트') : k === 'cbo' ? '캠페인 예산이 있는 캠페인 (리타겟팅 포함)' : '모든 역할'} · 예산 = 켜진 세트·CBO 일예산 합, 지출 = 선택한 기간에 쓴 금액">${l} <small class="ag-muted">${L.length}${admgrMobile() ? '' : ' · ' + roleSum(L)}</small></button>`; }).join('')}</div>`;
  if (admgr.role !== 'all') vis = vis.filter(r => admgrRolePass(r, admgr.role));

  /* '최근 변경' 열(오늘·캠페인/세트 탭) · '판정' 열 표시 여부 (원본 규칙) — '23:45 세팅' 열은 2026-10-29에 뺌 */
  const bb = admgr.budget;
  const showChg = admgrJudgeView() && (isCamp || isSet) && !admgr.demo && !ACCT;   // 일본 1단계: 오늘 예산 변경·오늘 할 일(판정)은 아직 없음 — 규칙 숫자를 일본 기준으로 정한 뒤
  const showJudge = isSet && admgrJudgeView() && !admgr.demo && !ACCT;   // '판정' 열 — 광고세트 탭 + 오늘
  /* 오늘 할 일 줄 (2026-10-26 사용자 승인: 역할·오늘 예산·판정 세 줄 → 역할 + 할 일 두 줄). 역할마다 칩이 다르다.
     운영: 마감 100%↑·구매 0 / 증액 검토 3+ / 빠른 증액 / 오늘 예산 바뀜 (곧 도달·감액 후 반등은 2026-10-29에 뺌 — 하루 숫자로 깎지 않음) · 테스트: 승격 후보 / 마감 100%↑·구매 0 · CBO: 광고 탭으로 넘겨 지출 0 · 전체·캠페인 탭: 오늘 예산 바뀜
     없앤 칩: 운영중(=역할 운영) · 테스트중(=역할 테스트) · 감액 ÷10 구매 0(옛 기준 — 마감 100%↑로 대체) · 마감 50%↑(예상 마감 열의 노랑으로) · 오늘 예산 줄 4개와 미변경(→ 오늘 예산 바뀜 하나) · CBO 독식 칩·광고 지출 % (10/28) */
  const changedOf = r => !!bb.byObj && (bb.byObj.get(r.id) || []).length > 0;
  const todo = [];   // [key, label, predicate, onclick(선택)]
  if (showJudge) {
    if (!admgr.products && !admgr.productsLoading && admgrCfg()) admgrLoadProducts();
    const promo = typeof admgrPromoCands === 'function' ? new Set(admgrPromoCands().ads.map(x => x.s.id)) : new Set();   // 승격 후보(7일 구매 30↑ 등) — 테스트 캠페인 세트라 운영·테스트 둘 다
    if (admgr.role === 'test') {
      todo.push(['promo', '<span class="ag-dot green"></span>승격 후보', r => promo.has(r.id)]);
    } else if (admgr.role === 'all') { /* 전체는 표 그대로 — 아래 '오늘 예산 바뀜'만 */ }
    else if (admgr.role === 'cbo') {
      const cboAds = R.ads.filter(x => x._cbo && x.status === 'ACTIVE');
      const zero = cboAds.filter(x => !(x.spend > 0)).length;   // 독식(광고 하나 60%↑) 칩은 2026-10-28 사용자 요청으로 뺌
      todo.push(['zero', `지출 0 광고 ${zero} <small class="ag-muted">광고 탭 →</small>`, null, "admgrAdFilter('zero')"]);
    } else {
      admgrFastEnsure();
      if (admgr.fast.days) {
        if (vis.some(r => admgrFastRevertOf(r))) todo.push(['fastback', '<span class="ag-dot amber"></span>증액 되돌리기 <small class="ag-muted">올린 뒤 이틀 ROAS 550%↓</small>', r => !!admgrFastRevertOf(r), 'admgrFastModal()']);
      }
      if (admgrKstHour() < ADMGR_TODAY_UP.to) todo.push(['todayup', '<span class="ag-dot green"></span>당일 증액 <small class="ag-muted">오늘 구매 기준 건수↑(11시부터) · 7일 450%↑(표본 모자라면 오늘까지) · 승격 후보 포함 · 소액은 7일 5건↑·900%↑ · 3일 매일 900%↑는 쉼 없이 매일 — 이 둘은 아침부터</small>', r => !!admgrTodayUpOf(r), 'admgrFastModal()']);   // 17시까지 — 11시 전엔 소액·연속 우수만 (2026-11-23)
      if (promo.size) todo.push(['promo', '<span class="ag-dot green"></span>승격 후보 <small class="ag-muted">CBO로</small>', r => promo.has(r.id)]);
    }
  }
  if (admgr.view === 'ad' && admgr.role === 'cbo') todo.push(['zero', '지출 0 광고', x => x.status === 'ACTIVE' && !(x.spend > 0)]);
  if (showChg && bb.byObj && admgr.role !== 'cbo') todo.push(['chg', '<i class="fa-solid fa-pen" style="font-size:.7em;margin-right:5px;"></i>오늘 예산 바뀜', changedOf]);
  if (admgr.judgeFilter !== 'all' && !todo.some(t => t[0] === admgr.judgeFilter)) admgr.judgeFilter = 'all';   // 역할·탭을 바꿔 그 칩이 없으면 전체로
  let judgeChips = '';
  if (todo.length) {
    /* 칩에는 이름·개수만 — 규칙 설명(<small class="ag-muted">)은 마우스를 올리면 (2026-11-19 사용자 요청: '당일 증액' 설명이 칩 하나로 화면 폭을 다 썼다) */
    const tipRe = /\s*<small class="ag-muted">([\s\S]*?)<\/small>/;
    const chip = (k, label, n, fn) => { const tip = (label.match(tipRe) || [])[1];
      return `<button class="filter-tab ${admgr.judgeFilter === k ? 'active' : ''}"${tip ? ` title="${esc(tip)}"` : ''} onclick="${fn || `admgrJudgeSet('${k}')`}">${label.replace(tipRe, '')}${n == null ? '' : ' ' + n}</button>`; };
    judgeChips = `<div class="filter-tabs ag-judge" style="margin-bottom:12px;">
      <span class="ag-lbl">오늘 할 일</span>
      ${chip('all', '전체', vis.length)}${todo.map(([k, l, p, fn]) => chip(k, l, p ? vis.filter(p).length : null, fn)).join('')}
      <span style="flex:1;"></span>
      ${showJudge && admgr.productsLoading ? '<span style="font-size:.72rem;color:#9ca3af;">카페24 상품 가격 불러오는 중…</span>' : ''}
    </div>`;
    const t = todo.find(x => x[0] === admgr.judgeFilter);
    if (t && t[2]) vis = vis.filter(t[2]);
  }
  admgr._dispIds = vis.map(r => r.id);   // 헤더 전체선택용 (검색·활성만·판정 필터 반영된 표시 행)
  /* 요약 타일 (표시분 기준) */
  const tot = { spend: 0, purchases: 0, value: 0, clicks: 0, purchases_7d: 0, value_7d: 0, h7: { spend: 0, purchases: 0, value: 0 }, h3: { spend: 0, purchases: 0, value: 0 } };   // 합계 줄의 클릭7일 열은 직접 누적 (admgrP7/V7 폴백이 tot엔 안 맞음)
  for (const r of vis) { tot.spend += r.spend || 0; tot.purchases += r.purchases || 0; tot.value += r.value || 0; tot.clicks += r.clicks || 0; tot.purchases_7d += admgrP7(r); tot.value_7d += admgrV7(r) || 0; for (const k of ['h7', 'h3']) { const w = admgrHistOf(r, k); if (w) { tot[k].spend += w.spend || 0; tot[k].purchases += w.purchases || 0; tot[k].value += w.value || 0; } } }
  const sumRoas = tot.spend ? tot.value / tot.spend : 0;
  /* 폰 요약줄 = 정렬 머리글 (2026-09-20 사용자 요청): 지출·구매·ROAS를 누르면 큰 순 ▼ → 작은 순 ▲ → 해제. 카드의 숫자 3개와 같은 순서라 표 머리글처럼 읽힌다. 펼치기는 오른쪽 ∨ */
  const sortBtn = (key, label, val, color) => { const so = admgr.sort.length === 1 && admgr.sort[0].key === key ? admgr.sort[0].dir : 0;
    return `<button class="ag-sumk ${so ? 'on' : ''}" onclick="admgrSortM('${key}')" aria-label="${label} 순 정렬">${label}<em>${so === -1 ? '▼' : so === 1 ? '▲' : '<i class="fa-solid fa-sort"></i>'}</em> <b${color ? ` style="color:${color};"` : ''}>${val}</b></button>`; };
  const sumLine = !admgrMobile() ? '' : `<div class="ag-sum">
    ${sortBtn('spend', '지출', tot.spend >= 1e6 ? (tot.spend / 1e4).toFixed(1) + '만' + curUnit() : won(tot.spend))}${sortBtn('purch', '구매', comma(tot.purchases))}${sortBtn('roas', 'ROAS', tot.spend ? sumRoas.toFixed(2) : '—', !tot.spend ? '#9ca3af' : sumRoas < 1 ? '#dc2626' : sumRoas >= 3 ? '#15803d' : '')}
    <button class="ag-sumx" onclick="admgr.sumOpen=!admgr.sumOpen;renderAdmgr(true)" aria-expanded="${admgr.sumOpen ? 'true' : 'false'}" aria-label="요약 펼치기"><i class="fa-solid fa-chevron-${admgr.sumOpen ? 'up' : 'down'}"></i></button></div>`;   // 폰 상단 압축 (2026-09-18) — 6칸은 펼쳤을 때만
  const tiles = !admgrMobile() ? '' : sumLine + (!admgr.sumOpen ? '' : `<div class="kpi-grid" style="grid-template-columns:repeat(auto-fit,minmax(140px,1fr));margin-bottom:14px;">
    ${admgrTile('지출 (표시분)', won(tot.spend))}${admgrTile('구매', comma(tot.purchases))}
    ${admgrTile('구매당 비용', admgrCpa(tot))}${admgrTile('구매 전환값', won(tot.value))}
    ${admgrTile('ROAS', tot.spend ? (tot.value / tot.spend).toFixed(2) : '—')}${admgrTile('표시 중 ' + VIEW_LABEL, vis.length + '개')}
  </div>`);
  const cpcTd = r => r.clicks ? won(r.spend / r.clicks) : '—';
  const totalRow = (lead, extraCols) => `<tfoot><tr>
    <td colspan="${lead}" style="text-align:left;">${vis.length}개 ${VIEW_LABEL}의 결과</td>
    ${extraCols}
    <td>${won(tot.spend)}</td>${isCamp || isSet ? '' : `<td class="m-hide">${comma(tot.clicks)}</td>`}<td>${comma(tot.purchases)}</td><td>${admgrHistCell(tot.h7, 7)}</td><td>${admgrHistCell(tot.h3, 3)}</td>
    <td class="m-hide">${admgrCpa(tot)}</td><td class="m-hide">${won(tot.value)}</td><td>${admgrRoasTd(tot)}</td><td>${comma(tot.purchases_7d)}</td><td>${admgrRoas1Td(tot)}</td><td class="m-hide">${cpcTd(tot)}</td><td class="xp"></td>
  </tr></tfoot>`;
  /* 행 끝 ∨ — 기본 숨김 열(구매당 비용·전환값·클릭·CPC·최근 변경·게재)을 상세 행으로 (2026-09-14 리디자인: 기본 열 6개) */
  const chev = `<button class="ag-chev" onclick="event.stopPropagation();admgrRowToggle(this)" title="자세히"><i class="fa-solid fa-chevron-down"></i></button>`;
  const detail = r => `<tr class="ag-detail"><td colspan="99"><div class="ag-detail-grid">
      <span><i>구매당 비용</i>${admgrCpa(r)}</span><span><i>전환값</i>${admgrMoney(r.value)}</span><span><i>클릭</i>${comma(r.clicks || 0)}</span><span><i>CPC</i>${cpcTd(r)}</span>
      ${showChg ? `<span><i>최근 변경</i>${admgrChgCell(r)}</span>` : ''}${r.budget_life ? `<span><i>총예산</i>${won(r.budget_life)}</span>` : ''}</div></td></tr>`;

  let table;
  if (!vis.length) {
    table = `<div class="empty-state" style="padding:36px;"><p>${ACCT && !(admgr.data.campaigns || []).length ? '일본 계정에 아직 캠페인이 없어요. Meta에서 광고를 만들면 여기에 나와요.' : '조건에 맞는 행이 없어요.'}</p></div>`;
  } else if (admgrMobile()) {
    table = '';   // 폰은 카드만 보인다(CSS로 표 숨김) — 보이지 않는 표까지 만들어 파싱하던 것 (2026-10-26 점검). 창 크기 바뀌면 resize가 다시 그린다
  } else if (isCamp || isSet) {
    table = `<div class="table-wrap"><table>
      <thead><tr><th class="cb"><input type="checkbox" ${vis.length && vis.every(r => (isCamp ? admgr.selCamps : admgr.selSets).has(r.id)) ? 'checked' : ''} onclick="admgrSelAllDisp()" title="표시된 ${VIEW_LABEL} 전체 선택/해제" /></th><th class="l tg" title="켜기/끄기 — 클릭하면 임시 저장, 상단 '게시'로 반영">켜짐</th>${admgrTh('name', VIEW_LABEL, 'l')}${admgrTh('budget', '예산', 'm-hide')}${showChg ? '<th class="l m-hide" title="오늘 예산 변경 (Meta 활동 로그)">최근 변경</th>' : ''}
        ${admgrTh('spend', '지출')}${admgrTh('purch', '구매')}${admgrTh('p7d', '7일', '', '어제까지 최근 7일 — 구매 · 구매당 비용 · 지출 · ROAS (기본값: 클릭 7일 + 조회 1일) · 위에서 고른 기간과 무관 · 클릭하면 구매 순 정렬')}${admgrTh('p3d', '3일', '', '어제까지 최근 3일 — 구매 · 구매당 비용 · 지출 · ROAS (기본값: 클릭 7일 + 조회 1일) · 위에서 고른 기간과 무관 · 클릭하면 구매 순 정렬')}${admgrTh('cpa', '구매당 비용', 'm-hide')}${admgrTh('value', '전환값', 'm-hide')}${admgrTh('roas', 'ROAS')}${admgrTh('purch1', '구매(클릭7일)')}${admgrTh('roas1', 'ROAS(클릭7일)')}${admgrTh('cpc', 'CPC', 'm-hide')}<th class="xp"></th></tr></thead>
      <tbody>${vis.map(r => `
        <tr class="ag-row ${(isCamp ? admgr.selCamps : admgr.selSets).has(r.id) ? 'sel' : ''}" onclick="admgrRowClick(event,'${isCamp ? 'camp' : 'set'}','${r.id}')" onmousedown="if(event.shiftKey)event.preventDefault()" title="행을 클릭하면 선택/해제 · Shift+클릭하면 직전에 고른 줄부터 여기까지 한 번에">
          <td class="cb"><input type="checkbox" ${(isCamp ? admgr.selCamps : admgr.selSets).has(r.id) ? 'checked' : ''}
               onclick="event.stopPropagation();${isCamp ? 'admgrToggleCamp' : 'admgrToggleSet'}('${r.id}',event)" title="Shift+클릭하면 직전에 고른 줄부터 여기까지 한 번에" /></td>
          <td class="l tg">${admgrOnOff(r, isCamp ? 'campaign' : 'adset')}</td>
          <td class="name-cell" title="${esc(r.name || '')}${!isCamp ? ' · ' + esc(r._campName || '') : ''}">
            <b>${esc(admgrBase(r.name))}</b>${admgrViewBadge(r)}${admgrFastBadge(r)}${admgrMarkBadges(r.name)}<button class="btn-ghost row-act"
              onclick="admgrDrill('${isCamp ? 'camp' : 'set'}','${r.id}')">${isCamp ? '세트 보기' : '광고 보기'} →</button>
            <div class="ag-sub">${admgrStBadge(r.status)}${!isCamp && r._campName ? ` · ${esc(r._campName)}` : ''}</div></td>
          <td class="m-hide">${admgrBudgetCell(r, isCamp ? 'campaign' : 'adset')}</td>
          ${showChg ? `<td class="l m-hide">${admgrChgCell(r)}</td>` : ''}
          <td>${admgrMoney(r.spend)}</td>
          <td>${comma(r.purchases || 0)}</td>
          <td>${admgrHistTd(r, 'h7')}</td><td>${admgrHistTd(r, 'h3')}</td>
          <td class="m-hide">${admgrCpa(r)}</td>
          <td class="m-hide">${admgrMoney(r.value)}</td>
          <td>${admgrRoasTd(r)}</td>
          <td>${comma(admgrP7(r))}</td>
          <td>${admgrRoas1Td(r)}</td>
          <td class="m-hide">${cpcTd(r)}</td>
          <td class="xp">${chev}</td>
        </tr>${detail(r)}`).join('')}</tbody>
      ${totalRow(3, `<td class="m-hide">—</td>${showChg ? '<td class="m-hide">—</td>' : ''}`)}
    </table></div>`;
  } else {
    table = `<div class="table-wrap"><table>
      <thead><tr><th class="cb"><input type="checkbox" ${vis.length && vis.every(r => admgr.selAds.has(r.id)) ? 'checked' : ''} onclick="event.stopPropagation();admgrSelAllDisp()" title="표시된 광고 전체 선택/해제" /></th><th class="l tg" title="켜기/끄기 — 클릭하면 임시 저장, 상단 '게시'로 반영">켜짐</th>${admgrTh('name', '광고', 'l')}${admgrTh('spend', '지출')}${admgrTh('clicks', '클릭', 'm-hide')}
        ${admgrTh('purch', '구매')}${admgrTh('p7d', '7일', '', '어제까지 최근 7일 — 구매 · 구매당 비용 · 지출 · ROAS (기본값: 클릭 7일 + 조회 1일) · 위에서 고른 기간과 무관 · 클릭하면 구매 순 정렬')}${admgrTh('p3d', '3일', '', '어제까지 최근 3일 — 구매 · 구매당 비용 · 지출 · ROAS (기본값: 클릭 7일 + 조회 1일) · 위에서 고른 기간과 무관 · 클릭하면 구매 순 정렬')}${admgrTh('cpa', '구매당 비용', 'm-hide')}${admgrTh('value', '전환값', 'm-hide')}${admgrTh('roas', 'ROAS')}${admgrTh('purch1', '구매(클릭7일)')}${admgrTh('roas1', 'ROAS(클릭7일)')}${admgrTh('cpc', 'CPC', 'm-hide')}<th class="xp"></th></tr></thead>
      <tbody>${vis.map(r => `
        <tr onclick="showMetaPreview('${r.id}')" style="cursor:pointer;" title="클릭 → 소재 미리보기" class="${admgr.selAds.has(r.id) ? 'sel' : ''}">
          <td class="cb" onclick="event.stopPropagation()"><input type="checkbox" ${admgr.selAds.has(r.id) ? 'checked' : ''} onclick="admgrToggleAd('${r.id}',event)" title="복사할 광고 선택 · Shift+클릭하면 직전에 고른 줄부터 여기까지 한 번에" /></td>
          <td class="l tg" onclick="event.stopPropagation()">${admgrOnOff(r, 'ad')}</td>
          <td class="name-cell" title="${esc(r.name || '')} · ${esc(r._setName || '')}">
            <b>${esc(r.name || '(이름 없음)')}</b>${admgrViewBadge(r)}<div class="ag-sub">${admgrStBadge(r.status)}${r._setName ? ` · ${esc(admgrBase(r._setName))}` : ''}${admgrMarkBadges(r._setName)}</div></td>
          <td>${admgrMoney(r.spend)}</td>
          <td class="m-hide">${comma(r.clicks || 0)}</td>
          <td>${comma(r.purchases || 0)}</td>
          <td>${admgrHistTd(r, 'h7')}</td><td>${admgrHistTd(r, 'h3')}</td>
          <td class="m-hide">${admgrCpa(r)}</td>
          <td class="m-hide">${admgrMoney(r.value)}</td>
          <td>${admgrRoasTd(r)}</td>
          <td>${comma(admgrP7(r))}</td>
          <td>${admgrRoas1Td(r)}</td>
          <td class="m-hide">${cpcTd(r)}</td>
          <td class="xp" onclick="event.stopPropagation()">${chev}</td>
        </tr>${detail(r)}`).join('')}</tbody>
      ${totalRow(3, '')}
    </table></div>`;
  }
  /* 폰(≤768px): 표 대신 카드 (같은 vis 행·같은 셀 렌더러 재사용 — 표는 CSS로 숨김) */
  let cards = '';
  if (admgrMobile() && vis.length && (isCamp || isSet || admgr.view === 'ad')) {
    const level = isCamp ? 'campaign' : isSet ? 'adset' : 'ad';
    const roas = r => r.spend ? (r.value / r.spend).toFixed(2) : '—';
    const r7cell = r => { const w = admgrHistOf(r, 'h7'), v = w && w.spend ? (w.value || 0) / w.spend : null;   // 카드 앞면 7일 ROAS — 판정 기준이라 펼치지 않아도 보이게 (오늘 클릭7일 ROAS는 펼친 안으로 · 2026-11-13). 색은 7일 칸과 같은 판정선(550%↑ 초록 · 450% 미만 빨강)
      return `<span class="mc-kv"><i>7일</i><b style="color:${v == null ? '#9ca3af' : v >= ADMGR_ROAS.keep ? '#15803d' : v < ADMGR_ROAS.off ? '#dc2626' : '#1c1e21'};">${!w ? '…' : v == null ? '—' : Math.round(v * 100).toLocaleString() + '%'}</b></span>`; };
    const roasColor = r => !r.spend ? '#9ca3af' : r.value / r.spend < 1 ? '#dc2626' : '#1c1e21';
    const sel = isCamp ? admgr.selCamps : isSet ? admgr.selSets : admgr.selAds;
    const kind = isCamp ? 'camp' : isSet ? 'set' : 'ad';
    const canBudget = !!(admgr.write.st && admgr.write.st.allowed) && !admgr.demo && dnrbCan('budget');
    /* 폰 카드 2단계 (2026-09-18): 1줄 상품명+토글 / 2줄 세트명 뒷부분·캠페인 표시 / 3줄 판정+지출·구매·ROAS / 4줄 예산+÷10·수정·펼치기. 나머지는 펼치기 안 */
    cards = `<div class="mcards ${admgr.mSelect ? 'msel' : ''}">${vis.map(r => {
      const base = admgrBase(r.name);
      const prod = isCamp ? base : admgrProductOf({ adset_name: base });
      const tail = !isCamp && base.startsWith(prod) ? base.slice(prod.length).replace(/^[\s_\-·]+/, '') : '';
      const parent = isCamp ? '' : isSet ? (r._campName || '') : (r._setName || '');
      const mg = isSet && !ACCT ? admgrMarginOf(r) : null;   // 마진 줄(직접 입력 연필) — 판정 배지는 2026-11-02에 뺌
      const open = !!(admgr.mOpen && admgr.mOpen.has(r.id));
      const d = admgrDraft[r.id], dirty = d && d !== r.budget;
      const pend = admgr.write.pendingByObj && admgr.write.pendingByObj.get(r.id);
      const budget = r.budget > 0
        ? (dirty ? `<s>₩${comma(r.budget)}</s><b class="mc-bnum draft">₩${comma(d)}</b><span class="mc-dpill">임시 저장</span>` : `<b class="mc-bnum">${curSym()}${comma(r.budget)}</b><small>/일</small>`)
        : r.budget_life ? `<b class="mc-bnum">총 ${curSym()}${comma(r.budget_life)}</b>` : `<small>${isSet ? '캠페인 예산' : isCamp ? '세트별 예산' : ''}</small>`;
      const pen = `<button class="mc-ibtn" onclick="event.stopPropagation();admgrMarginEdit('${r.id}')" aria-label="마진 직접 입력"><i class="fa-solid fa-pen"></i></button>`;
      const more = `
        ${mg ? `<div class="row"><span>마진</span><span>${mg.m > 0 ? won(mg.m) : esc(mg.src ? mg.src.slice(0, 18) : '정보 없음')}${pen}</span></div>` : ''}
        ${admgr.view === 'ad' ? `<div class="row"><span>클릭</span><span>${comma(r.clicks || 0)}</span></div>` : ''}
        <div class="row"><span>7일 <small style="color:#9ca3af;">어제까지</small></span><span class="ag-hist-m">${admgrHistTd(r, 'h7')}</span></div>
        <div class="row"><span>3일 <small style="color:#9ca3af;">어제까지</small></span><span class="ag-hist-m">${admgrHistTd(r, 'h3')}</span></div>
        <div class="row"><span>구매당 비용</span><span>${admgrCpa(r)}</span></div>
        <div class="row"><span>ROAS <small style="color:#9ca3af;">클릭 7일 기준</small></span><span>${r.spend ? (admgrV7(r) / r.spend).toFixed(2) : '—'}</span></div>
        <div class="row"><span>전환값</span><span>${admgrMoney(r.value)}</span></div>
        <div class="row"><span>CPC</span><span>${cpcTd(r)}</span></div>
        ${showChg ? `<div class="row"><span>최근 변경</span><span>${admgrChgCell(r)}</span></div>` : ''}
        ${parent ? `<div class="row"><span>${isSet ? '캠페인' : '광고세트'}</span><span class="mc-par">${esc(admgrBase(parent))}</span></div>` : ''}
        ${pend ? `<div class="row"><span>23:45 예약</span><span style="color:#b45309;font-weight:700;">₩${comma(pend.new_budget)}</span></div>` : ''}
        <div class="mc-links">
          ${admgr.view !== 'ad' ? `<button onclick="event.stopPropagation();admgrDrill('${isCamp ? 'camp' : 'set'}','${r.id}')">${isCamp ? '세트 보기' : '광고 보기'}<i class="fa-solid fa-chevron-right"></i></button>` : ''}
          <button onclick="event.stopPropagation();admgrSelectEnter('${kind}','${r.id}')">선택 모드<i class="fa-regular fa-square-check"></i></button>
        </div>`;
      return `<div class="mcard ${sel.has(r.id) ? 'sel' : ''} ${open ? 'open' : ''}" data-id="${r.id}" onclick="admgrCardClick(event,'${kind}','${r.id}')" ontouchstart="admgrCardDown(event,'${kind}','${r.id}')" ontouchmove="admgrCardMove(event)" ontouchend="admgrCardCancel()" ontouchcancel="admgrCardCancel()">
        <div class="mc-top"><span class="mc-check">${sel.has(r.id) ? '<i class="fa-solid fa-check"></i>' : ''}</span><div class="mc-name"><b>${esc(prod)}</b></div>
          <div class="mc-tg" onclick="event.stopPropagation()">${admgrOnOff(r, level)}</div></div>
        ${tail || r.status !== 'ACTIVE' || admgrMarkBadges(r.name) || admgrViewDep(r) || admgrFastBadge(r) ? `<div class="mc-r2">${admgrViewBadge(r)}${admgrFastBadge(r)}${r.status !== 'ACTIVE' ? `<span class="mc-st">${admgrStBadge(r.status)}</span>` : ''}${tail ? `<span class="mc-tail">${esc(tail)}</span>` : ''}${admgrMarkBadges(r.name)}</div>` : ''}
        <div class="mc-r3"><span class="mc-kv"><i>지출</i><b>${admgrMoney(r.spend)}</b></span><span class="mc-kv"><i>구매</i><b>${comma(r.purchases || 0)}</b></span><span class="mc-kv"><i>ROAS</i><b style="color:${!r.spend ? '#9ca3af' : r.value / r.spend < 1 ? '#dc2626' : r.value / r.spend >= 3 ? '#15803d' : '#1c1e21'};">${roas(r)}</b></span>${r7cell(r)}</div>
        <div class="mc-foot">
          ${admgr.view === 'ad' ? '<div class="mc-budget"><small>탭하면 소재 미리보기</small></div>'
            : canBudget && r.budget > 0 ? `<button class="mc-budget" onclick="event.stopPropagation();admgrBudgetPop(event,'${r.id}','${level}')">${budget}</button>` : `<div class="mc-budget">${budget}</div>`}
          <div class="mc-btns">
            ${admgr.view !== 'ad' && canBudget && r.budget > 0 ? `<button class="mc-edit" onclick="event.stopPropagation();admgrBudgetPop(event,'${r.id}','${level}')"><i class="fa-solid fa-pen"></i>수정</button>` : ''}
            <button class="mc-exp ${open ? 'on' : ''}" onclick="event.stopPropagation();admgrCardOpen('${r.id}')" aria-label="자세히"><i class="fa-solid fa-chevron-${open ? 'up' : 'down'}"></i></button>
          </div>
        </div>
        <div class="mc-more" onclick="event.stopPropagation()">${more}</div>
      </div>`; }).join('')}</div>`;
  }
  /* 체크 선택 시 하단 동작 바 (상단 '선택: …' 표시줄 대체) */
  const nc = admgr.selCamps.size, ns = admgr.selSets.size, na = admgr.view === 'ad' ? admgr.selAds.size : 0;
  const actbar = (nc || ns || na) ? `<div class="ag-actbar">
      <b>${nc ? `캠페인 ${nc}` : ''}${nc && ns ? ' · ' : ''}${ns ? `세트 ${ns}` : ''}${na ? `광고 ${na}` : ''} 선택</b><span class="sep"></span>
      ${na && cfg && !admgr.demo && !ACCT ? `<button onclick="admgrCopyModal()" title="고른 광고의 소재를 다른 캠페인·광고세트에 복사 (꺼진 상태로 만들어요)"><i class="fa-regular fa-copy"></i> 광고 복사</button>` : ''}
      ${isCamp && nc ? `<button onclick="admgrSetView('set')">선택한 캠페인의 세트 보기 →</button>` : ''}
      ${isSet && ns ? `<button onclick="admgrSetView('ad')">선택한 세트의 광고 보기 →</button>` : ''}
      ${isSet && ns && cfg && !admgr.demo && !ACCT && admgrRows().sets.some(r => admgr.selSets.has(r.id) && admgrIsTest(r)) ? `<button onclick="admgrTestEndModal()" title="체크한 테스트중 세트의 이름 맨 뒤 _test를 세트·광고에서 지워 Meta에 저장 — 그다음부터 일반 판정에 들어가요"><i class="fa-solid fa-flag-checkered"></i> 테스트 종료</button>` : ''}
      ${isSet && ns && cfg && !admgr.demo && !ACCT ? `<button onclick="admgrMakerAssign(event)" title="대시보드 밖에서 올려 기록이 없는 세트에 만든 사람을 붙여요 — 화면에는 표시되지 않고 '만든 사람 ▾'로 거를 때만 쓰여요"><i class="fa-solid fa-user-pen"></i> 만든 사람 지정</button>` : ''}
      ${isSet && ns && cfg && !admgr.demo && !ACCT ? `<button onclick="admgrBestAdd()" title="체크한 광고세트의 소재를 베스트소재에 담기"><i class="fa-solid fa-star"></i> 베스트 담기</button>` : ''}
      <span style="flex:1;"></span><button class="ghost" onclick="admgrClearSel()">선택 해제 ✕</button></div>` : '';
  /* 폰 (2026-09-18): 검은 동작바 대신 — 선택 모드면 상단 선택바 + 하단 동작판, 아니면 상위 선택이 필터로 남았을 때 알림줄 */
  if (admgrMobile()) {
    let fnotice = '';
    if (!admgr.mSelect) {
      const nm = (list, set) => admgrBase((list.find(x => set.has(x.id)) || {}).name || '');
      if (isSet && admgr.selCamps.size) fnotice = admgrFNoticeHtml(nm(R.camps, admgr.selCamps), admgr.selCamps.size);
      else if (admgr.view === 'ad' && admgr.selSets.size) fnotice = admgrFNoticeHtml(nm(R.sets, admgr.selSets), admgr.selSets.size);
      else if (admgr.view === 'ad' && admgr.selCamps.size) fnotice = admgrFNoticeHtml(nm(R.camps, admgr.selCamps), admgr.selCamps.size);
    }
    const selTop = admgr.mSelect ? admgrSelBarHtml() : '', selPanel = admgr.mSelect ? admgrSelPanelHtml() : '';
    return selTop + roleRow + judgeChips + mkBan + fnotice + tiles + table + cards + selPanel;
  }
  return roleRow + judgeChips + mkBan + tiles + table + cards + actbar;
}
/* 행 여백 클릭 = 체크박스 토글 (2026-09-15 사용자 요청). 버튼·링크·입력칸·토글·연필 등 조작 요소 위 클릭은 제외 */
/* ═══ 광고 복사 (2026-09-16 사용자 요청) — 고른 광고를 다른 캠페인·광고세트에 꺼진 상태로 복사하고,
   원본 광고가 있는 세트 이름 뒤에 " [→캠페인명]" 표시를 붙인다. 표시는 marker_sync가 자동으로 정리 ═══ */
/* 기간 직접 지정 (2026-09-16 사용자 요청) — 메타 광고관리자처럼 시작·종료 날짜를 골라서 조회 */
function admgrRangeModal() {
  const r = admgr.customRange || { since: todayStr(-7), until: todayStr(0) };
  $('abm-title').textContent = '기간 직접 지정';
  $('abm-sub').style.display = 'none';
  $('abm-body').innerHTML = `
    <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;">
      <label style="font-size:.76rem;font-weight:700;color:#4b5563;">시작<br/><input type="date" class="inp" id="ag-range-since" value="${esc(r.since)}" max="${todayStr(0)}" style="margin-top:4px;" /></label>
      <label style="font-size:.76rem;font-weight:700;color:#4b5563;">종료<br/><input type="date" class="inp" id="ag-range-until" value="${esc(r.until)}" max="${todayStr(0)}" style="margin-top:4px;" /></label>
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;">
      ${[['이번 주', -6], ['2주', -13], ['이번 달', 'month'], ['지난달', 'lastmonth'], ['90일', -89]].map(([t, v]) =>
        `<button class="filter-tab" style="font-size:.72rem;" onclick="admgrRangeQuick('${v}')">${t}</button>`).join('')}
    </div>
    <div id="ag-range-err" style="display:none;font-size:.72rem;color:#dc2626;margin-top:8px;"></div>
    <div style="font-size:.7rem;color:#9ca3af;margin-top:10px;">최대 400일 · 판정·23:45 세팅·최근 변경 열은 '오늘'에서만 보여요</div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px;">
      <button class="btn-ghost" onclick="closeModal('admgr-budget-modal')">취소</button>
      <button class="btn-analyze" onclick="admgrRangeApply()">조회</button></div>`;
  $('admgr-budget-modal').classList.add('show');
}
function admgrRangeQuick(v) {
  const t = new Date(todayStr(0) + 'T00:00:00Z');
  let since, until = todayStr(0);
  if (v === 'month') since = todayStr(0).slice(0, 8) + '01';
  else if (v === 'lastmonth') {
    const d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - 1, 1));
    since = d.toISOString().slice(0, 10);
    until = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 0)).toISOString().slice(0, 10);
  } else since = todayStr(Number(v));
  $('ag-range-since').value = since; $('ag-range-until').value = until;
}
function admgrRangeApply() {
  const since = ($('ag-range-since') || {}).value || '', until = ($('ag-range-until') || {}).value || '';
  const err = m => { const el = $('ag-range-err'); el.textContent = m; el.style.display = 'block'; };
  if (!since || !until) return err('시작·종료 날짜를 모두 고르세요');
  if (since > until) return err('시작이 종료보다 뒤예요');
  if ((new Date(until) - new Date(since)) / 86400000 > 400) return err('최대 400일까지 조회할 수 있어요');
  if (until > todayStr(0)) return err('오늘 이후는 조회할 수 없어요');
  admgr.customRange = { since, until }; lsSet('adc_admgr_range', admgr.customRange);
  closeModal('admgr-budget-modal');
  admgr.preset = 'custom'; admgr.chgFilter = 'all';
  if (admgr.demo) { admgr.data = admgrDemoData(); renderAdmgr(); } else admgrFetch();
}
/* ═══ 테스트 종료 (2026-09-17 사용자 요청) — 체크한 테스트중 세트의 이름 맨 뒤 _test를 세트·광고 이름에서 지워 Meta에 저장.
   이름에서 test가 빠지면 다음 새로고침부터 일반 판정(감액·곧 도달·증액 검토)에 들어간다. [→캠페인] 표시는 유지 ═══ */
const AG_TEST_TAIL = /[_\s-]*test\s*$/i;   // 맨 뒤 _test / test / -test (앞 구분자 포함)
function admgrTestEndName(name) {
  const { base, camps } = admgrMarkParse(name);
  const stripped = base.replace(AG_TEST_TAIL, '').trim();
  return { next: admgrMarkName(stripped, camps), changed: stripped !== base, stillTest: /test/i.test(stripped) };
}
function admgrTestEndModal(fromTest) {   // fromTest = 테스트 소재 탭에서 고른 세트 [{id, name, ads:[{id,name}]}] (2026-10-12)
  const sets = (fromTest || admgrRows().sets.filter(r => admgr.selSets.has(r.id))).filter(admgrIsTest);
  admgr.testEndFrom = fromTest ? 'test' : 'set';
  if (!sets.length) { toast('테스트중 세트를 체크하세요'); return; }
  const plan = [];   // {id, from, to, level}
  const stuck = [];  // 맨 뒤가 아니라 못 지우는 것
  for (const s of sets) {
    const n = admgrTestEndName(s.name);
    if (n.changed) plan.push({ id: s.id, from: admgrBase(s.name), to: admgrBase(n.next), name: n.next, level: 'adset', still: n.stillTest });
    else stuck.push({ name: admgrBase(s.name), level: 'adset' });
    for (const a of (s.ads || [])) {
      const m = admgrTestEndName(a.name);
      if (m.changed) plan.push({ id: a.id, from: a.name, to: m.next, name: m.next, level: 'ad', still: m.stillTest });
      else if (/test/i.test(a.name)) stuck.push({ name: a.name, level: 'ad' });
    }
  }
  admgr.testEndPlan = plan;
  const row = p => `<div style="padding:4px 0;border-bottom:1px solid #f3f4f6;font-size:.76rem;"><span class="ag-muted" style="margin-right:6px;">${p.level === 'adset' ? '세트' : '광고'}</span>${esc(p.from)} <span style="color:#9ca3af;">→</span> <b>${esc(p.to)}</b>${p.still ? ' <span style="color:#b45309;">(아직 test가 남아요)</span>' : ''}</div>`;
  $('abm-title').textContent = `테스트 종료 — 세트 ${sets.length}개`;
  $('abm-sub').style.display = 'none';
  $('abm-body').innerHTML = `
    <div style="font-size:.78rem;color:#374151;margin-bottom:8px;">이름 맨 뒤 <b>_test</b>를 지워 Meta에 저장해요 · 세트 ${plan.filter(p => p.level === 'adset').length}개 · 광고 ${plan.filter(p => p.level === 'ad').length}개</div>
    <div style="max-height:40vh;overflow:auto;">${plan.map(row).join('') || '<div style="font-size:.76rem;color:#9ca3af;padding:8px 0;">바꿀 이름이 없어요</div>'}</div>
    ${stuck.length ? `<div style="margin-top:10px;font-size:.74rem;color:#b45309;"><b>못 지우는 것 ${stuck.length}개</b> — test가 맨 뒤가 아니라서 직접 고쳐주세요<div style="color:#6b7280;margin-top:4px;">${stuck.slice(0, 8).map(x => `· ${esc(x.name)}`).join('<br/>')}${stuck.length > 8 ? '<br/>…' : ''}</div></div>` : ''}
    <div style="font-size:.7rem;color:#9ca3af;margin-top:10px;">이름만 바뀌고 성과·학습에는 영향 없어요 · 이름에서 test가 빠지면 다음 새로고침부터 일반 판정에 들어가요</div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px;">
      <button class="btn-ghost" onclick="closeModal('admgr-budget-modal')">취소</button>
      <button class="btn-analyze" id="ag-testend-go" onclick="admgrTestEndRun()" ${plan.length ? '' : 'disabled'}>테스트 종료</button></div>`;
  $('admgr-budget-modal').classList.add('show');
}
async function admgrTestEndRun() {
  const plan = admgr.testEndPlan || [];
  if (!plan.length) return;
  const btn = $('ag-testend-go'); btn.disabled = true; btn.textContent = '저장 중…';
  try {
    /* 서버는 한 번에 100개까지 — 세트+광고가 100개를 넘으면 "items 1~100개"로 통째로 거절되던 문제 (2026-09-20 실사례) → 40개씩 나눠 차례로 (서버가 하나씩 Meta에 저장해 개당 1초쯤 — 9/12 예산 116개가 150초 제한에 잘린 전례가 있어 한도 100보다 작게).
       중간 묶음이 실패해도 앞 묶음은 이미 Meta에 반영됐으므로 멈추지 않고, 실패한 묶음만 실패 목록에 넣는다 */
    const r = { failed: await admgrRenameBatch(plan, btn) };
    const failedIds = new Set((r.failed || []).map(f => String(f.id)));
    const ok = plan.filter(p => !failedIds.has(String(p.id)));
    admgr.selSets.clear(); admgr.mSelect = false;   // 폰 선택모드였다면 동작 완료로 나감 (B)
    if (admgr.testEndFrom === 'test') admgr.test.sel.clear();
    const endSets = ok.filter(p => p.level === 'adset').map(p => ({ id: p.id, name: p.to }));   // 완료 리포트 대상 (2026-10-12)
    $('abm-title').textContent = '테스트 종료 결과';
    $('abm-body').innerHTML = `
      <div style="font-size:.8rem;color:#374151;margin-bottom:8px;">세트 <b style="color:#15803d;">${ok.filter(p => p.level === 'adset').length}</b>개 · 광고 <b style="color:#15803d;">${ok.filter(p => p.level === 'ad').length}</b>개 이름을 바꿨어요${failedIds.size ? ` · 실패 <b style="color:#dc2626;">${failedIds.size}</b>개` : ''}</div>
      ${(r.failed || []).map(f => `<div style="font-size:.74rem;color:#dc2626;">✗ ${esc(String(f.id))} — ${esc(String(f.error || ''))}</div>`).join('')}
      <div style="font-size:.7rem;color:#9ca3af;margin-top:10px;">화면을 새로 받아오고 있어요 — 잠시 후 일반 판정에 나타나요</div>
      <div id="ag-testend-rep" style="font-size:.76rem;color:#4f46e5;margin-top:10px;">${endSets.length ? '<i class="fa-solid fa-spinner fa-spin"></i> 완료 리포트 만드는 중…' : ''}</div>
      <div style="display:flex;justify-content:flex-end;margin-top:12px;"><button class="btn-analyze" onclick="closeModal('admgr-budget-modal')">확인</button></div>`;
    if (endSets.length) admgrEndReportMake(endSets).then(rec => { const el = $('ag-testend-rep'); if (el) el.innerHTML = rec ? `<button class="btn-analyze" onclick="closeModal('admgr-budget-modal');admgrEndReportShow('${rec.id}')"><i class="fa-solid fa-clipboard-check"></i> 완료 리포트 보기 (소재 ${rec.rows.length}개)</button>` : '<span style="color:#dc2626;">완료 리포트를 만들지 못했어요 — 테스트 소재 탭의 [완료 리포트]에서 다시 확인하세요</span>'; });
    if (admgr.testEndFrom === 'test') admgrTestFetch(); else admgrFetch();
  } catch (e) { btn.disabled = false; btn.textContent = '테스트 종료'; toast('실패: ' + e.message); }
}
async function admgrRenameBatch(plan, btn) {   // [{id, name}] → 실패 목록. 40개씩 (서버 한도 100 · 개당 1초쯤) — 중간 묶음이 실패해도 멈추지 않는다
  const failed = [], N = 40;
  for (let i = 0; i < plan.length; i += N) {
    const part = plan.slice(i, i + N);
    if (btn) btn.textContent = plan.length > N ? `저장 중… ${Math.min(i + N, plan.length)}/${plan.length}` : '저장 중…';
    try { const x = await sbCall('meta-upload', { action: 'adset_rename' }, { items: part.map(p => ({ id: p.id, name: p.name })) }); failed.push(...(x.failed || [])); }   // 광고도 같은 방식(POST /{id} name)
    catch (e) { failed.push(...part.map(p => ({ id: p.id, error: e.message }))); }
  }
  return failed;
}
/* ═══ 끌올 사본 정리 (2026-10-15) — 작년 시즌 소재를 Meta 광고관리자에서 복사하면 세트명 뒤에 ' - 사본'이 붙는다. 그 세트들만 골라 상품명을 읽어
   소재 업로드와 같은 규칙(상품명_R1_소구점_마진_YYMMDD_test)으로 세트·광고 이름을 다시 짓는다. 순번은 계정 안 그 상품의 기존 세트 다음 번호, 마진은 지금 상품 가격으로, 날짜는 오늘.
   규칙 이름이 아닌 옛 세트(전환_… 식)는 세트명 전체에서 상품을 찾고 R/P는 소재 종류(영상/이미지)로 정한다. 세트 안 광고 전부 세트와 같은 이름 (업로드 때와 같음) */
const AG_COPY_TAIL = /\s*[-–—]?\s*(사본|copy)\s*\d*\s*$/i;
const AG_RULE = /^(.+?)_(R|P)(\d+)((?:_[^_]+)?)_(\d+)_(\d{6})_test\b/;
function admgrRepostPlan(sets, allSets, today, picks) {   // picks: {세트 id → 상품 no} 사용자가 고른 상품 (비슷한 이름이 여럿일 때)   // sets: 사본 세트 [{id,name,ads,is_video}] · allSets: 계정 세트 전체(순번용) → [{id, from, to, name, level, note}]
  const d = today.replace(/-/g, '').slice(2), seqMax = new Map();
  const seqKey = (pname, rp) => admgrNorm(pname) + '|' + rp;
  [...allSets, ...sets].forEach(x => { const m = admgrBase(x.name).match(AG_RULE); if (m) { const k = seqKey(m[1], m[2]); seqMax.set(k, Math.max(seqMax.get(k) || 0, +m[3])); } });   // 사본 자신(원본 이름 그대로)의 순번도 포함
  const idx = admgrProdIdx(), plan = [];
  for (const s of sets) {
    const { base, camps } = admgrMarkParse(s.name);
    const old = base.replace(AG_COPY_TAIL, '').trim(), m = old.match(AG_RULE);
    let pname = m ? m[1] : '', note = '';
    const n = admgrNorm(pname || old);
    let cands = idx.filter(x => n.includes(x.n)), loose = false;   // 이름에 들어 있는 상품 전부 (긴 이름 먼저) — '모튼 가디건 니트'에 '라이트 모튼 가디건 니트'도 걸리면 고르게
    if (!cands.length) {   // 옛 이름이 상품명보다 짧은 경우 (2026-10-27: '리얼 소프트 퍼cd' = '리얼 소프트 퍼 가디건', '플랫 루즈핏 블루종' = '…블루종 점퍼') — 약어를 풀고, 이름 토막이 상품명 안에 들어 있는 상품을 후보로
      const ABBR = [[/cd$/i, '가디건'], [/ops$/i, '원피스'], [/mtm$/i, '맨투맨'], [/pt$/i, '팬츠'], [/jk$/i, '자켓'], [/sk$/i, '스커트'], [/bl$/i, '블라우스']];
      const toks = old.split('_').map(x => coreName(x).replace(/^[\s\-–—·.@#]+/, '').replace(/^\d{3,4}\s+/, '').replace(/\d{1,3}([.,]\d{3})+|\d{4,6}/g, '').replace(/\s+\d{1,3}$/, '').trim()).filter(x => admgrNorm(x).length >= 4);
      for (const tk of toks) { let k = admgrNorm(tk); for (const [re, full] of ABBR) if (re.test(k)) k = k.replace(re, admgrNorm(full));
        const hit = idx.filter(x => x.n.includes(k) || x.n.includes(admgrNorm(tk))); if (hit.length) { cands = hit; loose = true; break; } }
    }
    const vt = x => typeof regVerTag === 'function' ? regVerTag(x.name) : '', tagHit = x => { const t = vt(x); return t && n.includes(admgrNorm(t.replace(/ver\d*$/i, ''))) ? 1 : 0; };
    cands.sort((a, b) => tagHit(b) - tagHit(a) || b.n.length - a.n.length || (vt(a) ? 1 : 0) - (vt(b) ? 1 : 0));   // 기본 후보 (2026-10-27): 이름에 '기모' 같은 버전 단어가 있으면 그 버전 → 더 구체적인 상품 → 버전 없는 일반 상품 ('클레르 블라우스 25000'에 기모ver가 먼저 잡히던 것)
    const pick = picks && picks[s.id], p = (pick != null && (cands.find(x => x.no === pick) || idx.find(x => x.no === pick))) || cands[0] || null;   // 후보 밖 상품도 직접 고를 수 있게 (지난 소재 찾기의 상품 검색, 2026-10-27)
    if (!pname) pname = p ? (typeof regVerTag === 'function' && regVerTag(p.name) ? regVerTag(p.name) + ' ' : '') + coreName(p.name)
      : (old.split('_').map(x => coreName(x).replace(/^[\s\-–—·.@#]+/, '').replace(/^\d{3,4}\s+/, '').replace(/\d{1,3}(,\d{3})+|\d{4,6}/g, '').replace(/\s*-\s*[가-힣]+\s*$/, '').replace(/\s+\d{1,3}$/, '').replace(/\s+/g, ' ').trim())   // 날짜·가격·' - 색상'·꼬리 숫자 제거
          .filter(x => x && !/^\d+$/.test(x)).sort((a, b) => b.length - a.length)[0] || old);   // 옛 이름('전환_(160이상 추천)밍크 트임 pt (2 colors)_231219'): 상품 목록에서 찾기 → 지금 없는 상품이면 가장 긴 토막(괄호 뺀 것)
    if (!p) note = '상품 못 찾음 — 마진은 ' + (m ? '예전 값' : '0'); else if (loose && pick == null) note = '이름이 짧아 비슷한 상품으로 잡았어요 — 맞는지 확인';
    const rp = m ? m[2] : (s.is_video || /릴스|영상/.test(old)) ? 'R' : 'P', tag = m && m[4] ? m[4].slice(1) : '끌올';   // 옛 이름: 소재 종류 → 없으면 이름의 릴스·영상 힌트
    const margin = p ? Math.floor(Math.max(0, (p.price || 0) - (p.supply || 0)) / 1000) : (m ? +m[5] : 0);
    const k = seqKey(pname, rp), seq = (seqMax.get(k) || 0) + 1; seqMax.set(k, seq);
    const name = `${pname}_${rp}${seq}_${tag}_${margin}_${d}_test`;
    plan.push({ id: s.id, from: base, to: name, name: admgrMarkName(name, camps), level: 'adset', note, product: p ? p.name : '', cands: cands.map(x => ({ no: x.no, name: x.name })), pick: p ? p.no : null });
    for (const a of (s.ads || [])) plan.push({ id: a.id, from: a.name, to: name, name, level: 'ad', note: '' });
  }
  return plan;
}
const admgrCopySets = () => admgrRows().sets.filter(s => AG_COPY_TAIL.test(admgrBase(s.name)));
async function admgrRepostModal() {
  const sets = admgrCopySets();
  if (!sets.length) { toast('이름 뒤에 "사본"이 붙은 세트가 없어요 — Meta에서 복사한 뒤 새로고침하세요'); return; }
  if (!admgr.products && !admgr.productsLoading) await admgrLoadProducts();
  while (admgr.productsLoading) await new Promise(r => setTimeout(r, 200));   // 화면 그리기가 먼저 시작한 상품 조회가 끝날 때까지 — 안 기다리면 전부 '상품 못 찾음' (2026-10-15 실사례)
  $('abm-title').textContent = `끌올 사본 정리 — 세트 ${sets.length}개`; $('abm-sub').style.display = 'none';
  $('abm-body').innerHTML = '<div style="padding:16px;color:#6b7280;font-size:.8rem;">소재 종류(영상·이미지)를 확인하는 중…</div>';
  $('admgr-budget-modal').classList.add('show');
  try {   // 규칙 이름이 아닌 옛 세트의 R/P는 소재 종류로 — creatives 조회(썸네일 응답의 is_video)
    const ids = sets.map(s => s.id), kind = new Map(), adsOf = new Map();
    for (let i = 0; i < ids.length; i += 100) { const r = await metaGet({ action: 'creatives', set_ids: ids.slice(i, i + 100).join(',') }); (r.ads || []).forEach(a => { const k = String(a.adset_id); if (a.is_video) kind.set(k, true); else if (!kind.has(k)) kind.set(k, false); (adsOf.get(k) || adsOf.set(k, []).get(k)).push({ id: a.id, name: a.name }); }); }
    sets.forEach(s => { s.is_video = !!kind.get(String(s.id)); if (!(s.ads || []).length) s.ads = adsOf.get(String(s.id)) || []; });   // 방금 복사한 세트는 성과가 없어 계층 데이터에 광고가 안 실려 온다 → 썸네일 조회의 광고 목록으로
  } catch (e) { toast('소재 종류 확인 실패 — 영상/이미지는 이름 규칙으로만: ' + e.message); }
  admgr.repostSets = sets; admgr.repostPick = {};
  admgrRepostRender();
}
function admgrRepostPick(setId, no) { admgr.repostPick[setId] = Number(no); admgrRepostRender(); }   // 비슷한 상품이 여럿일 때 고르면 이름·마진·순번을 다시 계산
function admgrRepostRender() {
  const plan = admgrRepostPlan(admgr.repostSets, admgrRows().sets, todayStr(0), admgr.repostPick);
  admgr.repostPlan = plan;
  const sel = p => p.cands && p.cands.length > 1 ? `<div style="margin:3px 0 2px 44px;font-size:.74rem;color:#b45309;">비슷한 상품이 ${p.cands.length}개 — <select onchange="admgrRepostPick('${p.id}', this.value)" style="font-size:.74rem;padding:2px 6px;border:1px solid #fbbf24;border-radius:6px;max-width:100%;">${p.cands.map(c => `<option value="${c.no}" ${c.no === p.pick ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>`
    : p.level === 'adset' && p.product ? `<div style="margin:0 0 2px 44px;font-size:.7rem;color:#9ca3af;">상품: ${esc(p.product)}</div>` : '';
  const row = p => `<div style="padding:4px 0;border-bottom:1px solid #f3f4f6;font-size:.76rem;"><span class="ag-muted" style="margin-right:6px;">${p.level === 'adset' ? '세트' : '광고'}</span>${esc(p.from)} <span style="color:#9ca3af;">→</span> <b>${esc(p.to)}</b>${p.note ? ` <span style="color:#b45309;">· ${esc(p.note)}</span>` : ''}${sel(p)}</div>`;
  const amb = plan.filter(p => p.cands && p.cands.length > 1).length;
  $('abm-body').innerHTML = `
    <div style="font-size:.78rem;color:#4b5563;margin-bottom:8px;">소재 업로드와 같은 규칙으로 이름을 다시 지어요 — <b>상품명_R순번_소구점_마진_오늘날짜_test</b>. 순번은 그 상품의 기존 세트 다음 번호, 마진은 지금 상품 가격 기준이에요.${amb ? `<div style="color:#b45309;margin-top:4px;">비슷한 이름의 상품이 여럿인 세트 ${amb}개 — 아래에서 맞는 상품을 골라주세요 (고르면 이름·마진이 바로 바뀌어요)</div>` : ''}</div>
    <div style="max-height:45vh;overflow:auto;">${plan.map(row).join('')}</div>
    <div style="font-size:.7rem;color:#9ca3af;margin-top:10px;">이름만 바뀌고 성과·학습에는 영향 없어요 · 이름에 test가 들어가 테스트 소재 탭에서 판정돼요 · 소구점이 없던 옛 이름은 '끌올'로 넣었으니 필요하면 Meta에서 고치세요</div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px;">
      <button class="btn-ghost" onclick="closeModal('admgr-budget-modal')">취소</button>
      <button class="btn-analyze" id="ag-repost-go" onclick="admgrRepostRun()">이름 바꾸기</button></div>`;
}
async function admgrRepostRun() {
  const plan = admgr.repostPlan || []; if (!plan.length) return;
  const btn = $('ag-repost-go'); btn.disabled = true;
  const failed = await admgrRenameBatch(plan, btn), bad = new Set(failed.map(f => String(f.id)));
  const ok = plan.filter(p => !bad.has(String(p.id)));
  $('abm-title').textContent = '끌올 사본 정리 결과';
  $('abm-body').innerHTML = `<div style="font-size:.8rem;color:#374151;">세트 <b style="color:#15803d;">${ok.filter(p => p.level === 'adset').length}</b>개 · 광고 <b style="color:#15803d;">${ok.filter(p => p.level === 'ad').length}</b>개 이름을 바꿨어요</div>
    ${failed.map(f => `<div style="font-size:.74rem;color:#dc2626;">✗ ${esc(String(f.id))} — ${esc(String(f.error || ''))}</div>`).join('')}
    <div style="font-size:.7rem;color:#9ca3af;margin-top:10px;">화면을 새로 받아오고 있어요 — 테스트 소재 탭에도 새 이름으로 올라와요</div>
    <div style="display:flex;justify-content:flex-end;margin-top:12px;"><button class="btn-analyze" onclick="closeModal('admgr-budget-modal')">확인</button></div>`;
  admgrFetch();
}
/* ═══ 지난 소재 찾기 (2026-10-27 사용자 요청) — 끌올할 상품명으로 작년 1월부터 돌았던 광고를 같은 소재끼리 묶어 클릭 7일 ROAS 높은 순으로(10/28 구매당 비용 → ROAS).
   고르면 소재마다 새 세트 1개(타겟은 그 소재가 가장 잘 됐던 세트, 입찰·최적화는 넣을 캠페인의 지금 세트) + 광고 1개를 고른 캠페인에 켜진 상태로 만든다(PIN). 이름은 끌올 사본 정리와 같은 규칙 */
admgr.past = { q: '', since: '', data: null, loading: false, sel: new Set(), camp: '', budget: '15000', picks: {}, sort: 'up', queue: [] };
/* 2026-10-27 사용자 요청 ②: 기본 정렬 업로드순(최근 먼저) · 상품 못 찾으면 직접 검색 · 상품마다 찾아 대기 목록에 넣고 한 번에 켜기 */
function admgrPastRows() {
  const P = admgr.past, d = P.data; if (!d) return [];
  const rows = d.groups.map(g => {
    const best = g.ads.filter(a => a.p >= 3 && a.sp > 0).sort((x, y) => y.v / y.sp - x.v / x.sp)[0] || [...g.ads].sort((x, y) => y.p - x.p)[0];   // 가장 잘 된 세트 = ROAS 높은 광고
    return { ...g, best, roas: g.sp ? g.v / g.sp : 0, nSets: new Set(g.ads.map(a => a.set_id)).size, up: g.up || g.first };
  }).filter(g => g.p >= 5);
  return P.sort === 'eff' ? rows.sort((a, b) => b.roas - a.roas || b.p - a.p) : rows.sort((a, b) => String(b.up).localeCompare(String(a.up)) || b.p - a.p);
}
function admgrPastPlan(rows) {   // 고른 소재 → 끌올 규칙 이름. 대기 목록 이름도 순번에 넣어 같은 상품이면 번호가 이어진다
  const input = rows.map(g => ({ id: g.key, name: AG_RULE.test(admgrBase(g.best.set)) ? g.best.set : g.best.ad, ads: [], is_video: g.is_video }));
  const taken = [...admgrRows().sets, ...admgr.past.queue.map(q => ({ name: q.name }))];
  return new Map(admgrRepostPlan(input, taken, todayStr(0), admgr.past.picks).filter(p => p.level === 'adset').map(p => [p.id, p]));
}
async function admgrPastModal() {
  const P = admgr.past;
  if (!P.since) P.since = (Number(todayStr(0).slice(0, 4)) - 1) + '-01-01';
  if (!P.camp) { const n = new Map(); for (const r of admgrRows().sets) if (admgrIsTest(r) && r.status === 'ACTIVE') n.set(r._campId, (n.get(r._campId) || 0) + 1); P.camp = [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || ''; }   // 테스트 세트가 가장 많은 캠페인
  if (!admgr.products && !admgr.productsLoading) admgrLoadProducts();
  $('abm-title').textContent = '지난 소재 찾기'; $('abm-sub').style.display = 'none';
  $('admgr-budget-modal').classList.add('show');
  admgrPastRender();
}
async function admgrPastSearch() {
  const P = admgr.past; P.q = (($('ag-past-q') || {}).value || '').trim(); P.since = ($('ag-past-since') || {}).value || P.since;
  if (P.q.length < 2) { toast('상품명을 2글자 이상 입력하세요'); return; }
  P.loading = true; P.data = null; P.sel.clear(); admgrPastRender();   // 대기 목록·고른 상품은 그대로 둔다
  try {
    while (admgr.productsLoading) await new Promise(r => setTimeout(r, 200));   // 마진 계산에 상품 가격이 필요
    P.data = await metaGet({ action: 'pastcre', q: P.q, since: P.since, until: todayStr(0) });
  } catch (e) { toast('조회 실패: ' + e.message); }
  P.loading = false; admgrPastRender();
}
function admgrPastToggle(k) { const S = admgr.past.sel; if (S.has(k)) S.delete(k); else if (S.size >= 20) toast('한 번에 20개까지예요'); else S.add(k); admgrPastRender(); }
function admgrPastPick(k, no) { admgr.past.picks[k] = Number(no); admgrPastRender(); }
function admgrPastProdFind(el) {   // 상품 직접 검색 — 다시 그리지 않고 결과 칸만 (입력 포커스 유지)
  const toks = el.value.trim().split(/\s+/).map(admgrNorm).filter(Boolean), out = el.nextElementSibling;
  if (!toks.length) { out.innerHTML = ''; return; }
  const hit = admgrProdIdx().filter(x => toks.every(t => admgrNorm(x.name).includes(t))).slice(0, 8);
  out.innerHTML = hit.length ? hit.map(x => `<button type="button" class="filter-tab" style="font-size:.7rem;padding:2px 8px;margin:2px 4px 0 0;" data-k="${esc(el.dataset.k)}" data-no="${x.no}" onclick="event.preventDefault();admgrPastPick(this.dataset.k, this.dataset.no)">${esc(x.name)} <span class="ag-muted">${comma(x.price || 0)}원</span></button>`).join('') : '<span class="ag-muted" style="font-size:.7rem;">상품 목록에 없어요</span>';
}
function admgrPastBudgetOk(camp) { const cbo = camp.budget > 0 || camp.budget_life > 0, b = Number(String(admgr.past.budget || '').replace(/[^\d]/g, '')); return { cbo, budget: cbo ? 0 : b, ok: cbo || b >= 1000 }; }
function admgrPastQueue() {   // 고른 소재를 지금 캠페인·예산으로 대기 목록에 (이름도 지금 확정)
  const P = admgr.past, rows = admgrPastRows().filter(g => P.sel.has(g.key)); if (!rows.length) return true;
  const camp = admgrRows().camps.find(c => c.id === P.camp); if (!camp) { toast('캠페인을 고르세요'); return false; }
  const b = admgrPastBudgetOk(camp); if (!b.ok) { toast('세트 일예산을 입력하세요 (1,000원 이상)'); return false; }
  if (P.queue.length + rows.length > 60) { toast('대기 목록은 60개까지예요'); return false; }
  const plan = admgrPastPlan(rows);
  for (const g of rows) { const pl = plan.get(g.key); if (!pl) continue;
    P.queue.push({ key: g.key, ad_id: g.best.ad_id, name: pl.to, note: pl.note, camp: camp.id, campName: admgrBase(camp.name), budget: b.budget, cbo: b.cbo, thumb: g.thumb, label: admgrBase(g.best.ad), is_video: g.is_video }); }
  P.sel.clear(); admgrPastRender(); return true;
}
function admgrPastUnq(i) { admgr.past.queue.splice(i, 1); admgrPastRender(); }
function admgrPastRender() {
  const P = admgr.past, rows = admgrPastRows(), chosen = rows.filter(g => P.sel.has(g.key)), plan = admgrPastPlan(chosen);
  const camps = admgrRows().camps, camp = camps.find(c => c.id === P.camp), cbo = !!camp && (camp.budget > 0 || camp.budget_life > 0);
  const ym = d => d ? d.slice(2, 7).replace('-', '.') : '', ymd = d => d ? d.slice(2, 10).replace(/-/g, '.') : '';
  const queued = new Set(P.queue.map(q => q.key));
  const row = (g, i) => { const on = P.sel.has(g.key), pl = plan.get(g.key), a = g.best;
    return `<label style="display:grid;grid-template-columns:20px 46px minmax(0,1fr) auto;gap:8px;align-items:center;padding:7px 0;border-bottom:1px solid #f3f4f6;cursor:pointer;font-size:.76rem;">
      <input type="checkbox" ${on ? 'checked' : ''} data-k="${esc(g.key)}" onchange="admgrPastToggle(this.dataset.k)" />
      <div data-ad="${esc(a.ad_id)}" onclick="event.preventDefault();event.stopPropagation();$('admgr-preview').style.zIndex=210;showMetaPreview(this.dataset.ad)" title="눌러서 소재 보기" style="position:relative;width:46px;height:46px;cursor:zoom-in;">${g.thumb ? `<img src="${esc(g.thumb)}" style="width:46px;height:46px;object-fit:cover;border-radius:6px;" loading="lazy" />` : '<div style="width:46px;height:46px;border-radius:6px;background:#f3f4f6;"></div>'}<i class="fa-solid ${g.is_video ? 'fa-play' : 'fa-magnifying-glass'}" style="position:absolute;right:3px;bottom:3px;font-size:.6rem;color:#fff;background:rgba(0,0,0,.55);border-radius:4px;padding:2px 3px;"></i></div>
      <div style="min-width:0;"><div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${g.is_video ? '<i class="fa-solid fa-film" style="color:#9ca3af;margin-right:4px;"></i>' : ''}${esc(admgrBase(a.ad))}</div>
        <div class="ag-muted" style="font-size:.7rem;">업로드 ${ymd(g.up)} · ${ym(g.first)}~${ym(g.last)} 돌았음 · 세트 ${g.nSets}개${g.live ? ' · <span style="color:#b45309;">지금 켜져 있음</span>' : ''}${queued.has(g.key) ? ' · <span style="color:#4f46e5;">대기 목록에 있음</span>' : ''}</div>
        ${on && pl ? `<div style="font-size:.72rem;color:#4f46e5;margin-top:2px;">→ ${esc(pl.to)}${pl.note ? ` <span style="color:#b45309;">· ${esc(pl.note)}</span>` : ''}</div>
          ${pl.cands && pl.cands.length > 1 && pl.cands.some(c => c.no === pl.pick) ? `<div style="font-size:.7rem;color:#b45309;">비슷한 상품 ${pl.cands.length}개 — <select data-k="${esc(g.key)}" onchange="admgrPastPick(this.dataset.k, this.value)" style="font-size:.7rem;max-width:100%;">${pl.cands.map(c => `<option value="${c.no}" ${c.no === pl.pick ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>` : ''}
          <div style="font-size:.7rem;margin-top:2px;" onclick="event.preventDefault()"><span class="ag-muted">${pl.product ? '상품: ' + esc(pl.product) + ' · ' : ''}상품 직접 찾기</span> <input class="inp" data-k="${esc(g.key)}" placeholder="예: 케이프 패딩" style="font-size:.7rem;padding:2px 6px;width:130px;" oninput="admgrPastProdFind(this)" /><div></div></div>` : ''}</div>
      <div style="text-align:right;white-space:nowrap;"><b>${comma(Math.round(g.p))}건</b><div style="font-size:.7rem;color:${g.roas >= ADMGR_ROAS.keep ? '#15803d' : g.roas >= ADMGR_ROAS.off ? '#374151' : '#dc2626'};" title="클릭 7일 ROAS — 초록 550%↑ · 빨강 450% 미만">ROAS ${Math.round(g.roas * 100)}% · 구매당 ${comma(Math.round(g.sp / g.p))}원</div></div></label>`; };
  const d = P.data, total = P.queue.length + chosen.length;
  const qrow = (q, i) => `<div style="display:flex;gap:6px;align-items:center;padding:3px 0;font-size:.72rem;border-bottom:1px solid #f3f4f6;">
      ${q.thumb ? `<img src="${esc(q.thumb)}" style="width:26px;height:26px;object-fit:cover;border-radius:4px;" />` : ''}
      <div style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><b>${esc(q.name)}</b>${q.note ? ` <span style="color:#b45309;">· ${esc(q.note)}</span>` : ''}</div>
      <span class="ag-muted" style="white-space:nowrap;">${esc(q.campName)}${q.cbo ? ' · CBO' : ' · ' + comma(q.budget) + '원'}</span>
      <button class="btn-ghost" style="padding:0 6px;" onclick="admgrPastUnq(${i})" title="빼기">✕</button></div>`;
  $('abm-body').innerHTML = `
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">
      <input class="inp" id="ag-past-q" value="${esc(P.q)}" placeholder="상품명 (예: 클레르 블라우스)" style="flex:1;min-width:160px;" onkeydown="if(event.key==='Enter')admgrPastSearch()" />
      <input class="inp" type="date" id="ag-past-since" value="${esc(P.since)}" style="width:140px;" />
      <button class="btn-analyze" onclick="admgrPastSearch()" ${P.loading ? 'disabled' : ''}>${P.loading ? '찾는 중…' : '찾기'}</button></div>
    <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:6px;">
      <button class="filter-tab ${P.sort === 'eff' ? '' : 'active'}" style="font-size:.72rem;padding:3px 10px;" onclick="admgr.past.sort='up';admgrPastRender()">업로드순</button>
      <button class="filter-tab ${P.sort === 'eff' ? 'active' : ''}" style="font-size:.72rem;padding:3px 10px;" onclick="admgr.past.sort='eff';admgrPastRender()">효율순</button>
      <span class="ag-muted" style="font-size:.7rem;">광고 이름에 상품명이 들어간 광고 · 같은 영상·이미지·인스타 게시물끼리 묶음 · 클릭 7일 구매 5건 이상</span></div>
    <div style="max-height:${P.queue.length ? 34 : 44}vh;overflow:auto;">${P.loading ? '<div style="padding:16px;color:#6b7280;font-size:.8rem;"><i class="fa-solid fa-spinner fa-spin"></i> 작년부터 돈 광고를 모으는 중… (10초쯤)</div>'
      : !d ? '' : rows.length ? rows.map(row).join('') : '<div style="padding:12px 0;color:#9ca3af;font-size:.78rem;">구매 5건 이상인 소재가 없어요</div>'}</div>
    ${d && (d.ads_capped || d.meta_err) ? `<div style="font-size:.7rem;color:#b45309;margin-top:6px;">${d.ads_capped ? '광고가 많아 지출 상위 400개만 봤어요 · ' : ''}${d.meta_err ? '일부 소재 정보를 못 받아 따로 보일 수 있어요' : ''}</div>` : ''}
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:12px;">
      <span style="font-size:.76rem;color:#4b5563;">넣을 캠페인</span>
      <select class="inp" style="flex:1;min-width:160px;" onchange="admgr.past.camp=this.value;admgrPastRender()">${camps.map(c => `<option value="${c.id}" ${c.id === P.camp ? 'selected' : ''}>${esc(admgrBase(c.name))}${c.budget > 0 || c.budget_life > 0 ? ' · CBO' : ''}</option>`).join('')}</select>
      ${cbo ? '' : `<span style="font-size:.76rem;color:#4b5563;">세트 일예산</span><input class="inp" id="ag-past-budget" value="${esc(P.budget)}" style="width:90px;" oninput="admgr.past.budget=this.value" />`}
      <button class="btn-ghost" onclick="admgrPastQueue()" ${chosen.length ? '' : 'disabled'}><i class="fa-solid fa-plus"></i> 대기 목록에 넣기${chosen.length ? ' ' + chosen.length : ''}</button></div>
    ${P.queue.length ? `<div style="margin-top:10px;padding:8px 10px;background:#f9fafb;border-radius:8px;"><div style="font-size:.74rem;font-weight:700;color:#374151;margin-bottom:4px;">대기 목록 ${P.queue.length}개 <span class="ag-muted" style="font-weight:400;">— 다른 상품을 찾아 계속 넣고, 아래에서 한 번에 켜요</span></div><div style="max-height:18vh;overflow:auto;">${P.queue.map(qrow).join('')}</div></div>` : ''}
    <div style="font-size:.7rem;color:#9ca3af;margin-top:8px;">소재마다 새 세트 1개 · 타겟은 그 소재가 가장 잘 됐던 세트에서, 입찰·최적화·전환 이벤트는 넣을 캠페인의 지금 세트를 따라요 · <b style="color:#dc2626;">세트·광고 모두 켜진 상태로 바로 게재</b> · PIN 필요</div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;">
      <button class="btn-ghost" onclick="closeModal('admgr-budget-modal')">닫기</button>
      <button class="btn-analyze" id="ag-past-go" onclick="admgrPastRun()" ${total ? '' : 'disabled'}>${total ? total + '개 한 번에 켜기' : '소재를 고르세요'}</button></div>`;
}
async function admgrPastRun() {
  const w = admgr.write, P = admgr.past;
  if (!w.pin) { admgrPinPrompt(() => admgrPastRun()); return; }
  if (P.sel.size && !admgrPastQueue()) return;   // 체크만 하고 안 넣은 것도 지금 캠페인·예산으로 같이
  const Q = P.queue.slice(); if (!Q.length) return;
  const daily = Q.reduce((s0, q) => s0 + (q.cbo ? 0 : q.budget), 0), cboN = Q.filter(q => q.cbo).length;
  if (!confirm(`세트 ${Q.length}개를 켜진 상태로 만들어요 (세트 예산 합계 하루 ${comma(daily)}원${cboN ? ` + CBO 캠페인 안 ${cboN}개` : ''}). 진행할까요?`)) return;
  const btn = $('ag-past-go'); btn.disabled = true;
  const groups = new Map(); for (const q of Q) { const k = q.camp + '|' + q.budget; (groups.get(k) || groups.set(k, []).get(k)).push(q); }   // 서버는 한 번에 캠페인·예산 하나, 20개까지
  const created = [], failed = []; let done = 0;
  try {
    for (const L of groups.values()) for (let i = 0; i < L.length; i += 20) {
      const part = L.slice(i, i + 20); btn.textContent = `만드는 중… ${done}/${Q.length}`;
      try {
        const d = await sbCall('meta-upload', { action: 'adset_repost' }, { pin: w.pin, campaign_id: part[0].camp, daily_budget: part[0].budget, items: part.map(q => ({ ad_id: q.ad_id, name: q.name })) });
        (d.created || []).forEach(c => created.push({ ...c, campName: part[0].campName })); (d.failed || []).forEach(f => failed.push(f));
      } catch (e) { if (/PIN/.test(e.message)) throw e; part.forEach(q => failed.push({ ad_id: q.ad_id, name: q.name, error: e.message })); }
      done += part.length;
    }
  } catch (e) {
    btn.disabled = false; btn.textContent = Q.length + '개 한 번에 켜기';
    if (/PIN/.test(e.message)) admgrPinInvalidate();
    toast('만들기 실패: ' + e.message); return;
  }
  const okIds = new Set(created.map(c => String(c.ad_id) + '|' + c.name));
  P.queue = P.queue.filter(q => !okIds.has(String(q.ad_id) + '|' + q.name));   // 실패한 것만 대기 목록에 남김
  $('abm-title').textContent = '지난 소재 다시 테스트 결과';
  $('abm-body').innerHTML = `<div style="font-size:.8rem;color:#374151;margin-bottom:6px;">세트 <b style="color:#15803d;">${created.length}</b>개를 켜진 상태로 만들었어요${failed.length ? ` · 실패 <b style="color:#dc2626;">${failed.length}</b>개 (대기 목록에 남겨 뒀어요)` : ''}</div>
    <div style="max-height:45vh;overflow:auto;">${created.map(c => `<div style="font-size:.74rem;">✓ ${esc(c.name)} <span class="ag-muted">· ${esc(c.campName)}</span></div>`).join('')}
    ${failed.map(f => `<div style="font-size:.74rem;color:#dc2626;">✗ ${esc(f.name || f.ad_id)} — ${esc(String(f.error || ''))}</div>`).join('')}</div>
    <div style="font-size:.7rem;color:#9ca3af;margin-top:10px;">이름에 test가 들어가 테스트 소재 탭에서 판정돼요 · 화면을 새로 받아오고 있어요</div>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;"><button class="btn-ghost" onclick="admgrPastModal()">${failed.length ? '대기 목록 보기' : '다시 찾기'}</button><button class="btn-analyze" onclick="closeModal('admgr-budget-modal')">확인</button></div>`;
  admgrFetch();
}
function admgrCopyModal() {
  const { camps, ads } = admgrRows();
  if (!admgr.copyPick) admgr.copyGroups = null;   // 광고 탭에서 연 경우 — 승격 후보에서 남은 상품 묶음은 버림
  const picked = admgr.copyPick || ads.filter(a => admgr.selAds.has(a.id));   // copyPick: 승격 후보 모달에서 넘어온 테스트 광고 (계층 데이터에 없어도 복사)
  if (!picked.length) { toast('복사할 광고를 먼저 체크하세요'); return; }
  const cid = admgr.copyCamp && camps.some(c => c.id === admgr.copyCamp) ? admgr.copyCamp : (camps[0] || {}).id;
  admgr.copyCamp = cid;
  const camp = camps.find(c => c.id === cid) || { adsets: [] };
  /* 세트 목록은 서버에서 따로 받는다 — 꺼진 캠페인 안의 세트는 화면 데이터(활성만)에 없어서 "세트가 없어요"로 보이던 문제 (2026-09-16) */
  admgr.copySets = admgr.copySets || {};
  const cached = admgr.copySets[cid];
  if (cached === undefined) {
    admgr.copySets[cid] = null;   // 불러오는 중
    metaGet({ action: 'adsets', campaign_id: cid })
      .then(d => { admgr.copySets[cid] = d.rows || []; if ($('ag-copy-camp')) admgrCopyModal(); })
      .catch(e => { admgr.copySets[cid] = []; toast('광고세트 목록 실패: ' + e.message); if ($('ag-copy-camp')) admgrCopyModal(); });
  }
  const sets = cached || [];
  const loading = cached === null || cached === undefined;
  $('abm-title').textContent = `광고 복사 — ${picked.length}개`;
  $('abm-sub').style.display = 'none';
  const newMode = admgr.copyMode === 'new';
  const list = `<div style="font-size:.78rem;color:#374151;line-height:1.7;max-height:24vh;overflow:auto;margin-bottom:12px;">
      ${picked.map(a => `· ${esc(admgrBase(a.name))} <span style="color:#9ca3af;">(${esc(admgrBase(a._setName))})</span>`).join('<br/>')}</div>
    <div class="filter-tabs" style="margin-bottom:10px;">
      <button class="filter-tab ${newMode ? '' : 'active'}" onclick="admgr.copyMode='set';admgrCopyModal()">기존 세트에 복사</button>
      <button class="filter-tab ${newMode ? 'active' : ''}" onclick="admgr.copyMode='new';admgrCopyModal()">새 상품 CBO 캠페인 만들기</button></div>`;
  if (newMode) {   // 상품 CBO (2026-10-16): 본뜰 캠페인 설정으로 새 CBO 캠페인 + 세트 1개(꺼짐) + 광고(켜짐) 복사 — PIN
    const guess = admgr.copyProduct || admgrBase(picked[0].name).split(/[_]| \d|\(/)[0].replace(/\s*-\s*사본.*$/, '').trim();
    const kindAll = admgr.copyKind === 'all', ymd = todayStr(0).replace(/-/g, '').slice(2);   // 종합 CBO: 캠페인 하나, 이름 종합CBO_날짜 (2026-10-26 사용자 요청)
    $('abm-body').innerHTML = `${list}
    <div class="filter-tabs" style="margin-bottom:8px;">
      <button class="filter-tab ${kindAll ? '' : 'active'}" onclick="admgr.copyKind='prod';admgrCopyModal()">상품 CBO <small class="ag-muted">상품마다 캠페인</small></button>
      <button class="filter-tab ${kindAll ? 'active' : ''}" onclick="admgr.copyKind='all';admgrCopyModal()">종합 CBO <small class="ag-muted">캠페인 하나 · 종합CBO_${ymd}</small></button></div>
    <div style="display:flex;flex-direction:column;gap:8px;">
      <label style="font-size:.76rem;font-weight:700;color:#4b5563;">본뜰 캠페인 <span style="font-weight:400;color:#9ca3af;">(목표·입찰·타겟·노출 위치·전환 이벤트를 그대로)</span>
        <select class="inp" id="ag-copy-model" style="width:100%;margin-top:4px;" onchange="admgr.copyCamp=this.value">
          ${camps.map(c => `<option value="${c.id}" ${c.id === cid ? 'selected' : ''}>${esc(admgrBase(c.name))}${c.budget ? ' · CBO' : ''}${c.status === 'ACTIVE' ? '' : ' (꺼짐)'}</option>`).join('')}</select></label>
      ${kindAll ? `<div style="font-size:.76rem;font-weight:700;color:#4b5563;">캠페인 이름: 종합CBO_${ymd} <span style="font-weight:400;color:#9ca3af;">— 체크한 광고 ${picked.length}개가 세트 하나에 들어가요</span></div>`
      : admgr.copyGroups && admgr.copyGroups.length > 1 ? `<div style="font-size:.76rem;font-weight:700;color:#4b5563;">상품 ${admgr.copyGroups.length}개 → 캠페인 ${admgr.copyGroups.length}개를 따로 만들어요 <span style="font-weight:400;color:#9ca3af;">— 상품CBO_상품명_${todayStr(0).replace(/-/g, '').slice(2)}</span>
        <div style="font-weight:400;margin-top:4px;line-height:1.7;">${admgr.copyGroups.map(g => `· ${esc(g.product)} <span style="color:#9ca3af;">(광고 ${g.ads.length}개)</span>`).join('<br/>')}</div></div>`
      : `<label style="font-size:.76rem;font-weight:700;color:#4b5563;">상품명 <span style="font-weight:400;color:#9ca3af;">— 캠페인 이름: 상품CBO_상품명_${todayStr(0).replace(/-/g, '').slice(2)}</span>
        <input class="inp" id="ag-copy-prod" value="${esc(guess)}" style="width:100%;margin-top:4px;" oninput="admgr.copyProduct=this.value" /></label>`}
      <label style="font-size:.76rem;font-weight:700;color:#4b5563;">캠페인 일예산 (원)${!kindAll && admgr.copyGroups && admgr.copyGroups.length > 1 ? ' <span style="font-weight:400;color:#9ca3af;">— 캠페인마다 같은 금액</span>' : ''}
        <input class="inp" id="ag-copy-budget" type="text" inputmode="numeric" value="${admgr.copyBudget || ''}" placeholder="예: 100000" style="width:100%;margin-top:4px;" oninput="admgr.copyBudget=this.value" /></label>
    </div>
    <div style="font-size:.7rem;color:#9ca3af;margin-top:10px;line-height:1.6;">캠페인·광고세트는 <b>꺼진 상태</b>, 광고는 <b>켜진 상태</b>로 만들어요 — 세트를 켜면 바로 게재돼요 · 같은 소재는 하나만 들어가요<br/>원본 세트 이름 뒤에 [→캠페인명] 표시가 붙어요</div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px;">
      <button class="btn-ghost" onclick="closeModal('admgr-budget-modal')">취소</button>
      <button class="btn-analyze" id="ag-copy-go" onclick="admgrCampCopyRun()"><i class="fa-solid fa-lock" style="font-size:.7em;margin-right:4px;"></i> 캠페인 만들기</button></div>`;
    $('admgr-budget-modal').classList.add('show');
    return;
  }
  $('abm-body').innerHTML = `${list}
    <div style="display:flex;flex-direction:column;gap:8px;">
      <label style="font-size:.76rem;font-weight:700;color:#4b5563;">캠페인
        <select class="inp" id="ag-copy-camp" style="width:100%;margin-top:4px;" onchange="admgr.copyCamp=this.value;admgrCopyModal()">
          ${camps.map(c => `<option value="${c.id}" ${c.id === cid ? 'selected' : ''}>${esc(admgrBase(c.name))}${c.status === 'ACTIVE' ? '' : ' (꺼짐)'}</option>`).join('')}</select></label>
      <label style="font-size:.76rem;font-weight:700;color:#4b5563;">광고세트
        <select class="inp" id="ag-copy-set" style="width:100%;margin-top:4px;">
          ${loading ? '<option value="">불러오는 중…</option>' : sets.length ? sets.map(x => `<option value="${x.id}">${esc(admgrBase(x.name))}${x.status === 'ACTIVE' ? '' : ' (꺼짐)'}</option>`).join('') : '<option value="">(이 캠페인에 광고세트가 없어요)</option>'}</select></label>
    </div>
    <div style="font-size:.7rem;color:#9ca3af;margin-top:10px;line-height:1.6;">복사한 광고는 <b>꺼진 상태</b>로 만들어져요 · 같은 소재가 이미 있으면 건너뛰고 알려드려요<br/>원본 세트 이름 뒤에 <b>[→${esc(admgrBase(camp.name || ''))}]</b> 표시가 붙어요 (메타 광고관리자에도 보여요)</div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px;">
      <button class="btn-ghost" onclick="closeModal('admgr-budget-modal')">취소</button>
      <button class="btn-analyze" id="ag-copy-go" onclick="admgrCopyRun()" ${sets.length ? '' : 'disabled'}>${loading ? '불러오는 중…' : '복사'}</button></div>`;
  $('admgr-budget-modal').classList.add('show');
}
async function admgrCopyRun() {
  const setId = ($('ag-copy-set') || {}).value || '';
  const camps = admgrRows().camps, ads = admgr.copyPick || admgrRows().ads.filter(a => admgr.selAds.has(a.id));
  const camp = camps.find(c => c.id === admgr.copyCamp);
  if (!setId || !ads.length || !camp) return;
  const btn = $('ag-copy-go'); btn.disabled = true; btn.textContent = '복사 중…';
  try {
    const d = await sbCall('meta-upload', { action: 'ad_copy' }, { ads: ads.map(a => a.id), adset_id: setId });
    let marked = 0;
    const campName = admgrBase(camp.name);
    const bySet = new Map();   // 원본 세트 → 이름 (복사 성공분만 표시)
    for (const c of (d.created || [])) { const a = ads.find(x => x.id === c.id); if (a) bySet.set(a._setId, a._setName); }
    const items = [];
    for (const [sid, sname] of bySet) {
      const { camps: has } = admgrMarkParse(sname);
      if (has.includes(campName)) continue;
      items.push({ id: sid, name: admgrMarkName(sname, [...has, campName]) });
    }
    if (items.length) { const r = await sbCall('meta-upload', { action: 'adset_rename' }, { items }); marked = r.ok || 0; }
    admgr.selAds.clear(); admgr.mSelect = false; admgr.copyPick = null; admgr.copyGroups = null;   // 폰 선택모드였다면 동작 완료로 나감 (B)
    const tgt = (admgr.copySets && admgr.copySets[admgr.copyCamp] || []).find(x => x.id === setId) || admgrRows().sets.find(x => x.id === setId) || {};
    admgrCopyResult(d, campName, admgrBase(tgt.name || ''), marked, [...bySet.keys()]);
    admgrFetch();
  } catch (e) {
    btn.disabled = false; btn.textContent = '복사';
    toast('복사 실패: ' + e.message);
  }
}
async function admgrCampCopyRun() {
  const w = admgr.write;
  if (!w.pin) { admgrPinPrompt(() => admgrCampCopyRun()); return; }
  const ads = admgr.copyPick || admgrRows().ads.filter(a => admgr.selAds.has(a.id));
  const kindAll = admgr.copyKind === 'all', multi = !kindAll && admgr.copyGroups && admgr.copyGroups.length > 1;
  const modelId = ($('ag-copy-model') || {}).value || admgr.copyCamp, product = (multi || kindAll) ? '' : (($('ag-copy-prod') || {}).value || '').trim();
  const budget = Number(String(($('ag-copy-budget') || {}).value || '').replace(/[^\d]/g, ''));
  if (!ads.length || !modelId) return;
  if (!multi && !kindAll && !product) { toast('상품명을 입력하세요'); return; }
  if (!(budget >= 1000)) { toast('캠페인 일예산을 입력하세요 (1,000원 이상)'); return; }
  const btn = $('ag-copy-go'); btn.disabled = true; btn.textContent = '만드는 중…';
  const groups = multi ? admgr.copyGroups : [{ product, ads }];   // 상품마다 캠페인 하나씩 (2026-10-26) · 종합 CBO는 묶지 않고 하나
  try {
    const all = { created: [], skipped: [], failed: [] }, names = [], srcSets = new Set(); let marked = 0;
    for (const g of groups) {
      if (groups.length > 1) btn.textContent = `만드는 중… ${names.length + 1}/${groups.length} ${g.product}`;
      let d;
      try { d = await sbCall('meta-upload', { action: 'campaign_copy' }, { pin: w.pin, model_campaign_id: modelId, product: g.product, kind: kindAll ? 'all' : 'prod', daily_budget: budget, ads: g.ads.map(a => a.id) }); }
      catch (e) { if (/PIN/.test(e.message)) throw e; all.failed.push({ id: '', name: `${g.product} 캠페인`, error: e.message }); continue; }   // 한 상품이 실패해도 다음 상품은 계속
      names.push(d.name);
      for (const c of (d.created || [])) { const a = g.ads.find(x => x.id === c.id); all.created.push({ ...c, name: `${c.name} → ${d.name}` }); if (a) srcSets.add(a._setId); }
      (d.skipped || []).forEach(x => all.skipped.push(x)); (d.failed || []).forEach(x => all.failed.push({ ...x, name: `${x.name || x.id} (${d.name})` }));
      const bySet = new Map(); for (const c of (d.created || [])) { const a = g.ads.find(x => x.id === c.id); if (a) bySet.set(a._setId, a._setName); }
      const items = []; for (const [sid, sname] of bySet) { const { camps: has } = admgrMarkParse(sname); if (!has.includes(d.name)) items.push({ id: sid, name: admgrMarkName(sname, [...has, d.name]) }); }
      if (items.length) { try { const r = await sbCall('meta-upload', { action: 'adset_rename' }, { items }); marked += r.ok || 0; } catch { /* 표시만 실패 */ } }
    }
    admgr.selAds.clear(); admgr.mSelect = false; admgr.copyProduct = ''; admgr.copyBudget = ''; admgr.copyPick = null; admgr.copyGroups = null;
    admgrCopyResult(all, names.length > 1 ? `상품CBO ${names.length}개 만듦` : (names[0] || (kindAll ? '종합CBO' : '상품CBO')), (names.length > 1 ? names.join(' · ') : names[0] || '') + ' (캠페인·세트 꺼짐 · 광고 켜짐)', marked, [...srcSets]);
    admgrFetch();
  } catch (e) {
    btn.disabled = false; btn.textContent = '캠페인 만들기';
    if (/PIN/.test(e.message)) admgrPinInvalidate();
    toast('캠페인 만들기 실패: ' + e.message);
  }
}
function admgrCopyResult(d, campName, setName, marked, srcSets) {   // srcSets: 복사 성공한 광고의 원본 테스트 세트 id — 예산 1,000원 임시 저장 버튼 (2026-10-23 ⑦)
  const ok = (d.created || []), skip = (d.skipped || []), bad = (d.failed || []);
  const src = (srcSets || []).filter(id => admgrRows().sets.some(s => s.id === id && s.status === 'ACTIVE' && s.budget > 1000));
  const line = (t, c) => `<div style="display:flex;gap:8px;padding:3px 0;border-bottom:1px solid #f3f4f6;font-size:.78rem;"><span style="flex:none;color:${c};font-weight:800;">${c === '#15803d' ? '✓' : c === '#b45309' ? '!' : '✗'}</span><span style="min-width:0;">${t}</span></div>`;
  $('abm-title').textContent = '광고 복사 결과';
  $('abm-sub').style.display = 'none';
  $('abm-body').innerHTML = `
    <div style="font-size:.82rem;font-weight:800;color:#1e1b4b;margin-bottom:8px;">${esc(campName)} · ${esc(setName)}</div>
    <div style="font-size:.8rem;color:#374151;margin-bottom:10px;">복사 <b style="color:#15803d;">${ok.length}</b>개${skip.length ? ` · 건너뜀 <b style="color:#b45309;">${skip.length}</b>개` : ''}${bad.length ? ` · 실패 <b style="color:#dc2626;">${bad.length}</b>개` : ''}${marked ? ` · 원본 세트 ${marked}개에 표시` : ''}</div>
    <div style="max-height:40vh;overflow:auto;">
      ${ok.map(x => line(`${esc(x.name)} <span style="color:#9ca3af;">— ${String(campName).startsWith('상품CBO_') ? '켜진 상태로 넣었어요 (세트는 꺼짐)' : '꺼진 상태로 만들었어요'}</span>`, '#15803d')).join('')}
      ${skip.map(x => line(`${esc(x.name)} <span style="color:#b45309;">— 이미 같은 소재가 있어요${x.existing ? ` (${esc(x.existing)})` : ''}</span>`, '#b45309')).join('')}
      ${bad.map(x => line(`${esc(x.id)} <span style="color:#dc2626;">— ${esc(String(x.error || '실패'))}</span>`, '#dc2626')).join('')}</div>
    <div style="font-size:.7rem;color:#9ca3af;margin-top:10px;">복사본은 꺼져 있어요 — 메타나 이 화면의 켜기/끄기로 켜주세요</div>
    ${src.length ? `<div style="margin-top:10px;padding:8px 10px;border:1px solid #fde68a;background:#fffbeb;border-radius:8px;font-size:.76rem;color:#92400e;">같은 소재가 테스트 세트에서도 돌고 있어요 — <button class="btn-ghost" style="padding:3px 10px;font-size:.74rem;" onclick="admgrPromoCut(${esc(JSON.stringify(src))})">원본 테스트 세트 ${src.length}개 예산 1,000원 임시 저장</button></div>` : ''}
    <div style="display:flex;justify-content:flex-end;margin-top:12px;"><button class="btn-analyze" onclick="closeModal('admgr-budget-modal')">확인</button></div>`;
  $('admgr-budget-modal').classList.add('show');
}
async function admgrMarkerSync() {
  if (ACCT) return;   // 일본 = 보기 전용 (세트 이름을 고치는 동작)   // 표시 정리 — 복사본이 꺼졌거나 사라졌으면 세트 이름의 표시를 뗀다. 새로고침할 때마다(연타는 30초 막음 — 2026-09-16 사용자 지정)
  if (admgr.demo || !admgrCfg()) return;
  if (Date.now() - Number(lsGet('adc_admgr_marksync', 0)) < 30 * 1000) return;
  lsSet('adc_admgr_marksync', Date.now());
  try { const d = await sbCall('meta-upload', { action: 'marker_sync' }, {}); if (d && d.cleared) admgrFetch(); } catch { /* 권한 없음 등 무시 */ }
}
function admgrRowClick(ev, kind, id) {
  if (ev.target.closest('button, a, input, select, label, .mtg, .ag-chev, td [onclick]')) return;   // tr 자신의 onclick은 제외 대상이 아님
  if (!ev.shiftKey && window.getSelection && String(window.getSelection()).length) return;   // 글자 드래그 복사 중이면 무시
  (kind === 'camp' ? admgrToggleCamp : admgrToggleSet)(id, ev);
}
function admgrRowToggle(btn) {
  const d = btn.closest('tr').nextElementSibling;
  if (d && d.classList.contains('ag-detail')) { d.classList.toggle('open'); btn.classList.toggle('on', d.classList.contains('open')); }
}
/* ═══ 소재가 들어간 캠페인 표시 (2026-09-16) — 광고세트 이름 뒤 " [→캠페인명]". Meta 이름에 그대로 들어가고, 화면에서는 배지로 보여준다 ═══ */
const AG_MARK = /\s*\[→([^\]]+)\]/g;
function admgrMarkParse(name) {
  const camps = [];
  const base = String(name || '').normalize('NFC').replace(AG_MARK, (m, c) => { camps.push(c.trim()); return ''; }).trim();
  return { base, camps };
}
const admgrMarkName = (name, camps) => admgrMarkParse(name).base + camps.map(c => ` [→${c}]`).join('');
const admgrMarkBadges = name => admgrMarkParse(name).camps.map(c => `<span class="ag-mark" title="이 소재가 들어간 캠페인 — 그 캠페인에서 꺼지면 표시도 사라져요">⧉ ${esc(c)}</span>`).join('');
const admgrBase = name => admgrMarkParse(name).base || '(이름 없음)';
const admgrMobile = () => window.innerWidth <= 768;
function admgrRuleFold(html) { return admgrMobile() ? `<details class="m-rule"><summary>규칙 보기</summary>${html}</details>` : html; }   // 폰: 후보 창의 긴 규칙 설명은 접어 둔다 (화면 절반을 차지했음 · 2026-11-13)
let admgrMobileWas = null;
window.addEventListener('resize', () => {   // 폰↔데스크톱 경계를 넘을 때만 다시 그림 (데스크톱 표는 이 이벤트로 안 건드림)
  const now = admgrMobile();
  if (admgrMobileWas === null) { admgrMobileWas = now; return; }
  if (now !== admgrMobileWas) { admgrMobileWas = now; if (admgr.data && ['camp', 'set', 'ad'].includes(admgr.view)) renderAdmgr(true); }
});

/* ═══ 폰 롱프레스 선택 모드 (2026-09-18 스펙 B) — 카드를 500ms 누르고 있으면 선택 모드 진입 + 그 카드 선택.
   손가락이 10px 넘게 움직이면(스크롤 포함) 취소. 롱프레스가 실제로 발동하면 뒤이어 오는 합성 click 1번은 무시(그대로 두면 방금 켠 선택이 곧바로 꺼짐) */
let admgrLP = null, admgrLPFired = false;
function admgrCardDown(ev, kind, id) {
  if (!admgrMobile() || admgr.mSelect) return;   // 이미 선택모드면 탭이 곧 토글이라 롱프레스 불필요
  const p = ev.touches ? ev.touches[0] : ev;
  admgrLP = { x: p.clientX, y: p.clientY, timer: setTimeout(() => { admgrLPFired = true; admgrLP = null; admgrSelectEnter(kind, id); setTimeout(() => { admgrLPFired = false; }, 600); }, 500) };
}
function admgrCardMove(ev) {
  if (!admgrLP) return;
  const p = ev.touches ? ev.touches[0] : ev;
  if (Math.hypot(p.clientX - admgrLP.x, p.clientY - admgrLP.y) > 10) admgrCardCancel();
}
function admgrCardCancel() { if (admgrLP) { clearTimeout(admgrLP.timer); admgrLP = null; } }
function admgrCardClick(ev, kind, id) {   // 카드 탭 — 선택모드면 토글, 아니면 광고 카드는 미리보기(기존 동작 유지)
  if (admgrLPFired) { admgrLPFired = false; return; }
  if (admgr.mSelect) { admgrSelToggle(kind, id); return; }
  if (kind === 'ad') showMetaPreview(id);
}
function admgrCardOpen(id) {   // 카드 펼치기 — 다시 그려도 펼친 상태 유지 (2026-09-18)
  admgr.mOpen = admgr.mOpen || new Set();
  const on = !admgr.mOpen.has(id);
  if (on) admgr.mOpen.add(id); else admgr.mOpen.delete(id);
  const c = document.querySelector(`#sec-admgr .mcard[data-id="${id}"]`); if (!c) return;
  c.classList.toggle('open', on);
  const b = c.querySelector('.mc-exp'); if (b) { b.classList.toggle('on', on); b.innerHTML = `<i class="fa-solid fa-chevron-${on ? 'up' : 'down'}"></i>`; }
}
function admgrSelToggle(kind, id) { (kind === 'camp' ? admgrToggleCamp : kind === 'set' ? admgrToggleSet : admgrToggleAd)(id); }
function admgrSelectEnter(kind, id) {
  if (!lsGet('adc_admgr_lphint', false)) { toast('카드를 길게 누르면 선택 모드'); lsSet('adc_admgr_lphint', true); }
  admgr.mSelect = true;
  admgrSelToggle(kind, id);   // 내부에서 renderAdmgr(true) 호출
}
function admgrSelectExit() { admgr.mSelect = false; admgrClearSel(); }   // ✕ 닫기 — 선택도 전부 해제
/* 선택 모드 상단 바 — 기존 상단 컨트롤(도구바·필터·탭)을 CSS로 숨기고 이 자리에 표시 */
function admgrSelBarHtml() {
  const kind = admgr.view === 'camp' ? 'camp' : admgr.view === 'set' ? 'set' : 'ad';
  const set = kind === 'camp' ? admgr.selCamps : kind === 'set' ? admgr.selSets : admgr.selAds;
  return `<div class="ag-selbar">
    <button class="ag-selbar-x" onclick="admgrSelectExit()" aria-label="닫기"><i class="fa-solid fa-xmark"></i></button>
    <b>${set.size}개 선택됨</b>
    <button class="ag-selbar-all" onclick="admgrSelAllDisp()">전체 선택</button>
  </div>`;
}
/* 선택 모드 하단 동작 패널 — 폰 탭바(.mnav) 대신 뜨는 자리. 전부 기존 함수 재사용 */
function admgrSelPanelHtml() {
  const w = admgr.write, R = admgr.data ? admgrRows() : { sets: [] };
  const items = [];
  if (admgr.view === 'camp') items.push(['fa-layer-group', '세트 보기', "admgrSetView('set')"]);
  if (admgr.view === 'set' && ACCT) items.push(['fa-eye', '광고 보기', "admgrSetView('ad')"]);   // 일본 = 보기 전용: 이동만
  else if (admgr.view === 'set') {
    if ([...admgr.selSets].some(id => { const r = R.sets.find(x => x.id === id); return r && admgrIsTest(r); })) items.push(['fa-flag-checkered', '테스트 종료', 'admgrTestEndModal()']);
    items.push(['fa-ellipsis', '더보기', 'admgrSelMoreMenu(event)']);
  }
  if (admgr.view === 'ad' && !ACCT) items.push(['fa-copy', '광고 복사', 'admgrCopyModal()']);
  return `<div class="ag-selpanel">${items.map(([ic, label, fn]) => `<button onclick="${fn}"><i class="fa-solid ${ic}"></i><span>${label}</span></button>`).join('')}</div>`;
}
function admgrSelMoreMenu(ev) {
  admgrPopAt(ev, `<div class="ag-menu">${agItem('fa-eye', '광고 보기', "admgrSetView('ad')")}${agItem('fa-star', '베스트 담기', 'admgrBestAdd()')}<div class="ag-menu-sep">만든 사람 지정</div>${admgrMakerAssignItems()}</div>`, 200);
}
/* 선택 아닌 상태에서 상위 선택이 필터로 남아 있을 때(D) — 다크 액션바 대신 알림줄 하나 + 해제 버튼 */
function admgrFNoticeHtml(name, n) {
  return `<div class="ag-fnotice"><span class="ag-fpill">${esc(name)}${n > 1 ? ` 외 ${n - 1}개` : ''} 만 보는 중</span><button onclick="admgrClearSel()" aria-label="보기 해제"><i class="fa-solid fa-xmark"></i></button></div>`;
}

/* ═══ 마진(상품 매칭) — '오늘의 판정'(÷10 · 증액 검토 · 예상 마감)은 2026-11-02에 뺌: 당일 숫자로 줄이지 않고(.insight-tmp/cut-hourly2.mjs), 증액은 당일 증액 칩(admgrTodayUpOf)이 맡는다 ═══
   마진 = 판매가 − 공급가×1.1 (카페24 상품, 세트명에 상품명이 들어간 것으로 매칭 — 가장 긴 이름 우선) · 세트별 수동 입력이 있으면 그것 우선 */
/* 이름 비교 키: 한글·영문·숫자만 남긴다 (공백·_·/ 무시 — "덴버 라운드/브이넥" ↔ "덴버 라운드_브이넥") */
/* ⚠ normalize('NFC') 필수 — 맥에서 파일명으로 만든 세트명은 한글이 자모 분리형(NFD)이라 그대로 비교하면 [가-힣]에 안 걸려 매칭 0 (2026-09-07 실사례: '안스 후드 집업 … 다나스토리') */
const admgrNorm = s => String(s || '').normalize('NFC').toLowerCase().replace(/[^0-9a-z가-힣]/g, '');
/* 카페24 상품명 핵심: 앞뒤 괄호 설명 "(자체제작,2사이즈) … (3 colors)"를 전부 벗긴 뒤 키로 (원본 paKey 규칙) */
const admgrProdKey = name => admgrNorm(String(name || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' '));
let admgrPI = null;
function admgrProdIdx() {   // 상품 인덱스 (긴 핵심명 먼저 → 부분 겹침 오매칭 방지) — products 배열이 바뀔 때만 재계산
  if (!admgrPI || admgrPI.src !== admgr.products) {
    admgrPI = { src: admgr.products, list: (admgr.products || []).map(p => ({ ...p, n: admgrProdKey(p.name) })).filter(p => p.n.length >= 3).sort((a, b) => b.n.length - a.n.length) };
  }
  return admgrPI.list;
}
/* 받아 둔 상품 목록이 6시간 넘었으면 다시 받는다 (2026-12-16) — 전엔 브라우저에 한 번 저장되면 계속 그 목록만 써서, 그 뒤 나온 신상품 세트가 '연결 안 됨'으로 빠지고
   상품 보드 '광고 안 하는 판매 상위'에 "광고 있을 수도"로 나왔음. 실패하면 옛 목록을 그대로 쓰고 10분 뒤 다시 시도 */
const admgrProdStale = (now = Date.now()) => !admgr.products || ((now - (lsGet('adc_admgr_products2_at', 0) || 0) > 6 * 3600e3 || lsGet('adc_admgr_aliases', null) == null) && now - (admgr.productsTriedAt || 0) > 10 * 60e3);   // 이름 기록(aliases)을 한 번도 안 받은 브라우저도 다시
async function admgrLoadProducts() {
  admgr.productsLoading = true; admgr.productsTriedAt = Date.now();
  try {
    // 소재 등록 때 저장된 '이름 → 상품' 기록도 같이 (2026-12-16) — 상품 보드가 상품명이 나중에 바뀐 세트를 잇는 데 쓴다. 못 받아도 상품 목록은 그대로 진행
    const [prod, al] = await Promise.all([perfApi({ action: 'products' }), typeof uplCall === 'function' ? uplCall({ action: 'aliases' }).catch(() => null) : null]);
    const rows = prod.rows || [];
    if (al && al.rows) admgr.aliases = al.rows.map(a => ({ k: a.core_name, no: a.product_no }));
    lsSet('adc_admgr_aliases', admgr.aliases || []);   // 못 받았어도 저장 — '한 번도 안 받음'으로 남아 10분마다 다시 받지 않게
    admgr.products = rows.filter(p => p.name && p.price > 0).map(p => ({ no: p.product_no, name: p.name, price: p.price, supply: p.supply_price || 0 }));
    lsSet('adc_admgr_products2', admgr.products);
    lsSet('adc_admgr_products2_at', Date.now());   // 받은 시각 — 인스타 게시물 상품 검색이 오래된 목록을 쓰지 않게 (2026-10-18)
  } catch (e) { toast('카페24 상품 가격 조회 실패: ' + e.message); }
  admgr.productsLoading = false; renderAdmgr(true);
}
function admgrMarginOf(r) {
  const manual = admgr.margins[r.id];
  if (manual > 0) return { m: manual, src: '직접 입력' };
  const n = admgrNorm(r.name);
  const p = admgrProdIdx().find(p => n.includes(p.n));
  if (!p) return { m: null, src: '' };
  if (!p.supply) return { m: null, src: p.name + ' (공급가 없음)' };
  return { m: Math.round(p.price - p.supply * 1.1), src: `${p.name} · 판매가 ${comma(p.price)} − 공급가 ${comma(p.supply)}×1.1` };
}
const admgrIsTest = r => /test/i.test(String(r.name || '').normalize('NFC'));
/* 역할 보기 (2026-10-26 사용자 승인) — 테스트 = 세트 예산 캠페인 안 _test 세트 · 운영 = 그 캠페인 안 test 없는 세트 · CBO = 캠페인 예산 있는 캠페인(리타겟팅 포함). 광고는 세트를 따라간다 */
function admgrRoleOf(r) {
  if (r.adsets) return (r.budget > 0 || r.budget_life > 0) ? 'cbo' : 'ops';   // 캠페인 행
  return r._cbo ? 'cbo' : (r._test != null ? r._test : admgrIsTest(r)) ? 'test' : 'ops';
}
function admgrRolePass(r, role) { if (role === 'all') return true; const k = admgrRoleOf(r); return r.adsets && role !== 'cbo' ? k !== 'cbo' : k === role; }
function admgrRoleSet(k) {
  admgr.role = k; admgr.judgeFilter = 'all';   // 운영 역할의 기본 정렬(예상 마감 높은 순)은 admgrCmp가 열 정렬 없을 때 알아서
  renderAdmgr(true);
}
function admgrJudgeSet(k) { admgr.judgeFilter = k; renderAdmgr(true); }
function admgrAdFilter(k) { admgr.judgeFilter = k; admgr.view = 'ad'; renderAdmgr(); }   // CBO 할 일 칩: 광고 탭에서 그 광고만 (2026-10-26)
function admgrMarginEdit(id) {   // 브라우저 prompt() 대신 모달 (2026-09-14)
  const r = admgrRows().sets.find(x => x.id === id); if (!r) return;
  const cur = admgrMarginOf(r);
  admgrConfirmModal('마진 직접 입력', `<div style="font-weight:700;color:#1e1b4b;margin-bottom:8px;">${esc(r.name)}</div>
    <input id="ag-margin-inp" class="inp" type="text" inputmode="numeric" value="${cur.m > 0 ? cur.m : ''}" placeholder="판매가 − 원가 (원)" style="width:100%;" />
    <div style="font-size:.72rem;color:#9ca3af;margin-top:6px;">비우면 카페24 자동 계산으로 돌아가요${cur.src ? ' · 현재: ' + esc(cur.src) : ''}</div>`, '저장', () => {
    const n = Math.round(Number(String(($('ag-margin-inp') || {}).value || '').replace(/[^0-9]/g, '')));
    if (n > 0) admgr.margins[id] = n; else delete admgr.margins[id];
    lsSet('adc_admgr_margin', admgr.margins); renderAdmgr(true);
  });
  setTimeout(() => { const i = $('ag-margin-inp'); if (i) i.focus(); }, 0);
}
/* 증액 기록·되돌리기 — shared_state 'fast_boost' {items:{adset_id:{from,to,day,name}}}: 당일 증액(아래)이 올린 세트를 적고, 3일 쉼(admgrFastRecent)과 올린 뒤 이틀 ROAS 550% 미만 '되돌리기'(admgrFastRevertOf)에 쓴다.
   3일 규칙 빠른 증액(5만↓ · 3일 6건↑ · ROAS 1000%↑)은 2026-11-02 당일 증액으로 대체해 뺌. 게시 안 했거나 그 뒤 손으로 바꾼 세트는 지금 예산≠to라 되돌리기에서 제외 */
const ADMGR_FAST = { revertRoas: ADMGR_ROAS.keep };   // 올린 뒤 이틀 ROAS 이 선 미만이면 되돌리기
/* 판정에서 빼는 날 (2026-11-12 사용자 요청): 11/11~12는 규칙 밖으로 손 운영한 날(Meta에서 직접 3~10배 증액·일괄 감액).
   최근 7일·3일(예산 조정 후보·당일 증액 표본·되돌리기·7일/3일 열)을 이 날을 건너뛴 '깨끗한 날' 7개·3개로 센다. 창에서 벗어나면(11/20~) 저절로 영향 없음 */
const ADMGR_SKIP_DAYS = ['2026-11-11', '2026-11-12'];
function admgrSkipHit(n, today = todayStr(0), skip = ADMGR_SKIP_DAYS) { return skip.some(d => d >= admgrShiftDay(today, -n) && d <= admgrShiftDay(today, -1)); }   // 어제까지 n일 창에 뺄 날이 걸리나
function admgrCleanDays(n, today = todayStr(0), skip = ADMGR_SKIP_DAYS) {   // 어제부터 거꾸로 깨끗한 날 n개 (오름차순)
  const out = []; for (let d = admgrShiftDay(today, -1); out.length < n; d = admgrShiftDay(d, -1)) if (!skip.includes(d)) out.push(d);
  return out.reverse();
}
function admgrDayRanges(days) {   // 이어진 날끼리 묶어 [{since, until}]
  const R = []; for (const d of days) { const L = R[R.length - 1]; if (L && admgrShiftDay(L.until, 1) === d) L.until = d; else R.push({ since: d, until: d }); }
  return R;
}
const ADMGR_SUM_KEYS = ['spend', 'value', 'clicks', 'value_1d', 'value_7d', 'purchases', 'purchases_1d', 'purchases_7d', 'purchases_1dv'];
function admgrHierMerge(list) {   // 기간 여러 개의 계층을 하나로 — 지표는 더하고 나머지 칸(상태·예산·이름)은 나중 기간 것
  const merge = (arrs, kid) => { const by = new Map();
    for (const arr of arrs) for (const n of arr || []) { const t = by.get(n.id);
      if (!t) { by.set(n.id, { ...n, _parts: [n] }); continue; }
      const sums = {}; for (const k of ADMGR_SUM_KEYS) if (t[k] != null || n[k] != null) sums[k] = (t[k] || 0) + (n[k] || 0);
      t._parts.push(n); Object.assign(t, n, sums); }
    return [...by.values()].map(t => { const parts = t._parts; delete t._parts; if ('roas' in t) t.roas = t.spend > 0 ? (t.value || 0) / t.spend : 0;
      if (kid && parts.some(q => q[kid])) t[kid] = merge(parts.map(q => q[kid]), kid === 'adsets' ? 'ads' : null);
      return t; }); };
  return { ...list[list.length - 1], campaigns: merge(list.map(h => h.campaigns), 'adsets') };
}
async function admgrHierClean(n) {   // 깨끗한 최근 n일 계층 — 이어진 범위마다 한 번씩 받아 합침
  const hs = await Promise.all(admgrDayRanges(admgrCleanDays(n)).map(r => metaGet({ action: 'hierarchy', preset: 'custom', since: r.since, until: r.until })));
  return hs.length === 1 ? hs[0] : admgrHierMerge(hs);
}
admgr.fast = { days: null, at: 0, loading: false, failAt: 0, boost: null, ver: null };
async function admgrFastEnsure() {
  const F = admgr.fast;
  if (admgr.demo || !admgrCfg() || F.loading || (F.days && Date.now() - F.at < 30 * 60000) || Date.now() - F.failAt < 5 * 60000) return;
  F.loading = true;
  try {
    const ds = admgrCleanDays(3);   // 어제까지 꽉 찬 3일(판정에서 빼는 날은 건너뜀) — 날짜별로 받아 이틀(되돌리기)도 같이 쓴다 (서버 캐시)
    const [hs, st] = await Promise.all([Promise.all(ds.map(d => metaGet({ action: 'hierarchy', preset: 'custom', since: d, until: d }))),
      sbCall('client-log', { action: 'state_get', key: 'fast_boost' }).catch(() => null)]);
    F.days = hs.map(h => { const m = new Map(); for (const c of h.campaigns || []) for (const s of c.adsets || []) m.set(s.id, { sp: s.spend || 0, p: admgrPJ(s), v: admgrVJ(s) }); return m; });   // 세트 단위 (광고 목록은 500행에서 잘림)
    F.boost = (st && st.data) || { items: {} }; F.ver = (st && st.ver) || null; F.at = Date.now(); F.failAt = 0;
    renderAdmgr(true);
  } catch (e) { F.failAt = Date.now(); }   // 실패하면 5분 쉼
  F.loading = false;
}
function admgrFastSum(id, idx) { const F = admgr.fast; let sp = 0, p = 0, v = 0; for (const i of idx) { const x = F.days[i].get(id); if (x) { sp += x.sp; p += x.p; v += x.v || 0; } } return { sp, p, v, roas: sp > 0 ? v / sp : 0 }; }
/* 증액 기록 읽기·쓰기 (2026-12-07): 기록은 임시 저장 때 남는데, 올린 뒤 이틀이 지난 '되돌리기' 줄에서 [더 보기] +를 눌렀다 취소하면 새 기록(to ≠ 지금 예산)이 옛 기록을 덮어
   되돌리기 후보가 사라진다 → 덮기 전에 지금 예산과 맞는 기록을 prev로 달아 두고(admgrFastKeep), 읽을 때 지금 예산과 맞는 쪽을 쓴다(admgrFastItem) */
const admgrFastItem = r => { const b = admgr.fast.boost && admgr.fast.boost.items && admgr.fast.boost.items[r.id]; return b && r.budget !== b.to && b.prev && r.budget === b.prev.to ? b.prev : b; };
const admgrFastKeep = (old, budget) => { const b = old && old.to === budget ? old : old && old.prev && old.prev.to === budget ? old.prev : null; return b ? { prev: { from: b.from, to: b.to, day: b.day, name: b.name } } : {}; };
const admgrFastRecent = r => { const b = admgrFastItem(r); return !!(b && b.day >= todayStr(-2) && r.budget === b.to); };   /* 기록은 '임시 저장에 넣기' 때 남으므로 지금 예산이 올린 값(to)일 때만 올린 것으로 본다 — 임시 저장만 하고 게시 안 한 세트가 게시한 것처럼 3일 쉬던 문제 (2026-11-06 사용자 요청). 게시 뒤 손으로 또 바꾼 건 Meta 예산 이력(admgrHistMoved)이 잡는다 */   // 최근 3일 안에 2배 올린 세트 — 다음 날 또 2배(이틀에 4배)는 백테스트에 없던 길, 3일 뒤 되돌리기 판정까지 쉰다 (2026-11-01)
function admgrFastRevertOf(r) {   // 2배 올린 뒤 이틀이 지났고 그 이틀 ROAS가 550% 미만이면 {roas, from}
  const F = admgr.fast, b = admgrFastItem(r);
  if (!b || !F.days || r.budget !== b.to || b.day > todayStr(-3) || b.day < todayStr(-7)) return null;
  const s = admgrFastSum(r.id, [1, 2]); if (!(s.sp > 0)) return null;   // 이틀 지출 없음(꺼짐 등) — 판단 안 함
  return s.roas < ADMGR_FAST.revertRoas ? { ...s, from: b.from } : null;
}
/* 당일 증액 (2026-11-02 사용자 확정 — Desktop/클ㄹ드/답변-예산운영방식.md Q3): 11시에 한 번, 오늘 구매가 기준 건수 이상인 운영 세트를 올린다.
   기준 건수 = 일예산 2만당 1건(최소 2건), 14시부터는 +1건 · 7일 ROAS 450%↑(표본 = 예산 조정 후보와 같음) · 최근 3일 안 증액·감액 없음(fast_boost 기록·Meta 예산 이력)
   폭 = 2배, 일예산 10만↑은 +50%, 30만↑은 안 올림(기록상 40만↑ 세트 4건뿐). 11시 전엔 아직 신호가 아니고 17시 뒤엔 늘어난 몫 ROAS 424%라 11~17시에만 후보.
   근거(.insight-tmp): up3-k.mjs 오전 증액 늘어난 몫 — 증액 시점 구매 1건 591% · 2건 553% · 3건 541% · 4건↑ 499% (대부분 3만 미만 세트) / pace.mjs 11시 전 지출 38%,
   ROAS 450~700% 세트의 11시 기대 구매 2~3만 0.9 · 5~8만 2.2 · 8~12만 3.2건 → 기준 = 1.5배 / compound.mjs 7일 안 2·3번째 증액 다음 3일 608·594%(첫 599%), 증액 후 20~40만 620%.
   소액 세트(2026-11-05 사용자 확정): 일예산 2.5만↓은 하루 구매 1~3건·저녁 구매라 '오늘 2건(14시부터 3건)'을 거의 못 채움(11/2 켠 1.5만 세트 6개가 3일 900~2700%인데 증액 후보에 한 번도 못 듦, why-noup.mjs)
   → 어제까지 7일 구매 5건↑·ROAS 900%↑면 오늘 구매와 무관하게 후보(multi). small-good.mjs(5만 전에 5건 채운 소액 신규 세트): 900~1400% 25세트 다음 7일 555% · 1400%↑ 13세트 626%,
   900%↑ 중 지출 늘린 30세트 하루 1.5→5.3만에 597%·세트당 7일 공헌 41만 vs 그대로 둔 8세트 18만. 550~900%는 다음 7일 477%라 뺌.
   기록은 fast_boost와 같은 칸에 → 3일 쉼(admgrFastRecent)·되돌리기(올린 뒤 이틀 ROAS 550% 미만, admgrFastRevertOf)를 그대로 쓴다 */
const ADMGR_TODAY_UP = { minPur: 2, perWon: 20000, lateHour: 14, from: 11, to: 17, bigBudget: 100000, maxBudget: 300000, mul: 2, bigPlus: 1.5, smallBudget: 25000, smallPur: 5, streakPur: 6 };   // smallBudget·smallPur: 일예산 이 이하 세트는 7일 구매 이 건수↑·ROAS 900%↑(ADMGR_ROAS.up)면 오늘 구매 없이도 후보
const admgrKstHour = () => { const k = new Date(Date.now() + 9 * 3600e3); return k.getUTCHours() + k.getUTCMinutes() / 60; };
const admgrTodayNeed = (budget, hour = admgrKstHour()) => Math.max(ADMGR_TODAY_UP.minPur, Math.round(budget / ADMGR_TODAY_UP.perWon)) + (hour >= ADMGR_TODAY_UP.lateHour ? 1 : 0);
function admgrHist7(r, withToday = false) {   // 어제까지 7일(알림판 h7) — 표본 차면 {spend, p, roas}, 아니면 null
  /* withToday (2026-11-04 사용자 요청): 7일 표본이 모자라면 오늘(r)까지 합쳐서 본다 — 테스트 종료로 운영에 막 넘어온 세트는 1.5만씩 2~3일이라 7일이 2만/3건쯤이라 당일 증액에서 늘 빠졌다 */
  const h = typeof admgrAlert !== 'undefined' && admgrAlert.h7; if (!h || !h.campaigns) return null;
  const m = h._byId || (h._byId = new Map(h.campaigns.flatMap(c => (c.adsets || []).map(s => [s.id, s]))));
  const w = m.get(r.id); let spend = w ? (w.spend || 0) : 0, p = w ? admgrPJ(w) : 0, v = w ? admgrVJ(w) : 0, today = false;
  const ok = () => spend > 0 && (p >= ADMGR_ADJ.minPur || spend >= ADMGR_ADJ.minSpend);
  if (!ok() && withToday) { spend += r.spend || 0; p += admgrPJ(r); v += admgrVJ(r); today = true; }
  if (!ok()) return null;
  return { spend, p, roas: v / spend, today };
}
function admgrHistMoved(r, dir, back = 2) {   // Meta 예산 이력(알림판 adjHist)에 최근 3일 안 세트 예산 변경 — dir 1 증액 · -1 감액
  const H = typeof admgrAlert !== 'undefined' && admgrAlert.adjHist; if (!H) return false;
  const from = todayStr(-back), day = t => new Date(new Date(t).getTime() + 9 * 3600e3).toISOString().slice(0, 10);
  return H.some(e => e.level === 'adset' && e.object_id === r.id && e.old_value > 0 && e.new_value > 0 && (e.new_value - e.old_value) * dir > 0 && day(e.time) >= from && !(dir > 0 && admgrHolidayBackEv(e)));
}
/* 연휴 예산 되돌리기(낮춘 값 → 낮추기 전 값)는 증액이 아니다 — '올린 뒤 3일 쉼'에서 뺀다 (2026-12-23 사용자 승인).
   안 빼면 12/27 밤에 되돌린 세트 170여 개가 12/28·29 당일 증액 후보에서 통째로 빠진다. 기록은 admgrAlert.holiday = { 세트 id: [낮추기 전, 낮춘 값] } (admgr-budget.js 연휴 예산) */
function admgrHolidayBackEv(e) {
  const h = typeof admgrAlert !== 'undefined' && admgrAlert.holiday, v = h && h[e.object_id];
  return !!v && Math.round(e.old_value) === v[1] && Math.round(e.new_value) === v[0];
}
const admgrUpRecent = r => admgrFastRecent(r) || admgrHistMoved(r, 1);   // 최근 3일 안에 올린 적 — 대시보드 기록(fast_boost) 또는 Meta 예산 이력
/* 최근 3일 안에 줄인 적(절반·되돌리기 포함) → 당일 증액 후보에서 뺌 (2026-11-05 사용자 요청): 7일 규칙이 줄인 세트를 이틀 뒤 당일 구매로 다시 올리는 왕복이 11/2~11/5에 3건
   (하프넥 포근 니트 R1 10→5→10만 · 더블 런던 코트 R2 13→4→8만 · 양가죽 R1 5.5→11→5.5만) — .insight-tmp/dir-act.mjs */
const admgrCutRecent = r => admgrHistMoved(r, -1);
/* 오늘 이미 올린 세트 (2026-11-24 사용자 확정): 연속 우수는 3일 쉼이 없지만 같은 날 두 번은 안 올린다 — 11/23 스완 플리츠 R3가 09:56 1.5→3→6만 · 13:09 6→12만(하루 8배).
   올린 직후에도 후보로 남아 있었다 (.insight-tmp/todayup-dup.mjs). 다음 날부터는 다시 매일 후보 */
const admgrUpToday = r => { const b = admgrFastItem(r); return !!(b && b.day === todayStr(0) && r.budget === b.to) || admgrHistMoved(r, 1, 0); };
/* 연속 우수 (2026-11-06 사용자 요청): 어제까지 3일 매일 지출이 있고 매일 ROAS 900%↑(ADMGR_ROAS.up) · 3일 구매 6건↑ → 올린 뒤 3일 쉼 없이, 오늘 구매 건수와 무관하게 매일 후보.
   썸머 클레르 릴스1(5/1~5/7 거의 매일 자정 증액 3→7→10→13→20만, 하루도 925% 밑 없음)처럼 키우는 길 — 하루라도 900% 밑이면 일반 규칙(3일 쉼)으로 돌아간다. 감액 뒤 3일 쉼·30만 상한·되돌리기는 그대로.
   .insight-tmp/streak-bt.mjs (2026-06~09 운영 ABO 세트): 해당 91회·58세트 → 다음 날 660%·다음 3일 597%(전체 547%), 다음 날 지출이 1.5배↑로 는 22회 724%. 3일 합 900%(매일 조건 없음)는 612%, 매일 1100%는 30회뿐 */
function admgrStreakOf(r) {
  const F = admgr.fast; if (!F.days) return null;
  if (!F.days.every(m => { const x = m.get(r.id); return x && x.sp > 0 && x.v / x.sp >= ADMGR_ROAS.up; })) return null;
  const s = admgrFastSum(r.id, [0, 1, 2]); return s.p >= ADMGR_TODAY_UP.streakPur ? s : null;
}
function admgrTestGood(r) {   // 승격 후보 = 아직 _test인데 테스트 탭에서 우수(판정 또는 우수 추천)인 광고가 켜져 있는 세트 — 당일 증액을 운영 세트와 같은 기준으로 (2026-11-04 사용자 요청)
  const t = admgr.test; if (!t || !t.loaded) { if (t && !t.loading && !admgr.demo && admgrCfg() && typeof admgrTestFetch === 'function') admgrTestFetch(); return false; }   // 광고세트 탭에서 바로 들어오면 테스트 탭 데이터를 한 번 받는다
  const good = () => new Set(admgrTestRowSets().vis.filter(a => !a.gone && (a.st === 'good' || (admgrRecommend(a) || {}).k === 'good')).map(a => String(a.adset_id)));
  return (admgrTestGoodN ? (admgrTestGoodIds || (admgrTestGoodIds = good())) : good()).has(String(r.id));
}
/* 화면을 한 번 그리는 동안(admgrTestGoodHold 안)은 우수 세트 목록을 한 번만 만든다 (2026-12-07): 세트마다 admgrTestRowSets()를 다시 돌려 테스트 세트 115개 × 28ms = 한 번 그리는 데 2초,
   후보 창 [OFF]·[더 보기] 버튼을 누를 때마다 4초씩 멈췄다. 그리기가 끝나면 목록을 버려서 묵은 값이 남지 않는다 — 밖에서 부르면 예전처럼 매번 새로 계산 */
let admgrTestGoodIds = null, admgrTestGoodN = 0;
function admgrTestGoodHold(fn) { admgrTestGoodN++; try { return fn(); } finally { if (!--admgrTestGoodN) admgrTestGoodIds = null; } }
function admgrTodayUpOf(r, hour = admgrKstHour()) {   // 당일 증액 후보면 {k: 오늘 구매, need: 기준 건수, h7, to, test: 승격 후보(테스트 세트)}
  if (admgr.preset !== 'today' || hour >= ADMGR_TODAY_UP.to) return null;
  /* 11시 전(early)엔 오늘 구매를 안 보는 두 길(소액 7일 5건·900%↑ · 연속 우수)만 (2026-11-23 사용자 확정) — 11시 시작은 오늘 구매가 쌓이길 기다리려던 건데 이 둘은 어제까지 성적만 봐서
     아침 9시에 봐도 판정이 같다. 11/22 11~17시에 이미 후보였던 스완 플리츠 R3(7일 5건·1092%)가 창을 놓쳐 11/23 아침에도 안 보였다 (.insight-tmp/todayup-why.mjs) */
  const early = hour < ADMGR_TODAY_UP.from;
  if (r._cbo || r.status !== 'ACTIVE' || !(r.budget > 0) || r.budget >= ADMGR_TODAY_UP.maxBudget) return null;
  if (typeof admgrAlert === 'undefined' || !admgrAlert.adjHist) return null;   // Meta 예산 이력을 받기 전엔 3일 쉼을 확인할 수 없어 후보를 안 띄움 — 화면을 연 직후 몇 초 동안 쉬어야 할 세트 5개가 더 잡혀 알림이 16 → 11로 바뀌던 것 (2026-11-06)
  const test = admgrIsTest(r); if (test && !admgrTestGood(r)) return null;   // 테스트 세트는 우수(승격 후보)만
  /* 조회 의존·실판매 약한 세트(soft)는 클릭 기준으로 (2026-12-09): 오늘 구매 = 클릭 구매만 · 7일 ROAS 선(450%·소액 900%)은 클릭 ROAS도 넘어야 · 연속 우수는 클릭 ROAS 900%↑일 때만 */
  const U = ADMGR_TODAY_UP, soft = admgrSoftSet(r), k = soft ? admgrP7(r) : admgrPJ(r), need = admgrTodayNeed(r.budget, hour), streak = soft && soft.r7c < ADMGR_ROAS.up ? null : admgrStreakOf(r); let h7, multi = false;
  if (streak) h7 = { spend: streak.sp, p: streak.p, roas: streak.roas, d3: true };   // 연속 우수 — 3일 성적으로 표시
  else if (!early && k >= need) { h7 = admgrHist7(r, true); if (!h7 || h7.roas < ADMGR_ROAS.off || (soft && soft.r7c < ADMGR_ROAS.off)) return null; }   // 7일 표본 모자라면 오늘까지 합산(테스트 막 끝난 세트)
  else {   // 소액 세트는 오늘 구매가 모자라도 어제까지 7일 구매 5건↑·ROAS 900%↑면 후보 (2026-11-05 사용자 확정)
    h7 = r.budget <= U.smallBudget ? admgrHist7(r) : null; if (!h7 || h7.p < U.smallPur || h7.roas < ADMGR_ROAS.up || (soft && soft.r7c < ADMGR_ROAS.up)) return null; multi = true; }
  if (admgrCutRecent(r) || (streak ? admgrUpToday(r) : admgrUpRecent(r))) return null;   // 3일 안에 올렸거나 줄인 세트는 쉼 — 연속 우수는 올린 뒤에도 안 쉬지만 오늘 올린 건 내일부터 (2026-11-24)
  const to = Math.min(ADMGR_TODAY_UP.maxBudget, Math.round(r.budget * (r.budget >= ADMGR_TODAY_UP.bigBudget ? ADMGR_TODAY_UP.bigPlus : ADMGR_TODAY_UP.mul) / 1000) * 1000);
  return { k, need, h7, to, test, multi, streak: !!streak, soft };
}
function admgrFastBadge(r) {   // 되돌리기 후보 배지 (당일 증액 후보는 '오늘 할 일' 칩에서)
  if (admgr.view !== 'set' || !admgrJudgeView()) return '';
  const b = admgrFastRevertOf(r);
  return b ? ` <span class="status-badge badge-yellow" style="font-size:.62rem;white-space:nowrap;" title="올린 뒤 이틀 ROAS ${Math.round(b.roas * 100)}%${b.p ? '' : ' (구매 0)'} — 올리기 전 ${comma(b.from)}원으로 되돌리기 후보">↩ 되돌리기</span>` : '';
}
async function admgrFastSave(edit) {   // fast_boost 기록 — 충돌이면 최신본에 다시 한 번
  const F = admgr.fast;
  for (let i = 0; i < 2; i++) {
    const cur = JSON.parse(JSON.stringify(F.boost || { items: {} })); cur.items = cur.items || {}; edit(cur);
    const r = await sbCall('client-log', { action: 'state_set' }, { key: 'fast_boost', base: F.ver, data: cur });
    if (!r.conflict) { F.boost = cur; F.ver = r.ver; return; }
    F.boost = r.data || { items: {} }; F.ver = r.ver;
  }
}
/* 증액 후보 창 — 당일 증액 후보 · 겹침(예산 조정 후보 OFF·절반과 겹침 → 그대로, 과거 겹친 세트 다음 7일 540%) · 되돌리기(올린 뒤 이틀 ROAS 550% 미만). 체크한 것만 임시 저장 → [게시] */
function admgrFastModal() {
  admgrFastEnsure();
  if (!admgr.fast.days) { toast('3일 성적을 불러오는 중이에요 — 잠시 뒤 다시 눌러 주세요'); return; }
  const max = (admgr.write.st && admgr.write.st.max_budget) || 300000, man = v => admgrW(Math.round(v || 0)), P = r => Math.round(r * 100).toLocaleString() + '%';
  const adj = new Map(((typeof admgrAdjRows === 'function' && admgrAdjRows()) || []).filter(admgrAdjCutting).map(x => [x.s.id, x]));
  const L = { today: [], clash: [], back: [] };
  for (const r of admgrRows().sets) {
    const t = admgrTodayUpOf(r); if (t) { const a = adj.get(r.id); (a ? L.clash : L.today).push({ r, t, a, to: Math.min(max, t.to) }); continue; }   // 당일 증액 (2026-11-02) — 예산 조정 후보 OFF·절반과 겹치면 그대로
    const b = admgrFastRevertOf(r); if (b) L.back.push({ r, b, to: b.from });
  }
  const cpa = (sp, p) => p ? `<br>구매당 ${comma(sp / p)}` : '';   // 구매당 비용 — 예산 조정 후보 표와 같은 줄 구성
  const today = (r, soft) => { const p = admgrPJ(r); return `${p}건${soft ? ` <small style="color:#b45309;">(클릭 ${admgrP7(r)}건)</small>` : ''}<div style="font-size:.64rem;color:#9ca3af;line-height:1.5;">지출 ${man(r.spend)}${cpa(r.spend || 0, p)}</div>`; };
  const res = (x, k) => k === 'today' ? `<b style="color:#15803d;white-space:nowrap;">${x.r.budget >= ADMGR_TODAY_UP.bigBudget ? '+50%' : '2배'} → ${man(x.to)}</b>`
    : k === 'clash' ? `<b style="color:#b45309;">그대로</b><div style="font-size:.64rem;color:#9ca3af;">7일 ${P(x.a.r7)}<br>예산 조정 ${(x.a.would || x.a.act) === 'off' ? 'OFF' : '절반'} 후보${x.a.act === 'hold' ? ' (오늘 구매로 보류)' : ''}</div>` : `<b style="color:#b45309;white-space:nowrap;">되돌리기 → ${man(x.to)}</b>`;
  const canOff = admgr.write.st && admgr.write.st.allowed && !admgr.demo && dnrbCan('toggle');   // 끄기는 토글과 같은 권한
  const row = (x, k) => { const r = x.r, off = admgrSDraft[r.id] && admgrSDraft[r.id].status === 'PAUSED', pend = off || admgrDraft[r.id] != null, sd = k === 'today' ? admgrSoldCell(r.id) : { weak: false, html: '' };
    const d = !off && admgrDraft[r.id] > 0 ? admgrDraft[r.id] : 0, dir = k === 'today' ? 1 : k === 'back' ? 2 : 0, sg = Math.sign(d - r.budget), own = d && d !== x.to && sg !== 0;   // own = 후보 금액과 다르게 임시 저장된 금액([더 보기]의 +/− 5천·1만 등) — 게시될 금액을 그대로 보여 준다 (2026-12-07 — 당일 증액 줄은 +, 되돌리기 줄은 +·− 둘 다, 겹침 줄은 버튼 없음)
    const more = dir && !off && r.budget > 1000 && admgr.write.st && admgr.write.st.allowed && !admgr.demo && dnrbCan('budget') ? admgrMoreHtml(r.id, dir, d, 1) : '';
    return `<tr${pend ? ' style="opacity:.55;"' : ''}><td>${off ? '' : `<input type="checkbox" class="fast-ck m-ck" data-id="${esc(r.id)}" data-k="${k}" data-to="${x.to}"${pend || k === 'clash' || sd.weak ? ' data-skip="1"' : ''} />`}</td>
      <td class="name-cell" style="text-align:left;white-space:normal;min-width:220px;">${esc(admgrBase(r.name))}${x.t && x.t.test ? ' <span class="status-badge badge-green" style="font-size:.58rem;">승격 후보</span>' : ''}${x.t && x.t.multi ? ' <span class="status-badge badge-blue" style="font-size:.58rem;">소액 · 7일 성적</span>' : ''}${x.t && x.t.streak ? ' <span class="status-badge badge-green" style="font-size:.58rem;">연속 우수 · 쉼 없음</span>' : ''}${pend ? `<div style="font-size:.64rem;color:#b45309;font-weight:700;">${off ? 'OFF ' : ''}임시 저장됨 · 아직 게시 전</div>` : ''}${x.t && x.t.soft && x.t.soft.sold ? '' : sd.html}${x.t ? admgrSoftHtml(x.t.soft) : ''}</td>
      <td data-l="일예산" style="white-space:nowrap;">${man(r.budget)}</td>
      <td style="white-space:nowrap;">${k === 'back' ? `올린 뒤 이틀 <b>${P(x.b.roas)}</b><div style="font-size:.64rem;color:#9ca3af;line-height:1.5;">지출 ${man(x.b.sp)} · ${x.b.p}건${cpa(x.b.sp, x.b.p)}</div>` : `${x.t.h7.d3 ? '3일 매일 900%↑' : x.t.h7.today ? '오늘까지' : '7일'} <b>${P(x.t.h7.roas)}</b><div style="font-size:.64rem;color:#9ca3af;line-height:1.5;">지출 ${man(x.t.h7.spend)} · ${x.t.h7.p}건${cpa(x.t.h7.spend, x.t.h7.p)}${x.t.h7.today ? '<br>7일 표본 부족 → 오늘 합산' : ''}</div>`}</td>
      <td data-l="오늘" style="white-space:nowrap;">${today(r, x.t && x.t.soft)}${x.t ? `<div style="font-size:.64rem;color:#6b7280;">${x.t.multi || x.t.streak ? '오늘 건수 안 봄' : `기준 ${x.t.need}건${x.t.soft ? ' · 클릭 구매로' : ''}`}</div>` : ''}</td><td style="min-width:92px;">${off ? '<b style="color:#b91c1c;">OFF</b>' : own ? `<b style="color:${sg > 0 ? '#15803d' : '#b45309'};white-space:nowrap;">${sg > 0 ? '+' : '−'}${comma(Math.abs(d - r.budget))} → ${man(d)}</b>` : res(x, k)}</td>
      <td>${canOff ? `<button class="btn-ghost" style="padding:3px 8px;font-size:.66rem;white-space:nowrap;${off ? '' : 'color:#b91c1c;border-color:#fca5a5;'}" onclick="admgrFastOff('${esc(r.id)}')">${off ? 'OFF 취소' : 'OFF'}</button>` : ''}${more}</td></tr>`; };
  const sec = (k, t, c, note) => L[k].length ? `<tr class="m-sec"><td colspan="7" style="text-align:left;padding-top:12px;font-weight:800;font-size:.8rem;color:${c};">${t} ${L[k].length}${note ? ` <small style="font-weight:600;color:#9ca3af;">${note}</small>` : ''}</td></tr>${L[k].sort((a, b) => (b.t ? b.t.h7.roas : 0) - (a.t ? a.t.h7.roas : 0)).map(x => row(x, k)).join('')}` : '';
  const n = L.today.length + L.clash.length + L.back.length;
  $('abm-title').textContent = `증액 후보 — ${fmtMD(todayStr(0))}`; $('abm-sub').style.display = 'none';
  $('abm-body').innerHTML = `<div style="font-size:.74rem;color:#4b5563;line-height:1.6;">${admgrRuleFold(`<b>당일 증액</b>(11~17시 · 소액 세트와 연속 우수는 아침부터 17시까지): 오늘 구매가 기준 건수(일예산 2만당 1건 · 최소 2건 · 14시부터 +1건) 이상이고 7일 ROAS 450%↑인 운영 세트 → 2배(10만↑ +50% · 30만↑ 안 올림). 테스트 종료로 막 넘어와 7일 표본(5건 또는 5만)이 모자라면 오늘까지 합쳐서 봐요. 아직 _test인 세트도 우수(승격 후보)면 같은 기준으로 들어가요. 올린 세트는 3일 쉬고, 이틀 ROAS 550% 미만이면 되돌리기. 일예산 2.5만 이하 소액 세트는 오늘 구매가 모자라도 7일 구매 5건↑·ROAS 900%↑면 후보예요. 줄인 세트도 3일 동안은 후보에서 빠져요. <b>연속 우수</b>(어제까지 3일 매일 ROAS 900%↑ · 3일 구매 6건↑)는 올린 뒤에도 쉬지 않고 오늘 건수와 무관하게 매일 후보예요(오늘 이미 올린 세트는 내일부터 다시) — 하루라도 900% 밑이면 다시 3일 쉼. <b>조회 구매 비중 40%↑(7일 구매 5건↑)이거나 상품 실판매가 Meta 구매의 절반 미만인 세트</b>는 클릭 기준으로 봐요(12/9부터) — 오늘 구매는 클릭 구매만 세고, 7일 ROAS 선(450% · 소액 900% · 연속 우수 900%)을 클릭 ROAS로도 넘어야 후보예요. 그런 줄엔 조회 구매 비중·실판매와 클릭 ROAS가 같이 보여요. 예산 조정 후보(7일)에서 OFF·절반인 세트는 겹쳐서 그대로 두는 게 기본이에요(전체 선택에서도 빠져요). 체크는 처음엔 전부 풀려 있어요 — 줄마다 체크하거나 맨 위 <b>[전체 선택]</b>. 체크한 것만 임시 저장, 상단 <b>[게시]</b>로 반영. 줄 끝 <b>[OFF]</b>는 그 세트를 끄기로 임시 저장(광고세트 탭 토글과 같음). 당일 증액 줄에는 그 상품의 7일 Meta 구매 수와 카페24 판매 수를 같이 보여줘요 — 카페24 판매가 Meta 구매의 절반 미만(상품 Meta 10건↑)이고 세트 클릭7일 ROAS 450% 미만이면 예산 조정 후보의 OFF 후보라서 여기서는 '겹침 — 그대로'로 나와요. 줄 끝 <b>[더 보기]</b>를 펼치면 당일 증액 줄은 <b>[+5,000]</b>·<b>[+10,000]</b>, 되돌리기 줄은 +·− 둘 다 — 누를 때마다 그만큼씩 더 바꿔 임시 저장해요(2배·되돌리기 대신 조금씩 · 12/7부터).`)}</div>
    ${n ? `${admgrCkAllHtml()}<div class="table-wrap m-rows-wrap" style="max-height:62vh;overflow:auto;" onchange="admgrAdjSync()" onclick="admgrCkShift(event)"><table class="m-rows" style="font-size:.74rem;width:100%;"><thead><tr><th></th><th style="text-align:left;">세트</th><th>일예산</th><th>어제까지 성적</th><th>오늘</th><th>결과</th><th></th></tr></thead>
      <tbody>${sec('today', '당일 증액 후보', '#15803d', '오늘 구매 기준 건수↑ · 7일 450%↑ (소액은 7일 5건↑·900%↑)')}${sec('clash', '겹침 — 그대로', '#b45309', '오늘은 좋지만 7일은 예산 조정 후보')}${sec('back', '되돌리기', '#b45309', '2배 올린 뒤 이틀 ROAS 550% 미만')}</tbody></table></div>`
      : '<div class="empty-state" style="padding:20px;"><p>오늘은 증액 후보가 없어요.</p></div>'}
    <div class="m-foot" style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;"><button class="btn-ghost" onclick="closeModal('admgr-budget-modal')">닫기</button>${n && admgr.write.st && dnrbCan('budget') ? '<button class="btn-analyze" onclick="admgrFastApply()">체크한 것 임시 저장에 넣기</button>' : ''}</div>`;
  admgrAbmWide();
  $('admgr-budget-modal').classList.add('show'); admgrAdjSync();
}
function admgrFastOff(id, adj) {   // adj = 예산 조정 후보 창에서 누름(2026-11-10) · 조정창에서 세트 끄기 — 토글·예산 조정 후보 OFF와 같은 끄기 임시 저장, 예산 임시 저장은 지움. 다시 누르면 취소 (2026-11-09 사용자 요청)
  const r = admgrRows().sets.find(x => x.id === id); if (!r) return;
  if (admgrSDraft[id]) { delete admgrSDraft[id]; toast('OFF 임시 저장을 취소했어요'); }
  else { admgrSDraft[id] = { level: 'adset', name: r.name, status: 'PAUSED' }; delete admgrDraft[id]; toast("OFF 임시 저장 — 상단 '게시'로 반영"); }
  lsSet('adc_admgr_sdraft', admgrSDraft); lsSet('adc_admgr_draft', admgrDraft);
  admgrAdjRedraw(adj ? admgrAdjModal : admgrFastModal);   // 체크·스크롤 유지 (2026-11-18)
}
function admgrFastApply() {
  const byId = new Map(admgrRows().sets.map(r => [r.id, r])), up = [], back = [];
  document.querySelectorAll('.fast-ck:checked').forEach(el => { const r = byId.get(el.dataset.id); if (r) (el.dataset.k === 'back' ? back : up).push([r, Number(el.dataset.to)]); });
  if (!up.length && !back.length) { toast('체크한 세트가 없어요 — 줄을 체크하거나 맨 위 [전체 선택]을 누르세요'); return; }
  for (const [r, to] of [...up, ...back]) admgrDraft[r.id] = to;
  lsSet('adc_admgr_draft', admgrDraft);
  const day = todayStr(0);
  admgrFastSave(d => { for (const k of Object.keys(d.items)) if (d.items[k].day < todayStr(-10)) delete d.items[k];
    for (const [r, to] of up) d.items[r.id] = { from: r.budget, to, day, name: admgrBase(r.name).slice(0, 60), ...admgrFastKeep(d.items[r.id], r.budget) };
    for (const [r] of back) delete d.items[r.id]; }).catch(() => toast('빠른 증액 기록 저장 실패 — 되돌리기 알림이 안 뜰 수 있어요'));
  closeModal('admgr-budget-modal');
  toast(`${[up.length ? `증액 ${up.length}개` : '', back.length ? `되돌리기 ${back.length}개` : ''].filter(Boolean).join(' · ')} 임시 저장 — 상단 '게시'로 반영${up.length ? ". 이틀 뒤 ROAS가 550% 미만이면 '되돌리기'에 올라와요" : ''}`);
  renderAdmgr(true);
}

/* ═══ 만든 사람 거르기 (2026-09-20 사용자 요청 — 9/18 칩·필터 줄 판은 "지저분·복잡"으로 되돌림) ═══
   원칙: 입력은 소재 등록할 때만(creatives.maker) · 평소 화면엔 이름을 어디에도 안 보임(비교판이 되지 않게) · '만든 사람 ▾'로 골랐을 때만 그 사람 것 + 알림 한 줄.
   출처 2개: ① creatives.maker (ad_id·adset_id로 연결 — admgr.test.creatives) ② 대시보드 밖에서 올린 세트는 광고세트 탭에서 체크 → '만든 사람 지정' → shared_state 'makers' {sets:{adset_id:key}} (②가 ①보다 우선)
   ponytail: creatives_list는 최대 500행 — 등록 소재가 500개를 넘으면 오래된 광고가 '미지정'으로 빠진다. 그때 서버에 maker 전용 가벼운 목록 액션을 추가할 것 */
admgr.mk = { filter: 'all', sets: {}, ads: {}, ver: null, tried: false, loading: false, idx: null, idxSrc: null };   // ads = 광고 단위 지정 (내 소재 성과의 '만든 사람 바꾸기'가 적는다 — 2026-09-22)
async function admgrMakerLoad() {
  const m = admgr.mk;
  if (m.loading || admgr.demo || ACCT || !admgrCfg()) return;
  m.loading = true;
  try { const r = await sbCall('client-log', { action: 'state_get', key: 'makers' }); m.sets = ((r && r.data) || {}).sets || {}; m.ads = ((r && r.data) || {}).ads || {}; m.ver = (r && r.ver) || null; }
  catch (e) { console.warn('만든 사람 지정분 불러오기 실패', e.message); }
  m.loading = false; if (m.filter !== 'all') renderAdmgr(true);
  if (typeof curMenu !== 'undefined' && curMenu === 'mycre' && typeof renderMycre === 'function') renderMycre();
}
function admgrMakerIdx() {
  const m = admgr.mk, src = admgr.test.creatives;
  if (m.idx && m.idxSrc === src) return m.idx;
  const ad = new Map(), set = new Map();
  if (src) for (const c of src.values()) { if (!MAKERS[c.maker]) continue; ad.set(String(c.ad_id), c.maker); if (c.adset_id && !set.has(String(c.adset_id))) set.set(String(c.adset_id), c.maker); }
  m.idxSrc = src; return (m.idx = { ad, set });
}
/* 순서: ② 수동 지정 → ① 등록 기록 → ③ 이름 규칙(2026-09-20 사용자 지정: 세트명에 '다나'가 있으면 다나대표, 나머지는 전부 김도희 — 0017과 같은 규칙). ③ 덕에 미지정은 없다 */
function admgrMakerOf(adId, setId, name) {
  const w = adId && admgr.mk.ads[adId]; if (MAKER_NAMES[w]) return w;   // 광고 단위 지정이 최우선 (CBO처럼 한 세트에 여러 사람 소재가 섞인 경우)
  const v = admgr.mk.sets[setId]; if (MAKER_NAMES[v]) return v;
  const ix = admgrMakerIdx();
  return (adId && ix.ad.get(String(adId))) || ix.set.get(String(setId)) || (String(name || '').normalize('NFC').includes('다나') ? 'dana' : 'dohee');
}
function admgrMakerPass(adId, setId, name) { const f = admgr.mk.filter; return f === 'all' || admgrMakerOf(adId, setId, name) === f; }
function admgrMakerFilter(k) { admgr.mk.filter = k; if (k !== 'all') admgrTestCreativesEnsure(); renderAdmgr(); }
/* 버튼 하나 — 기존 버튼 줄 끝에 끼운다. 고른 상태면 이름이 보이고 색이 들어온다 */
function admgrMakerBtn(cls) {
  if (admgr.demo || !admgrCfg()) return '';
  const f = admgr.mk.filter, on = f !== 'all';
  return `<button class="filter-tab ag-mkbtn ${on ? 'on' : ''} ${cls || ''}" onclick="admgrMakerMenu(event)" title="고른 사람이 만든 소재만 보기 — 평소 화면에는 이름이 표시되지 않아요"><i class="fa-solid fa-user"></i> ${on ? MAKERS[f] : '만든 사람'} <i class="fa-solid fa-chevron-down" style="font-size:.7em;"></i></button>`;
}
function admgrMakerMenuItems() {
  const f = admgr.mk.filter, it = (k, label, sub) => agItem(f === k ? 'fa-circle-check' : 'fa-circle', label, `admgrMakerFilter('${k}')`, sub);
  return it('all', '전체') + Object.entries(MAKERS).map(([k, n]) => it(k, n)).join('');
}
function admgrMakerMenu(ev) { admgrPopAt(ev, `<div class="ag-menu">${admgrMakerMenuItems()}</div>`, 200); }
/* 거른 상태 알림 한 줄 — rows = 거른 뒤 행, stats면 지출·구매·ROAS도 */
function admgrMakerBanner(rows, stats) {
  const f = admgr.mk.filter; if (f === 'all') return '';
  const loading = !admgr.test.creatives;
  const spend = rows.reduce((s0, r) => s0 + (r.spend || 0), 0), value = rows.reduce((s0, r) => s0 + (r.value || 0), 0), pur = rows.reduce((s0, r) => s0 + (r.purchases || 0), 0);
  return `<div class="ag-mkban"><i class="fa-solid fa-user"></i><b>${esc(MAKERS[f] || '')} 소재만 보는 중</b>
    <span>${loading ? '등록 기록 불러오는 중…' : `${rows.length}개${stats ? ` · 지출 <b>${won(spend)}</b> · 구매 <b>${comma(pur)}</b> · ROAS <b>${spend ? (value / spend).toFixed(2) : '—'}</b>` : ''}`}</span>
    <span style="flex:1;"></span><button onclick="admgrMakerFilter('all')">✕ 전체 보기</button></div>`;
}
/* 광고세트 탭 체크분에 수동 지정 (대시보드 밖에서 올린 광고용) */
function admgrMakerAssignItems() {
  return Object.entries(MAKERS).map(([k, n]) => agItem('fa-user', n, `admgrMakerAssign(null,'${k}')`)).join('') + agItem('fa-xmark', '지정 지우기', "admgrMakerAssign(null,'')", '등록 기록·이름 규칙으로 돌아가요');
}
async function admgrMakerAssign(ev, k) {
  if (ev) { admgrPopAt(ev, `<div class="ag-menu"><div class="ag-menu-sep">체크한 세트 ${admgr.selSets.size}개 — 누가 만들었나요?</div>${admgrMakerAssignItems()}</div>`, 220); return; }
  const m = admgr.mk, ids = [...admgr.selSets];
  if (!ids.length) { toast('먼저 세트를 체크하세요'); return; }
  const apply = () => ids.forEach(id => { if (k) m.sets[id] = k; else delete m.sets[id]; });
  for (let tries = 0; tries < 2; tries++) {   // 남이 먼저 저장했으면 최신본 위에 내 지정만 다시 얹어 한 번 더
    try {
      apply();
      const r = await sbCall('client-log', { action: 'state_set' }, { key: 'makers', base: m.ver, data: { sets: m.sets, ads: m.ads || {} } });
      if (!r.conflict) { m.ver = r.ver; toast(`세트 ${ids.length}개 — ${k ? MAKERS[k] : '지정 지움'}`); renderAdmgr(true); return; }
      m.sets = ((r.data || {}).sets) || {}; m.ads = ((r.data || {}).ads) || {}; m.ver = r.ver || null;
    } catch (e) { toast('만든 사람 저장 실패: ' + e.message); return; }
  }
  toast('만든 사람 저장 실패 — 새로고침 후 다시 시도해 주세요');
}
{ const draw = renderAdmgr, fast = admgrFastModal;   // 그리는 동안 우수 세트 목록 한 번만 (admgrTestGoodHold · 2026-12-07)
  renderAdmgr = function (...a) { return admgrTestGoodHold(() => draw(...a)); };
  admgrFastModal = function (...a) { return admgrTestGoodHold(() => fast(...a)); }; }
