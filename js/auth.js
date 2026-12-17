/* 로그인 (Supabase Auth + profiles 역할)·사용자 관리
   (index.html에서 분리 — 2026-09-08 2단계. 파일 순서는 index.html의 <script> 순서, 전역 함수·변수를 그대로 공유) */
'use strict';

/* ═══════════ ⓪ 로그인 (Supabase Auth + profiles 역할) ═══════════
   세션이 없으면 #login-gate로 앱을 가린다. 서버 함수는 사용자 토큰(Authorization)으로 역할을 확인.
   로컬 config.js에 DASH_KEY가 있으면 로그인 없이도 관리자로 동작(기존 방식 유지). */
const AUTH = { sb: null, session: null, me: null, mode: 'login' };
/* DNRB 워크스페이스 SSO (2026-09-11, 친구 가이드 docs/… 참고): 워크스페이스 메뉴에서 #sso=코드로 넘어오면 60초 일회용 코드를
   ad-dashboard 전용 7일 토큰과 바꿔 저장하고 자체 로그인을 건너뛴다. 권한은 워크스페이스 서버(verify)가 매 요청 강제. */
const DNRB_AUTH_URL = 'https://eeffmbusaqaadeojjlnc.supabase.co/functions/v1/auth';
const DNRB_KEY = 'dnrb_sso';
const DNRB_RELOGIN = '워크스페이스 로그인이 만료됐어요 — 워크스페이스에서 광고 대시보드 메뉴를 다시 눌러 들어오세요';
// 워크스페이스 공개 anon 키(공개 레포 danarobe/dnrb-dashboard config.js) — 게이트웨이 통과용일 뿐, 권한은 토큰이 결정
const DNRB_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVlZmZtYnVzYXFhYWRlb2pqbG5jIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ3NDExOTIsImV4cCI6MjEwMDMxNzE5Mn0.P5Zxh1qrxpNU-SM_dpNz58xT6OWVk5Fq8l0c4WuuF2w';
async function dnrbApi(body) {
  const r = await fetch(DNRB_AUTH_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: DNRB_ANON, Authorization: 'Bearer ' + DNRB_ANON }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) { const e = new Error(d.error || ('HTTP ' + r.status)); e.status = r.status; throw e; }
  return d;
}
function dnrbSession() {
  try { const s = JSON.parse(localStorage.getItem(DNRB_KEY)); return s && s.token && s.exp > Date.now() ? s : null; } catch { return null; }
}
async function dnrbInit() {
  const m = location.hash.match(/[#&]sso=([A-Za-z0-9_-]{20,80})/);
  if (m) {
    history.replaceState(null, '', location.pathname + location.search);   // 코드는 주소에서 바로 지움 (일회용)
    try { const d = await dnrbApi({ action: 'sso_redeem', code: m[1] }); localStorage.setItem(DNRB_KEY, JSON.stringify(d)); }
    catch (e) { toast('워크스페이스 자동 로그인 실패: ' + e.message); }
  }
  let s = dnrbSession();
  if (!s) { if (localStorage.getItem(DNRB_KEY)) AUTH.ssoExpired = true; return false; }   // 저장본은 있는데 7일 기한이 지남 → 로그인 화면에 안내
  try { const v = await dnrbApi({ action: 'verify', token: s.token }); s = { ...s, ...v, token: s.token }; localStorage.setItem(DNRB_KEY, JSON.stringify(s)); }   // 권한(perms)은 관리자가 바꾸는 즉시 → 진입마다 새로 받음
  catch (e) { if (e.status === 401 || e.status === 403) { localStorage.removeItem(DNRB_KEY); AUTH.ssoExpired = true; toast(e.status === 401 ? DNRB_RELOGIN : '워크스페이스 권한이 없어요: ' + e.message); return false; } }   // 네트워크 오류면 저장본으로 진행
  AUTH.me = { email: s.id, name: s.name, role: s.role === 'admin' ? 'admin' : 'marketer', dnrb: true };   // 워크스페이스 관리자만 관리자
  $('login-gate').style.display = 'none'; authApplyRole();
  return true;
}
function authApi(params, payload) { return sbCall('auth-admin', params, payload); }
async function authInit() {
  AUTH.initializing = true;   // 이 동안 나가는 서버 요청은 sbCall이 잠깐 기다린다 — 로그인 전에 나간 요청의 401이 새 세션을 지우던 경합 재발 방지 (2026-10-27)
  try { await authInitInner(); } finally { AUTH.initializing = false; }
}
async function authInitInner() {
  const cfg = admgrCfg();
  if (!cfg || !window.supabase) return;                       // 연동 정보 없음 → 데모 모드 그대로
  AUTH.sb = supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
  if (await dnrbInit()) return;
  const { data } = await AUTH.sb.auth.getSession(); AUTH.session = data.session;
  AUTH.sb.auth.onAuthStateChange((_e, s) => { AUTH.session = s; });
  if (cfg.DASH_KEY && !AUTH.session) {   // 로컬 파일: 접근키가 곧 관리자. 단 계정이 하나도 없으면 최초 관리자 만들기를 먼저 안내
    AUTH.me = { email: '접근키', name: '로컬', role: 'admin' }; authApplyRole();
    let boot = false; try { boot = (await authApi({ action: 'status' })).needs_bootstrap; } catch (e) { /* 무시 */ }
    if (boot) { await authGate(); $('lg-skip').style.display = 'block'; }
    return;
  }
  if (!AUTH.session) { await authGate(); return; }
  await authLoadMe();
}
async function authLoadMe() {
  try { AUTH.me = await authApi({ action: 'me' }); }
  catch (e) { AUTH.me = null; }
  if (!AUTH.me || !AUTH.me.role) {
    await AUTH.sb.auth.signOut({ scope: 'local' }); AUTH.session = null;   // 이 기기만 (global이면 다른 기기까지 풀림)
    await authGate('이 계정은 대시보드 권한이 없어요. 관리자에게 등록을 요청하세요.'); return;
  }
  $('login-gate').style.display = 'none'; authApplyRole();
}
async function authGate(msg) {
  let boot = false;
  try { boot = (await authApi({ action: 'status' })).needs_bootstrap; } catch (e) { /* 서버 미배포 등 — 로그인 화면으로 */ }
  AUTH.mode = (boot && admgrCfg().DASH_KEY) ? 'bootstrap' : 'login';
  $('lg-name-wrap').style.display = AUTH.mode === 'bootstrap' ? 'block' : 'none';
  $('lg-sub').textContent = AUTH.mode === 'bootstrap' ? '아직 계정이 없어요 — 최초 관리자 계정을 만드세요' : '계정으로 로그인하세요';
  $('lg-btn').textContent = AUTH.mode === 'bootstrap' ? '관리자 계정 만들기' : '로그인';
  $('lg-note').textContent = AUTH.mode === 'bootstrap' ? '이 이메일·비밀번호로 앞으로 로그인해요. 다른 사람 계정은 로그인 후 데이터 관리 › 사용자 관리에서 만듭니다.'
    : (boot ? '아직 관리자 계정이 없어요 — 연동 키가 있는 로컬 파일에서 먼저 만들어야 해요.' : '계정이 없으면 관리자에게 등록을 요청하세요.')
    + ' 워크스페이스 계정은 여기서 로그인하지 않아요 — 워크스페이스의 광고 대시보드 메뉴를 눌러 들어오세요.';
  if (AUTH.ssoExpired && !msg) msg = DNRB_RELOGIN;
  $('lg-skip').style.display = 'none'; authErr(msg || ''); $('login-gate').style.display = 'flex';
  setTimeout(() => $(AUTH.mode === 'bootstrap' ? 'lg-name' : 'lg-email').focus(), 0);
}
function authErr(m) { const e = $('lg-err'); e.textContent = m; e.style.display = m ? 'block' : 'none'; }
async function authSubmit() {
  const email = $('lg-email').value.trim().toLowerCase(), pw = $('lg-pw').value;
  if (!email || !pw) { authErr('이메일과 비밀번호를 입력하세요'); return; }
  const btn = $('lg-btn'); btn.disabled = true; authErr('');
  try {
    if (AUTH.mode === 'bootstrap') {
      const name = $('lg-name').value.trim(); if (!name) throw new Error('이름을 입력하세요');
      await authApi({ action: 'bootstrap' }, { email, password: pw, name });
      toast('관리자 계정을 만들었어요 — 로그인합니다');
    }
    const { data, error } = await AUTH.sb.auth.signInWithPassword({ email, password: pw });
    if (error) throw new Error(/invalid/i.test(error.message) ? '이메일 또는 비밀번호가 틀렸어요' : error.message);
    AUTH.session = data.session; $('lg-pw').value = '';
    await authLoadMe();
  } catch (e) { authErr(e.message); }
  finally { btn.disabled = false; }
}
async function authLogout() { localStorage.removeItem(DNRB_KEY); if (AUTH.sb) await AUTH.sb.auth.signOut({ scope: 'local' }); location.reload(); }   // 이 기기만 로그아웃
async function authChangePw() {
  const pw = prompt('새 비밀번호 (8자 이상)'); if (pw === null) return;
  if (pw.length < 8) { toast('8자 이상이어야 해요'); return; }
  const { error } = await AUTH.sb.auth.updateUser({ password: pw });
  toast(error ? '변경 실패: ' + error.message : '비밀번호를 바꿨어요');
}
function authIsAdmin() { return !AUTH.me || AUTH.me.role === 'admin'; }   // me 없음 = 연동 없는 데모 → 제한 없음
function authApplyRole() {
  makersLoad();   // 컨텐츠마케터 목록 — 로그인 직후 한 번
  if (typeof curMenu !== 'undefined' && curMenu === 'ptest' && typeof reg === 'object' && !reg.list && typeof renderPTest === 'function') setTimeout(renderPTest, 0);   // 로그인 전 401로 못 받은 등록 목록 다시 (2026-10-26 점검)
  setTimeout(() => { if (typeof uplBadgeRefresh === 'function') uplBadgeRefresh(); }, 0);
  const admin = authIsAdmin();
  document.querySelectorAll('[data-role="admin"]').forEach(el => el.style.display = admin ? '' : 'none');
  document.querySelectorAll('[data-role="marketer"]').forEach(el => el.style.display = admin ? 'none' : '');   // 폰 하단 탭의 '내 소재' — 관리자는 왼쪽 메뉴로
  const chip = $('auth-chip');
  if (AUTH.me && chip) $('auth-chip-m').innerHTML = chip.innerHTML = `<i class="fa-solid fa-user" style="color:#4f46e5;"></i> ${esc(AUTH.me.name || AUTH.me.email)} <span style="color:#9ca3af;">(${admin ? '관리자' : '마케터'})</span>`
    + (AUTH.session ? ` · <a href="#" onclick="authChangePw();return false;">비밀번호 변경</a>` : '')
    + (AUTH.session || AUTH.me.dnrb ? ` · <a href="#" onclick="authLogout();return false;">로그아웃</a>` : '');
  if (!admin && ['admgr', 'upload', 'perf', 'data'].includes(curMenu) && !ACCT) showMenu('ptest');
  dnrbApplyPerms();
  acctUi(true);   // 몰 전환 버튼 — 광고관리자 메뉴가 보이는 계정에만
}
/* 세부 권한(2탄, 2026-09-11): SSO 세션의 perms.menus(= data-menu 값)·perms.actions(toggle/budget/upload/creative/delete).
   화면 숨김은 편의, 진짜 잠금은 서버(util canAct). SSO가 아니면 null = 기존 role 규칙 */
function dnrbPerms() { const s = dnrbSession(); return s && s.perms ? s.perms : null; }
function dnrbCan(action) { if (ACCT && !['creative', 'delete', 'upload'].includes(action)) return false;   // 일본 계정 = 소재 등록·삭제·광고 만들기만 (예산·켜기/끄기 버튼이 전부 이 함수를 지난다. 복사·끌올은 화면에서 따로 숨기고 서버도 막는다)
  const p = dnrbPerms(); return !p || (p.actions || []).includes(action); }
function dnrbApplyPerms() {
  const p = dnrbPerms(); if (!p) return;
  const menus = new Set(p.menus || []); menus.add('mycre'); menus.add('bydate'); menus.add('season'); menus.add('brief');   // 내 소재 성과·어제 광고 보고서는 워크스페이스 권한표와 무관하게 로그인한 누구나 (보고서는 2026-10-13 컨텐츠마케터용으로 개방)
  document.querySelectorAll('.menu-item[data-menu]').forEach(el => { el.style.display = menus.has(el.dataset.menu) ? '' : 'none'; });
  document.querySelectorAll('a.menu-item[href="shoot-board.html"]').forEach(el => { el.style.display = menus.has('shoot') ? '' : 'none'; });
  document.querySelectorAll('[data-act]').forEach(el => { el.style.display = dnrbCan(el.dataset.act) ? '' : 'none'; });
  document.querySelectorAll('[data-role="marketer"]').forEach(el => { if (authIsAdmin()) el.style.display = 'none'; });
  if (!menus.has(curMenu)) showMenu([...menus].find(k => k !== 'shoot') || 'home');
}

/* 컨텐츠마케터 목록 (데이터 관리, 2026-09-21) — 소재 등록의 '만든 사람'·내 소재 성과 탭의 사람 전환에 나오는 이름들.
   이름을 로그인 계정 이름과 똑같이 적으면 그 사람이 로그인했을 때 '내 소재'가 자동으로 잡힌다. 빼기 = off(옛 소재의 이름 표시는 유지) */
function mkListRender() {
  const box = $('mk-list'); if (!box) return;
  const items = makersState.items || [];
  box.innerHTML = items.filter(x => !x.off).map(x => `<span class="status-badge badge-blue" style="display:inline-flex;align-items:center;gap:6px;font-size:.78rem;padding:4px 10px;">${esc(x.name)}<a href="#" title="목록에서 빼기 (이미 등록된 소재의 기록은 그대로)" style="color:#6b7280;" onclick="mkListOff('${esc(x.key)}');return false;"><i class="fa-solid fa-xmark"></i></a></span>`).join(' ')
    || '<span style="color:#9ca3af;">아직 없어요</span>';
}
/* 이름 추가 — 데이터 관리와 소재 등록 '만든 사람 + 추가'가 같이 쓴다. 성공하면 그 사람 key, 실패·취소면 '' (뺐던 이름이면 되살림) */
async function mkAdd(raw) {
  const name = String(raw || '').normalize('NFC').replace(/[<>"'&]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
  if (!name) { toast('이름을 입력하세요'); return ''; }
  if (!makersState.items) await makersLoad();
  if (!makersState.items) { toast('목록을 못 불러왔어요 — 새로고침 뒤 다시 해주세요'); return ''; }   // 빈 목록 위에 저장해 기존 이름을 날리지 않게
  const items = makersState.items.map(x => ({ ...x })), ex = items.find(x => x.name === name);
  if (ex && !ex.off) { toast('이미 있는 이름이에요'); return ex.key; }
  const key = ex ? ex.key : 'm' + Date.now().toString(36);
  if (ex) delete ex.off; else items.push({ key, name });
  try { await makersSave(items); toast(`${name} 님을 추가했어요`); return key; } catch (e) { toast('실패: ' + e.message); return ''; }
}
async function mkListAdd() { const inp = $('mk-name'); if (await mkAdd(inp.value)) inp.value = ''; }
async function mkListOff(key) {
  const items = (makersState.items || []).map(x => ({ ...x })), x = items.find(i => i.key === key);
  if (!x || !confirm(`${x.name} 님을 목록에서 뺄까요?\n이미 등록된 소재의 기록은 그대로 남아요.`)) return;
  x.off = true;
  try { await makersSave(items); toast('목록에서 뺐어요'); } catch (e) { toast('실패: ' + e.message); }
}
/* 사용자 관리 (데이터 관리 탭, 관리자) */
async function umLoad() {
  const box = $('um-list'); if (!box) return;
  if (!admgrCfg()) { box.textContent = '연동 정보가 없어 계정 관리를 쓸 수 없어요'; return; }
  try {
    const { users } = await authApi({ action: 'users' });
    AUTH.users = users;
    box.innerHTML = users.length ? `<div class="table-wrap"><table><thead><tr><th style="text-align:left;">이메일</th><th style="text-align:left;">이름</th><th>역할</th><th>만든 날</th><th></th></tr></thead><tbody>
      ${users.map(u => `<tr><td>${esc(u.email)}</td><td>${esc(u.name || '')}</td>
        <td style="text-align:center;"><select class="inp" style="padding:3px 6px;font-size:.78rem;background:#fff;" onchange="umRole('${u.user_id}', this.value)"><option value="marketer" ${u.role==='marketer'?'selected':''}>마케터</option><option value="admin" ${u.role==='admin'?'selected':''}>관리자</option></select></td>
        <td style="text-align:center;font-size:.76rem;color:#6b7280;">${(u.created_at||'').slice(0,10)}</td>
        <td><button class="btn-ghost btn-danger-ghost" style="padding:3px 9px;font-size:.7rem;" onclick="umDel('${u.user_id}')"><i class="fa-solid fa-xmark"></i></button></td></tr>`).join('')}
      </tbody></table></div>` : '<div style="padding:8px;">계정이 없어요</div>';
  } catch (e) { box.textContent = '불러오기 실패: ' + e.message; }
}
async function umCreate() {
  const email = $('um-email').value.trim().toLowerCase(), name = $('um-name').value.trim(), password = $('um-pw').value, role = $('um-role').value;
  if (!email || !password) { toast('이메일과 임시 비밀번호를 입력하세요'); return; }
  try {
    await authApi({ action: 'user_create' }, { email, name, password, role });
    toast(`${email} 계정을 만들었어요 — 임시 비밀번호를 전달하세요`);
    $('um-email').value = ''; $('um-name').value = ''; $('um-pw').value = ''; umLoad();
  } catch (e) { toast('실패: ' + e.message); }
}
async function umRole(user_id, role) { try { await authApi({ action: 'user_role' }, { user_id, role }); toast('역할을 바꿨어요'); } catch (e) { toast('실패: ' + e.message); umLoad(); } }
async function umDel(user_id) {
  const email = ((AUTH.users || []).find(u => u.user_id === user_id) || {}).email || '';
  if (!confirm(`${email} 계정을 삭제할까요? 더 이상 로그인할 수 없어요.`)) return;
  try { await authApi({ action: 'user_del' }, { user_id }); toast('삭제했어요'); umLoad(); } catch (e) { toast('실패: ' + e.message); }
}
