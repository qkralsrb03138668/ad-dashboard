/* ④-4 광고 업로드 (Meta) — Ads Uploader 대체
   (index.html에서 분리 — 2026-09-08 2단계. 파일 순서는 index.html의 <script> 순서, 전역 함수·변수를 그대로 공유) */
'use strict';

/* ═══════════ ④-4 광고 업로드 (Meta) — Ads Uploader 대체 v1 ═══════════
   사용자 실사용 패턴: 모델 광고(직전 테스트 광고) 선택 → 파일 N개 → 파일당 새 세트(예산만 입력)+광고 1개,
   문구는 직접 기입, 강화옵션·페이지·타겟은 모델 그대로. 미디어는 meta-upload 함수를 거쳐 조각 전송(토큰은 서버에만). */
const upl = { data: null, camp: null, set: null, modelAdId: null, model: null, files: [], commonText: null, running: false };
const UPL_CTA = [['LEARN_MORE','더 알아보기'],['SHOP_NOW','지금 구매하기'],['ORDER_NOW','지금 주문하기'],['BUY_NOW','바로 구매'],['GET_OFFER','혜택 받기'],['SIGN_UP','가입하기'],['CONTACT_US','문의하기'],['NO_BUTTON','버튼 없음']];
let UPL_CHUNK = 8 * 1024 * 1024;     // 8MB 조각 — 서버가 413/네트워크 오류로 거부하면 자동으로 절반씩 줄임 (최소 1MB)
const UPL_PARALLEL = 3;                // 미디어 동시 전송 수 (파일끼리 병렬, 한 영상 안의 조각은 순서대로)

function uplCall(params, payload) { return sbCall('meta-upload', params, payload); }
const uplPin = () => ($('upl-pin').value || '').trim();

function renderUpload() {
  if (!admgrCfg()) { $('upl-model').innerHTML = `<div class="empty-state" style="padding:24px;"><p>config.js에 Supabase 연동 정보를 먼저 채워주세요 (SETUP-광고관리자.md)</p></div>`; return; }
  if (!$('upl-pin').value) $('upl-pin').value = pinGet() || '';
  if (!upl.data) { upl.data = admgr.data; }   // 광고관리자에서 이미 불러왔으면 재사용
  uplRenderModel(); uplRenderFiles(); uplLoadRegistered();
}
/* ② 등록된 소재(대기) 자동 채움 — 파일은 이미 Meta 보관함에 있어 전송 없이 바로 생성 */
/* 메뉴 배지: 광고 생성 대기 중인 등록 소재 수 (관리자 화면) */
async function uplBadgeRefresh() {
  if (typeof admgrCfg !== 'function' || !admgrCfg() || (typeof authIsAdmin === 'function' && !authIsAdmin())) return;
  let n = 0;
  for (let i = 0; i < 50 && typeof reg === 'object' && reg.listLoading; i++) await new Promise(r => setTimeout(r, 200));   // 첫 화면이 같은 목록을 받는 중이면 기다렸다가 재사용 (2026-10-26 점검)
  if (typeof reg === 'object' && Array.isArray(reg.list) && reg.list.length) n = reg.list.filter(r => r.status === 'registered').length;
  else { try { n = (await uplCall({ action: 'creatives_list', status: 'registered', limit: 500 })).rows.length; } catch (e) { return; } }
  document.querySelectorAll('[data-menu="upload"]').forEach(btn => {
    let b = btn.querySelector('.upl-badge');
    if (!n) { if (b) b.remove(); return; }
    if (!b) { b = document.createElement('span'); b.className = 'upl-badge'; b.style.cssText = 'margin-left:6px;background:#dc2626;color:#fff;border-radius:999px;padding:0 6px;font-size:.66rem;font-weight:800;line-height:1.5;'; btn.appendChild(b); }
    b.textContent = n; b.title = `광고 생성 대기 소재 ${n}개`;
  });
}
async function uplLoadRegistered() {
  try {
    const { rows } = await uplCall({ action: 'creatives_list', status: 'registered', limit: 300 });
    let added = 0;
    for (const r of rows) {
      if (upl.files.some(f => f.creative_id === r.id)) continue;
      upl.files.push({ id: newId(), creative_id: r.id, file: null, kind: r.kind, name: r.file_name.replace(/\.[^.]+$/, '').normalize('NFC'), product_name: r.product_name || '', product_no: r.product_no || null, url: r.url || '',
        text: r.text && r.text.message ? { ...r.text, link: r.text.link || r.url } : null, status: '등록됨 (전송 불필요)', media: r.media, result: null, sel: false, registered_at: r.created_at, regen: !!r.regen });
      added++;
    }
    // 문구 없는 등록 소재 → 상품 고정 문구가 있으면 채움
    const need = ACCT ? [] : upl.files.filter(f => f.creative_id && !f.text && f.product_no);   // 일본: 상품 고정 문구는 한국어라 그대로 붙이지 않는다 — [문구 생성]이 번역해서 넣는다
    if (need.length) {
      try {
        const { rows: copies } = await perfApi({ action: 'copy_get', product_nos: [...new Set(need.map(f => f.product_no))].join(',') });
        for (const f of need) { const c = copies.find(c => c.product_no === f.product_no); if (c) f.text = { message: c.text.message || '', title: c.text.title || '', description: c.text.description || '', link: f.url, cta: c.text.cta || 'LEARN_MORE' }; }
      } catch (e) { /* 없으면 그대로 */ }
    }
    if (added) { uplRenderFiles(); toast(`등록된 소재 ${added}개를 불러왔어요`); }
    if (upl.files.some(f => f.regen)) uplGenWatch();   // 생성 요청 중인 소재가 있으면 결과 확인
  } catch (e) { /* 미배포·권한 없음 등은 조용히 */ }
}
async function uplLoad() {
  $('upl-model').innerHTML = '<div style="padding:16px;color:#6b7280;">Meta 광고 목록 불러오는 중…</div>';
  try { upl.data = await metaGet({ action: 'hierarchy', preset: 'last_7d' }); }
  catch (e) { toast('불러오기 실패: ' + e.message); upl.data = null; }
  uplRenderModel();
}
const byCreatedDesc = (a, b) => String(b.created || '').localeCompare(String(a.created || ''));
function uplRenderModel() {
  const box = $('upl-model');
  if (!upl.data) { box.innerHTML = `<button class="btn-analyze" onclick="uplLoad()"><i class="fa-solid fa-rotate"></i> Meta 광고 목록 불러오기</button>`; return; }
  const camps = [...upl.data.campaigns].sort(byCreatedDesc);
  const camp = camps.find(c => c.id === upl.camp) || null;
  const sets = camp ? [...camp.adsets].sort(byCreatedDesc) : [];
  const set = sets.find(s => s.id === upl.set) || null;
  const ads = set ? [...set.ads].sort(byCreatedDesc) : [];
  const col = (title, rows, sel, fn) => `<div style="border:1px solid #e7e8ee;border-radius:10px;overflow:hidden;min-width:0;">
    <div style="background:#f8fafc;padding:6px 10px;font-size:.72rem;font-weight:700;color:#475569;">${title} (${rows.length})</div>
    <div style="max-height:220px;overflow:auto;">${rows.map(r => `<div onclick="${fn}('${r.id}')" style="padding:6px 10px;font-size:.78rem;cursor:pointer;border-bottom:1px solid #f1f5f9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;${r.id===sel?'background:#eef2ff;color:#3730a3;font-weight:700;':''}" title="${esc(r.name)}">
      <span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:${r.status==='ACTIVE'?'#16a34a':'#cbd5e1'};margin-right:6px;"></span>${esc(r.name)}</div>`).join('') || '<div style="padding:14px;color:#9ca3af;font-size:.76rem;">왼쪽에서 선택</div>'}</div></div>`;
  const m = upl.model, s = m && m.summary;
  box.innerHTML = `
    <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;">
      ${col('캠페인', camps, upl.camp, 'uplPickCamp')}${col('광고세트', sets, upl.set, 'uplPickSet')}${col('광고', ads, upl.modelAdId, 'uplPickAd')}
    </div>
    <div style="margin-top:6px;text-align:right;"><button class="btn-ghost" style="padding:3px 10px;font-size:.72rem;" onclick="uplLoad()"><i class="fa-solid fa-rotate"></i> 목록 새로고침</button></div>
    ${m ? `<div style="margin-top:8px;background:#f8fafc;border:1px solid #e7e8ee;border-radius:10px;padding:12px 14px;font-size:.8rem;line-height:1.8;">
      <div><b style="color:#1e1b4b;">모델:</b> ${esc(m.campaign.name)} › ${esc(m.adset.name)} › ${esc(m.ad.name)}</div>
      <div style="color:#475569;">최적화 <b>${esc(s.optimization_goal||'-')}</b> · 입찰 ${esc(s.bid_strategy||'-')} · 타겟 ${esc((s.countries||[]).join(',')||'-')} ${esc(s.age)} ${s.genders&&s.genders.length?(s.genders[0]===1?'남':'여'):'전체'}
        · ${m.cbo ? `<span style="color:#b45309;">캠페인 예산(CBO) ${s.campaign_daily_budget.toLocaleString()}원 — 세트 예산 입력 불필요</span>` : `세트 일예산 ${s.daily_budget.toLocaleString()}원`}
        · 소재 ${m.creative.kind === 'video' ? '영상' : m.creative.kind === 'image' ? '이미지' : '기타'}${m.creative.dynamic ? ' <span style="color:#dc2626;">(다이나믹/플렉시블 소재 — 문구 복사가 불완전할 수 있어요)</span>' : ''}</div>
      ${m.creative.from_post ? `<div style="color:#b45309;"><i class="fa-solid fa-circle-info"></i> 인스타 게시물로 만든 광고예요 — 페이지·타겟·예산만 가져오고, 문구는 파일마다 직접 기입해야 해요</div>` : `<div style="color:#475569;">문구: ${esc((m.text.message||'').slice(0,80))}${(m.text.message||'').length>80?'…':''} · URL ${esc((m.text.link||'').slice(0,60))}</div>`}
    </div>` : upl.modelAdId ? '<div style="padding:10px;color:#6b7280;font-size:.8rem;">모델 광고 설정 읽는 중…</div>' : ''}`;
}
function uplPickCamp(id) { upl.camp = id; upl.set = null; uplRenderModel(); }
function uplPickSet(id) { upl.set = id; uplRenderModel(); }
async function uplPickAd(id) {
  upl.modelAdId = id; upl.model = null; uplRenderModel();
  try {
    upl.model = await uplCall({ action: 'model', ad_id: id });
    if (!$('upl-budget').value && !upl.model.cbo) $('upl-budget').value = upl.model.summary.daily_budget || '';
  } catch (e) { toast('모델 광고 읽기 실패: ' + e.message); upl.modelAdId = null; }
  uplRenderModel(); uplRenderFiles();
}

/* ── 파일 ── */
function uplAddFiles(list) {
  for (const f of list) {
    const isVideo = /^video\//.test(f.type) || /\.(mp4|mov|m4v)$/i.test(f.name);
    const isImage = /^image\//.test(f.type) || /\.(jpe?g|png|webp)$/i.test(f.name);
    if (!isVideo && !isImage) { toast(`${f.name}: 지원하지 않는 형식`); continue; }
    if (isImage && f.size > 30 * 1024 * 1024) { toast(`${f.name}: 이미지는 30MB까지`); continue; }
    /* normalize('NFC'): 맥 파일명은 한글 자모 분리형(NFD) — 그대로 세트·광고명에 쓰면 Meta 검색·상품 매칭이 안 된다 (2026-09-07) */
    upl.files.push({ id: newId(), file: f, kind: isVideo ? 'video' : 'image', name: f.name.replace(/\.[^.]+$/, '').normalize('NFC'), text: null, status: '대기', media: null, result: null, sel: false });
  }
  uplRenderFiles();
}
/* ── 인스타 게시물로 만들기 (2026-10-18 사용자 요청) — 계정의 최근 게시물을 골라 표에 넣는다. 문구·소재는 게시물 그대로, 랜딩 링크만 입력 ── */
const uplIg = { rows: null, sel: new Set() };
async function uplIgOpen() {
  if (!admgrCfg()) return;
  $('abm-title').textContent = '인스타 게시물로 만들기'; $('abm-sub').style.display = 'none';
  $('abm-body').innerHTML = '<div style="padding:16px;color:#6b7280;font-size:.8rem;">인스타 게시물을 불러오는 중…</div>';
  $('admgr-budget-modal').classList.add('show');
  if (!uplIg.rows) {
    try { const r = await uplCall({ action: 'ig_media', limit: 60 }, {}); if (r.error) throw new Error(r.error); uplIg.rows = r.rows || []; }
    catch (e) { $('abm-body').innerHTML = `<div style="padding:16px;color:#dc2626;font-size:.8rem;">게시물 목록 실패: ${esc(e.message)}</div>`; return; }
  }
  uplIgRender();
}
function uplIgRender() {
  const rows = uplIg.rows, used = new Set(upl.files.filter(f => f.media && f.media.type === 'ig_post').map(f => f.media.media_id));
  const kind = p => p.product === 'REELS' ? '릴스' : p.type === 'VIDEO' ? '영상' : p.type === 'CAROUSEL_ALBUM' ? '슬라이드' : '이미지';
  $('abm-body').innerHTML = `
    <div style="font-size:.74rem;color:#6b7280;margin-bottom:8px;">최근 ${rows.length}개 · 캡션과 이미지가 그대로 광고가 돼요 · 이미 표에 있는 게시물은 흐리게</div>
    <div style="max-height:52vh;overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;">
      ${rows.map(p => `<label style="border:1px solid ${uplIg.sel.has(p.id) ? '#4f46e5' : '#e5e7eb'};border-radius:8px;padding:6px;cursor:pointer;font-size:.7rem;${used.has(p.id) ? 'opacity:.4;' : ''}">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;"><input type="checkbox" ${uplIg.sel.has(p.id) ? 'checked' : ''} ${used.has(p.id) ? 'disabled' : ''} onchange="this.checked?uplIg.sel.add('${p.id}'):uplIg.sel.delete('${p.id}');uplIgRender()" /><span style="color:#6b7280;">${kind(p)} · ${esc(p.at.slice(5, 10).replace('-', '/'))}</span></div>
        ${p.thumb ? `<img src="${esc(p.thumb)}" loading="lazy" style="width:100%;aspect-ratio:1;object-fit:cover;border-radius:6px;background:#f3f4f6;" onerror="this.style.visibility='hidden'" />` : ''}
        <div style="margin-top:4px;line-height:1.4;max-height:2.8em;overflow:hidden;color:#374151;">${esc(p.caption.split('\n')[0] || '(캡션 없음)')}</div></label>`).join('')}</div>
    <div style="display:flex;gap:8px;justify-content:space-between;align-items:center;margin-top:12px;">
      <button class="btn-ghost" style="font-size:.72rem;" onclick="uplIg.rows=null;uplIg.sel.clear();uplIgOpen()"><i class="fa-solid fa-rotate"></i> 새로고침</button>
      <div style="display:flex;gap:8px;"><button class="btn-ghost" onclick="closeModal('admgr-budget-modal')">취소</button>
      <button class="btn-analyze" onclick="uplIgAdd()" ${uplIg.sel.size ? '' : 'disabled'}>선택한 ${uplIg.sel.size}개 추가</button></div></div>`;
}
function uplIgAdd() {
  const link = '';   // 빈칸으로 — 모델 광고 링크를 미리 채웠더니 바꾸는 걸 놓쳐 다른 상품(런던 코트)으로 랜딩된 광고 2개 (2026-11-01). 빈칸이면 생성 전에 막힌다
  let n = 0;
  for (const p of uplIg.rows) {
    if (!uplIg.sel.has(p.id)) continue;
    const cap = (p.caption.split('\n')[0] || '').replace(/[#@]\S+/g, '').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 16);
    upl.files.push({ id: newId(), file: null, kind: p.type === 'VIDEO' ? 'video' : 'image', name: `${cap || '인스타게시물'}_인스타게시물_${p.at.slice(2, 10).replace(/-/g, '')}`.normalize('NFC'),
      text: { message: '', title: '', description: '', link, cta: 'LEARN_MORE' }, status: '게시물 (전송 불필요)', media: { type: 'ig_post', media_id: p.id, thumbnail_url: p.thumb, url: p.thumb, permalink: p.permalink, _fresh: true }, result: null, sel: false });
    n++;
  }
  uplIg.sel.clear(); closeModal('admgr-budget-modal'); uplRenderFiles();
  toast(`인스타 게시물 ${n}개를 표에 넣었어요 — 세트명과 랜딩 링크를 확인하세요`);
}
/* 줄의 X — 등록 소재(아직 광고 안 만든 것)는 등록까지 지운다 (2026-12-21 사용자 요청: 빼기만 하면 메뉴를 다시 열 때 돌아와서 삭제가 안 되는 것처럼 보였음).
   방금 고른 파일·이미 광고가 만들어진 줄·삭제 권한이 없는 사람은 전처럼 이 목록에서만 뺀다 */
async function uplDelFile(id) {
  const f = upl.files.find(f => f.id === id); if (!f) return;
  if (f.creative_id && !f.result && dnrbCan('delete')) {
    if (!confirm(`'${f.name}' 등록을 삭제할까요? (Meta 보관함의 파일은 남아요)`)) return;
    try { await uplCall({ action: 'creative_del' }, { id: f.creative_id }); }
    catch (e) { toast('삭제 실패: ' + e.message, 'err'); return; }
    if (typeof reg === 'object' && Array.isArray(reg.list)) reg.list = reg.list.filter(x => x.id !== f.creative_id);   // 소재 업로드 목록·메뉴 배지도 같이
    toast('삭제했어요'); uplBadgeRefresh();
  }
  upl.files = upl.files.filter(x => x.id !== id); uplRenderFiles();
}
const fmtMB = n => (n / 1048576).toFixed(1) + ' MB';
/* 마진 구간별 세트 예산 자동 기입 (2026-11-11 사용자 요청) — 세트명의 마진 숫자(천 원 단위, 상품명_…_마진_YYMMDD_test) 기준:
   2.5만 미만 15,000 · 4만 미만 20,000 · 5.5만 미만 25,000 · 6.5만 미만 30,000 · 7.5만 미만 35,000 · 그 이상 40,000 (2026-11-11 4만↑ 구간 세분). 직접 고친 칸(budgetSet)은 그대로, 마진 숫자가 없으면 기본 일예산 */
const uplMarginOf = name => { const m = String(name || '').match(/_(\d{1,3})_\d{6}(?:_test)?$/); return m ? Number(m[1]) : null; };
const uplMarginBudget = name => { const k = uplMarginOf(name); return k == null ? null : k < 25 ? 15000 : k < 40 ? 20000 : k < 55 ? 25000 : k < 65 ? 30000 : k < 75 ? 35000 : 40000; };
function uplRenderFiles() {
  for (const f of upl.files) if (!f.budgetSet && !f.result) f.budget = uplMarginBudget(f.name);
  const box = $('upl-files');
  setTimeout(() => mediaRefresh(upl.files.filter(f => !f.file), uplRenderFiles), 0);   // 등록 소재에서 온 파일의 만료된 썸네일 주소 새로 받기
  if (!upl.files.length) { box.innerHTML = ''; $('upl-run').textContent = ' 광고 생성'; uplSelBtn(); return; }
  box.innerHTML = `<div class="table-wrap"><table>
    <thead><tr><th style="width:28px;"><input type="checkbox" title="전체 선택" ${upl.files.length && upl.files.every(f => f.sel) ? 'checked' : ''} onchange="uplSelAll(this.checked)" /></th><th style="text-align:left;">파일</th><th style="text-align:left;">세트명 · 광고명</th><th title="비우면 아래 기본 일예산 적용">세트 예산</th><th>문구</th><th style="text-align:left;">상태</th><th></th></tr></thead>
    <tbody>${upl.files.map((f, i) => `<tr>
      <td><input type="checkbox" ${f.sel ? 'checked' : ''} onchange="upl.files[${i}].sel=this.checked;uplSelBtn()" /></td>
      <td style="font-size:.78rem;"><div style="display:flex;gap:8px;align-items:flex-start;">${mediaThumbPv(f.file ? (f.thumbUrl || (f.thumbUrl = (() => { try { return URL.createObjectURL(f.file); } catch (e) { return ''; } })())) : mediaThumbSrc(f.media), f.kind, 40, { title: f.file ? f.file.name : f.name, kind: f.kind, local: f.file ? f.thumbUrl : null, media: f.media })}<div>${esc(f.file ? f.file.name : f.name)}<div style="color:#9ca3af;font-size:.7rem;">${f.file ? fmtMB(f.file.size) : f.media && f.media.type === 'ig_post' ? `<i class="fa-brands fa-instagram" style="color:#be185d;"></i> 인스타 게시물${f.product_name ? ' · ' + esc(f.product_name) : ' · <span style="color:#b45309;">상품을 골라 주세요</span>'}` : `<i class="fa-solid fa-cloud" style="color:#4f46e5;"></i> 등록 소재${f.product_name ? ' · ' + esc(f.product_name) : ''}${f.registered_at ? ' · ' + f.registered_at.slice(5, 10) : ''}`}</div></div></div></td>
      <td>${f.media && f.media.type === 'ig_post' && !f.result ? `<div style="position:relative;margin-bottom:4px;"><input class="inp" value="${esc(f.product ? f.product.name : '')}" placeholder="상품 검색 — 두 글자 이상 치면 목록이 떠요" style="min-width:260px;background:#fff;font-size:.76rem;" oninput="uplIgSearch(${i}, this.value, this)" onfocus="uplIgSearch(${i}, this.value, this)" ${upl.running?'disabled':''} /><div id="upl-ig-hits-${i}" style="display:none;position:absolute;left:0;right:0;top:100%;z-index:20;background:#fff;border:1px solid #c7d2fe;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:220px;overflow:auto;"></div></div>` : ''}<input class="inp" value="${esc(f.name)}" style="min-width:260px;background:#fff;font-size:.8rem;" oninput="upl.files[${i}].name=this.value" ${upl.running?'disabled':''} /></td>
      <td style="text-align:center;">${upl.model && upl.model.cbo ? '<span style="color:#9ca3af;font-size:.72rem;">CBO</span>' : `<input class="inp" type="number" min="1000" step="1000" value="${f.budget || ''}" placeholder="${$('upl-budget').value || '기본'}" style="width:96px;background:#fff;font-size:.78rem;text-align:right;" oninput="upl.files[${i}].budget=Number(this.value)||null;upl.files[${i}].budgetSet=true" ${upl.running||f.result?'disabled':''} title="${!f.budgetSet && uplMarginOf(f.name) != null ? `마진 ${uplMarginOf(f.name)}천 원 → 자동 ${f.budget.toLocaleString()}원 (고치면 그 값 유지)` : '비우면 기본 일예산'}" />`}</td>
      <td style="text-align:center;">${f.media && f.media.type === 'ig_post' ? `<input class="inp" value="${esc((f.text || {}).link || '')}" placeholder="랜딩 링크 https://…" style="min-width:220px;background:#fff;font-size:.76rem;" oninput="upl.files[${i}].text.link=this.value.trim()" ${upl.running ? 'disabled' : ''} title="문구·소재는 게시물 그대로 — 버튼 링크만 입력" />` : `<button class="btn-ghost" style="padding:3px 10px;font-size:.72rem;" onclick="uplTextOpen(${i})" title="${f.creative_id && f.text ? '소재 등록 때 저장된 문구 (상품 고정본)' : ''}">${f.regen ? (uplGenCurIds().has(f.creative_id) ? '<i class="fa-solid fa-spinner fa-spin" style="color:#4f46e5;"></i> <b style="color:#4f46e5;">생성 중</b>' : `<i class="fa-regular fa-clock" style="color:#b45309;"></i> ${f.genTest ? '테스트 ' : ''}${f.text && !f.genTest ? '재생성' : '생성'} 대기`) : copyHasNote(f.text || upl.commonText) ? '<b style="color:#dc2626;"><i class="fa-solid fa-triangle-exclamation"></i> AI 안내문 섞임</b>' : f.text && f.text.style === 'test' ? '<i class="fa-solid fa-flask" style="color:#7c3aed;"></i> <b style="color:#7c3aed;">테스트 문구</b>' : f.text ? `<i class="fa-solid fa-check" style="color:#15803d;"></i> ${f.creative_id ? '저장 문구' : '기입됨'}` : upl.commonText ? '<i class="fa-solid fa-check" style="color:#6b7280;"></i> 일괄' : '<i class="fa-solid fa-pen"></i> 기입'}</button>`}</td>
      <td style="font-size:.78rem;${/실패/.test(f.status)?'color:#dc2626;':/완료/.test(f.status)?'color:#15803d;font-weight:700;':''}">${esc(f.status)}${f.result ? ` <a href="https://adsmanager.facebook.com/adsmanager/manage/ads?act=${upl.model&&upl.model.account_id||''}&selected_ad_ids=${f.result.ad_id}" target="_blank" style="font-size:.7rem;">열기</a>` : ''}</td>
      <td>${upl.running ? '' : `<button class="btn-ghost btn-danger-ghost" style="padding:3px 9px;font-size:.7rem;" onclick="uplDelFile('${f.id}')"><i class="fa-solid fa-xmark"></i></button>`}</td>
    </tr>`).join('')}</tbody></table></div>`;
  if (upl.files.some(f => f.media && f.media.type === 'ig_post') && !admgr.productsLoading && typeof admgrLoadProducts === 'function' && (!admgr.products || Date.now() - (lsGet('adc_admgr_products2_at', 0) || 0) > 6 * 3600 * 1000)) { admgr.productsLoading = true; admgrLoadProducts().then(uplRenderFiles); }   // 상품 검색용 — 저장된 목록이 6시간 넘었으면 새로 (신상품이 안 뜨던 실사례 2026-10-18)
  uplSelBtn(); uplGenBox();
}
function uplIgSearch(i, q, inp) {   // 상품 검색 — 띄어쓰기로 나눈 단어가 모두 들어간 상품 (괄호 안 포함), 최대 12개
  const box = $('upl-ig-hits-' + i); if (!box) return;
  const words = String(q || '').normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
  if (words.join('').length < 2) { box.style.display = 'none'; return; }
  if (!admgr.products) { box.innerHTML = '<div style="padding:8px 10px;font-size:.74rem;color:#9ca3af;">상품 목록 불러오는 중…</div>'; box.style.display = 'block'; return; }
  const hits = admgr.products.filter(p => { const n = p.name.normalize('NFC').toLowerCase(); return words.every(w => n.includes(w)); }).slice(0, 12);
  box.innerHTML = hits.length ? hits.map(p => `<div onmousedown="event.preventDefault();uplIgPick(${i}, ${p.no})" style="padding:6px 10px;font-size:.76rem;cursor:pointer;border-bottom:1px solid #f3f4f6;" onmouseover="this.style.background='#eef2ff'" onmouseout="this.style.background=''">${esc(p.name)} <span style="color:#9ca3af;">· ${Number(p.price).toLocaleString()}원</span></div>`).join('')
    : `<div style="padding:8px 10px;font-size:.74rem;color:#9ca3af;">맞는 상품이 없어요 — 다른 단어로 찾아보거나 <a href="#" onmousedown="event.preventDefault();uplIgProdsReload(${i}, '${esc(q)}')" style="color:#4f46e5;">상품 목록 새로 받기</a> (신상품은 목록이 오래됐을 수 있어요)</div>`;
  box.style.display = 'block';
  if (inp && !inp._blur) { inp._blur = true; inp.addEventListener('blur', () => setTimeout(() => { box.style.display = 'none'; }, 150)); }
}
async function uplIgProdsReload(i, q) {   // 카페24에서 상품 목록을 다시 받고 같은 검색어로 다시 찾기
  const box = $('upl-ig-hits-' + i); if (box) { box.innerHTML = '<div style="padding:8px 10px;font-size:.74rem;color:#9ca3af;">카페24 상품 목록 새로 받는 중…</div>'; box.style.display = 'block'; }
  try { await admgrLoadProducts(); } catch (e) { toast('상품 목록 실패: ' + e.message); }
  uplRenderFiles();
  const inp = document.querySelector('#upl-files tbody tr:nth-child(' + (i + 1) + ') input[placeholder^="상품 검색"]');
  if (inp) { inp.value = q; inp.focus(); uplIgSearch(i, q, inp); }
}
function uplIgPick(i, no) {   // 게시물 행에 상품 지정 → 이름은 소재 업로드 규칙(상품명_인스타게시물_마진_YYMMDD_test), 링크는 그 상품 URL
  const f = upl.files[i], p = (admgr.products || []).find(x => String(x.no) === String(no));
  if (!p) return;
  const ver = typeof regVerTag === 'function' ? regVerTag(p.name) : '', core = (ver ? ver + ' ' : '') + coreName(p.name);
  const margin = Math.floor(Math.max(0, (p.price || 0) - (p.supply || 0)) / 1000), ymd = todayStr(0).replace(/-/g, '').slice(2);
  f.product = p; f.product_no = p.no; f.product_name = p.name; f.url = productUrl(p.no);
  f.name = `${core}_인스타게시물_${margin}_${ymd}_test`;
  f.text.link = f.url;   // 고른 상품 링크로 항상 덮어씀 — 비어 있을 때만 넣었더니 미리 채워진 모델 광고 링크(런던 코트)가 남았다 (2026-11-01)
  uplRenderFiles();
}
function uplSelAll(on) { for (const f of upl.files) f.sel = on; uplRenderFiles(); }
function uplSelBtn() {
  const n = upl.files.filter(f => f.sel).length, b = $('upl-text-sel'), bb = $('upl-budget-sel');
  const nRun = (n ? upl.files.filter(f => f.sel) : upl.files).filter(f => !f.result).length;
  $('upl-run').innerHTML = `<i class="fa-solid fa-rocket"></i> ${n ? `체크한 ${nRun}개만 광고 생성` : `광고 생성 (${nRun}개)`}`;
  $('upl-run').title = n ? '체크를 모두 풀면 전체를 생성해요' : '파일을 체크하면 그것만 생성해요';
  b.disabled = !n; b.innerHTML = `<i class="fa-solid fa-pen-to-square"></i> 선택 파일 문구 기입${n ? ` (${n})` : ''}`;
  if (bb) { bb.disabled = !n; bb.innerHTML = `<i class="fa-solid fa-coins"></i> 선택 파일 예산 입력${n ? ` (${n})` : ''}`; }
  const gt = $('upl-gen-test'), nt = upl.files.filter(f => f.sel && f.creative_id && f.product_no && !f.result && !f.regen).length;
  if (gt) { gt.disabled = !nt; gt.innerHTML = `<i class="fa-solid fa-flask"></i> 테스트 문구 생성${nt ? ` (${nt})` : ''}`; }
  const gc = $('upl-gen-copy'), ng = uplGenTargets().length;
  if (gc) { gc.disabled = !ng; gc.innerHTML = `<i class="fa-solid fa-wand-magic-sparkles"></i> ${n ? '체크한 것 중 ' : ''}문구 없는 소재 문구 생성${ng ? ` (${ng})` : ''}`; }
  const rg = $('upl-regen-sel'), nr = upl.files.filter(f => f.sel && f.creative_id).length;
  if (rg) { rg.disabled = !nr; rg.innerHTML = `<i class="fa-solid fa-rotate"></i> 선택 소재 문구 다시 생성${nr ? ` (${nr})` : ''}`; }
}
async function uplRegenSel() {   // 체크한 등록 소재에 '문구 다시 생성' 표시 → 바탕화면 문구생성.command가 그 상품만 새로 만든다
  const rows = upl.files.filter(f => f.sel && f.creative_id && !f.result);
  if (!rows.length) { toast('등록 소재를 체크하세요 (직접 올린 파일은 해당 없음)'); return; }
  if (!confirm(`체크한 ${rows.length}개 소재의 상품 문구를 다시 만들까요?\n이 맥이 1분 안에 받아서 그 상품만 새로 만들어요.`)) return;
  let n = 0;
  for (const f of rows) { try { await uplCall({ action: 'creative_save' }, { id: f.creative_id, regen: true }); f.regen = true; n++; } catch (e) { toast('표시 실패: ' + e.message); } }
  uplRenderFiles(); toast(`${n}개 다시 생성을 요청했어요 — 아래 상자에서 진행 상황을 볼 수 있어요`); if (n) { UPL_GEN.reqAt = Date.now(); uplGenWatch(); }
}
/* 문구 없는 소재 문구 생성 (2026-11-11 사용자 요청) — 화면은 '생성 요청'(regen 표시)만 남기고, 이 맥의 자동 실행(launchd → gen-copy.mjs --flagged)이
   1분마다 받아 Claude 구독으로 만든다. 화면은 20초마다 결과를 확인해 문구를 채운다 (요청이 풀렸는데 문구가 없으면 실패 — 맥 로그 확인) */
const uplGenTargets = () => { const pend = upl.files.filter(f => f.creative_id && f.product_no && !f.result && !f.text && !f.regen); return pend.some(f => f.sel) ? pend.filter(f => f.sel) : pend; };
async function uplGenCopy() {
  const rows = uplGenTargets(); if (!rows.length) { toast('문구 없는 등록 소재가 없어요'); return; }
  let n = 0;
  for (const f of rows) { try { await uplCall({ action: 'creative_save' }, { id: f.creative_id, regen: true }); f.regen = true; n++; } catch (e) { toast('요청 실패: ' + e.message); } }
  uplRenderFiles();
  if (n) { UPL_GEN.reqAt = Date.now(); toast(`${n}개 문구 생성을 요청했어요 — 아래 상자에서 진행 상황을 볼 수 있어요`); uplGenWatch(); }
}
/* '테스트' 문구 (2026-11-26 사용자 요청) — 릴스 대본 다섯 단계를 광고 문구로. 체크한 소재만, 그 소재에만 넣고 상품 고정 문구는 그대로.
   요청 = 공유 상태 gencopy_style {ids:{소재id:'test'}} + regen 표시 → 맥(gen-copy.mjs --flagged)이 테스트 지시·상세 이미지 글·쇼핑몰 후기로 생성 */
async function uplGenTest() {
  const rows = upl.files.filter(f => f.sel && f.creative_id && f.product_no && !f.result && !f.regen);
  if (!rows.length) { toast('테스트 문구를 만들 등록 소재를 체크하세요'); return; }
  if (!confirm(`체크한 ${rows.length}개 소재에 '테스트' 문구를 만들까요?\n그 소재의 문구만 바뀌고, 상품에 고정된 문구와 다른 소재는 그대로예요.`)) return;
  let ok = false;
  for (let i = 0; i < 3 && !ok; i++) {   // 다른 사람이 동시에 저장하면 최신본 위에 다시
    try {
      const g = await sbCall('client-log', { action: 'state_get', key: 'gencopy_style' });
      const ids = { ...((g && g.data && g.data.ids) || {}) }; for (const f of rows) ids[f.creative_id] = 'test';
      const r = await sbCall('client-log', { action: 'state_set' }, { key: 'gencopy_style', base: (g && g.ver) || null, data: { ids } });
      ok = !r.conflict;
    } catch (e) { toast('요청 실패: ' + e.message); return; }
  }
  if (!ok) { toast('요청 실패 — 잠시 후 다시 눌러 주세요'); return; }
  let n = 0;
  for (const f of rows) { try { await uplCall({ action: 'creative_save' }, { id: f.creative_id, regen: true }); f.regen = true; f.genTest = true; n++; } catch (e) { toast('요청 실패: ' + e.message); } }
  uplRenderFiles();
  if (n) { UPL_GEN.reqAt = Date.now(); toast(`${n}개 테스트 문구를 요청했어요 — 아래 상자에서 진행 상황을 볼 수 있어요`); uplGenWatch(); }
}
let uplGenTimer = null;
const UPL_GEN = { reqAt: 0, prog: null, tick: 0, closed: false };   // 진행 상황 (2026-11-11 사용자 요청) — 맥이 적는 shared_state 'gencopy_progress'를 4초마다 읽는다
function uplGenWatch() {
  if (!UPL_GEN.reqAt) UPL_GEN.reqAt = Date.now();
  UPL_GEN.closed = false;
  uplGenBox();
  if (uplGenTimer) return;
  uplGenTimer = setInterval(uplGenPoll, 4000); uplGenPoll();
}
async function uplGenPoll() {
  const wait = upl.files.filter(f => f.creative_id && f.regen && !f.result);
  let changed = false;
  try {
    const g = await sbCall('client-log', { action: 'state_get', key: 'gencopy_progress' + (ACCT ? '_' + ACCT : '') });   // 맥이 몰별로 따로 적는다
    const before = UPL_GEN.prog ? UPL_GEN.prog.results.length + UPL_GEN.prog.phase : '';
    UPL_GEN.prog = g && g.data && Array.isArray(g.data.results) ? g.data : null;   // 모양이 다르면 무시
    changed = !!UPL_GEN.prog && UPL_GEN.prog.results.length + UPL_GEN.prog.phase !== before;
  } catch (e) { /* 다음 차례에 */ }
  if (wait.length && (changed || ++UPL_GEN.tick % 5 === 0)) {   // 상품 하나가 끝났거나 20초마다 → 소재 문구 확인
    try {
      const { rows } = await uplCall({ action: 'creatives_list', status: 'registered', limit: 300 });
      const by = new Map(rows.map(r => [r.id, r]));
      let done = 0; const failed = [];
      for (const f of wait) {
        const r = by.get(f.creative_id); if (!r || r.regen) continue;
        f.regen = false; f.genTest = false;
        if (r.text && r.text.message) { f.text = { ...r.text, link: r.text.link || f.url }; done++; } else failed.push(f.product_name || f.name);
      }
      if (done) toast(`문구 ${done}개가 만들어졌어요`);
      if (failed.length) toast(`문구 생성 실패 ${failed.length}개 — ${failed[0]}${failed.length > 1 ? ' 외' : ''} (이유는 진행 상황 상자에)`, 'err');
    } catch (e) { /* 다음 차례에 */ }
  }
  // 표는 바뀐 게 있을 때만 다시 그린다 (4초마다 다시 그리면 입력 중인 칸의 커서가 날아감) — 경과 시간은 상자만 갱신
  const p = UPL_GEN.prog, key = [p && p.phase, p && p.cur && p.cur.no, p && p.results.length, upl.files.filter(f => f.regen).length].join('|');
  if (key !== UPL_GEN.key) { UPL_GEN.key = key; uplRenderFiles(); } else uplGenBox();
  if (!upl.files.some(f => f.creative_id && f.regen && !f.result) && !(p && p.phase === 'running')) { clearInterval(uplGenTimer); uplGenTimer = null; }
}
function uplGenCurIds() { const p = UPL_GEN.prog; return p && p.phase === 'running' && p.cur ? new Set(p.cur.ids || []) : new Set(); }
function uplGenBox() {
  let box = $('upl-gen-box');
  if (!box) { const files = $('upl-files'); if (!files) return; box = document.createElement('div'); box.id = 'upl-gen-box'; files.parentNode.insertBefore(box, files); }
  const p = UPL_GEN.prog, wait = upl.files.filter(f => f.creative_id && f.regen && !f.result);
  const mine = p && UPL_GEN.reqAt && Date.parse(p.run_at) >= UPL_GEN.reqAt - 90000 ? p : null;   // 내가 요청한 뒤(또는 직전)에 시작한 실행만
  if (UPL_GEN.closed || (!wait.length && !mine)) { box.innerHTML = ''; return; }
  const sec = iso => Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000)), mmss = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  let head;
  if (mine && mine.phase === 'running') {
    const n = mine.results.length, pct = Math.round(n / Math.max(1, mine.total) * 100);
    head = `<b><i class="fa-solid fa-spinner fa-spin" style="color:#4f46e5;"></i> 맥에서 문구 만드는 중 — ${n}/${mine.total} 상품 완료</b>
      <div style="height:6px;background:#e0e7ff;border-radius:99px;margin:6px 0;overflow:hidden;"><div style="height:100%;width:${pct}%;background:#4f46e5;"></div></div>
      ${mine.cur ? `<div>지금: <b>${esc(mine.cur.name || '#' + mine.cur.no)}</b> · ${mmss(sec(mine.cur.started))} 경과 <span style="color:#9ca3af;">(${ACCT ? '국내 방식으로 만든 뒤 일본어로 번역 — 보통 1~2분' : '보통 20~40초'})</span></div>` : ''}`;
  } else if (wait.length) {
    const s = Math.floor((Date.now() - UPL_GEN.reqAt) / 1000);
    head = s < 100 ? `<b><i class="fa-regular fa-clock" style="color:#4f46e5;"></i> 맥이 요청을 받기를 기다리는 중 — ${s}초</b> <span style="color:#6b7280;">(1분 안에 시작해요 · 대기 ${wait.length}개)</span>`
      : `<b style="color:#b45309;"><i class="fa-solid fa-triangle-exclamation"></i> 맥이 아직 받지 않았어요 — ${mmss(s)}</b><div style="color:#6b7280;">맥이 꺼져 있거나 잠자기 상태일 수 있어요. 맥을 켜면 이어서 만들어요.</div>`;
  } else {
    const bad = mine.results.filter(r => !r.ok).length;
    head = `<b style="color:${bad ? '#b45309' : '#15803d'};"><i class="fa-solid ${bad ? 'fa-triangle-exclamation' : 'fa-check'}"></i> 끝 — ${mine.results.length - bad}개 상품 완료${bad ? ` · ${bad}개 실패` : ''}</b>`;
  }
  const res = mine ? mine.results.map(r => `<div style="font-size:.74rem;${r.ok ? 'color:#15803d;' : 'color:#dc2626;'}">${r.ok ? '✓' : '✗'} ${r.test ? '🧪 ' : ''}${esc(r.name || '#' + r.no)}${r.ok ? ` — ${r.test ? '테스트 문구, ' : ''}소재 ${r.n}개에 채움` : ` — ${esc(r.err || '')}`}</div>`).join('') : '';
  box.innerHTML = `<div class="info-bar" style="display:block;margin-bottom:10px;position:relative;font-size:.8rem;">${head}${res ? `<div style="margin-top:6px;">${res}</div>` : ''}
    <button class="btn-ghost" style="position:absolute;top:6px;right:6px;padding:1px 7px;font-size:.7rem;" onclick="UPL_GEN.closed=true;uplGenBox()" title="닫기">✕</button></div>`;
}
function uplBudgetSel() {   // 체크한 파일들의 세트 예산을 한 번에 지정
  const rows = upl.files.filter(f => f.sel && !f.result); if (!rows.length) { toast('파일을 먼저 체크하세요'); return; }
  const v = prompt(`선택한 ${rows.length}개 파일의 세트당 일예산 (원)\n비우면 마진 기준 자동 예산으로 되돌려요`, $('upl-budget').value || '');
  if (v === null) return;
  const n = Number(String(v).replace(/[^\d]/g, '')) || null;
  if (n && (n < 1000 || n > 300000)) { toast('1,000~300,000원 사이로 입력하세요'); return; }
  for (const f of rows) { f.budget = n; f.budgetSet = !!n; }   // 비우면 마진 자동 예산으로 (없으면 기본)   // 체크는 유지 — 이어서 '체크한 것만 광고 생성'에 쓰인다 (2026-09-28)
  uplRenderFiles(); toast(n ? `${rows.length}개 파일 예산을 ${n.toLocaleString()}원으로 지정했어요` : `${rows.length}개 파일을 자동 예산(마진 기준·없으면 기본)으로 되돌렸어요`);
}

/* ── 문구 모달: idx=-1 → 전체 일괄, 아니면 해당 행 ── */
let uplTextIdx = -1;
/* 공용 문구 모달: title, 초기값, 적용 콜백. opts.linkOptional → 여러 파일에 적용할 때 URL 비워도 됨(파일별 URL 유지) */
const TEXT_MODAL = { onApply: null, linkOptional: false };
function textModalOpen(title, base, onApply, opts) {
  TEXT_MODAL.onApply = onApply; TEXT_MODAL.linkOptional = !!(opts && opts.linkOptional);
  $('upl-text-title').textContent = title;
  $('ut-cta').innerHTML = UPL_CTA.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  uplTextFill(base);
  $('upl-text-modal').classList.add('show'); $('ut-message').focus();
}
function uplTextOpen(idx) {
  uplTextIdx = idx;
  const selected = upl.files.filter(f => f.sel);
  if (idx === -2 && !selected.length) { toast('파일을 먼저 체크하세요'); return; }
  const f0 = idx >= 0 ? upl.files[idx] : idx === -2 ? selected[0] : null;
  const fallback = upl.commonText || (upl.model && upl.model.text) || { message: '', title: '', description: '', link: '', cta: 'LEARN_MORE' };
  const base = (f0 && f0.text) || (f0 && f0.url ? { ...fallback, link: f0.url } : fallback);   // 등록 소재는 상품 URL을 기본으로
  const title = idx >= 0 ? `광고 문구 — ${upl.files[idx].name}` : idx === -2 ? `광고 문구 — 선택한 ${selected.length}개 파일에 적용` : '광고 문구 일괄 기입 (모든 파일에 적용 · 등록 소재는 상품 URL 유지)';
  textModalOpen(title, base, t => {
    let n = 0;
    if (uplTextIdx >= 0) {
      const f = upl.files[uplTextIdx];
      if (f.text && f.text.style === 'test' && f.creative_id) {   // 테스트 문구는 그 소재에만 저장 — 상품 고정 문구·같은 상품 소재로 번지지 않게
        f.text = { ...t, style: 'test' };
        uplCall({ action: 'creative_save' }, { id: f.creative_id, text: f.text }).catch(e => toast('서버 저장 실패: ' + e.message));
      } else { f.text = t; uplTextPersist([f], t); }
    }
    else if (uplTextIdx === -2) { const sel = upl.files.filter(f => f.sel); for (const f of sel) { f.text = { ...t, link: f.url || t.link }; n++; } uplTextPersist(sel, t); }   /* 체크 유지 (2026-09-28) */
    else { upl.commonText = t; for (const f of upl.files) if (!(f.media && f.media.type === 'ig_post')) f.text = null; }   // 인스타 게시물 행은 링크만 쓰므로 유지
    uplRenderFiles();
    toast(uplTextIdx >= 0 ? '이 파일의 문구를 저장했어요' : uplTextIdx === -2 ? `선택한 ${n}개 파일에 문구를 적용했어요` : '모든 파일에 문구를 적용했어요');
  }, { linkOptional: idx < 0 });
}
function uplTextFill(t) { $('ut-message').value = t.message || ''; $('ut-title').value = t.title || ''; $('ut-description').value = t.description || ''; $('ut-link').value = t.link || ''; $('ut-cta').value = t.cta || 'LEARN_MORE'; }
function uplTextReset() { if (!upl.model) { toast('모델 광고를 먼저 선택하세요 (광고 업로드 탭)'); return; } const link = $('ut-link').value; uplTextFill({ ...upl.model.text, link: link || upl.model.text.link }); }
function uplTextApply() {
  const t = { message: $('ut-message').value.trim(), title: $('ut-title').value.trim(), description: $('ut-description').value.trim(), link: $('ut-link').value.trim(), cta: $('ut-cta').value };
  if (t.link && !/^https?:\/\//.test(t.link)) { toast('웹사이트 URL은 http(s)://로 시작해야 해요'); return; }
  if (!t.link && !TEXT_MODAL.linkOptional) { toast('웹사이트 URL을 입력하세요'); return; }
  if (!t.message) { toast('본문을 입력하세요'); return; }
  closeModal('upl-text-modal');
  if (TEXT_MODAL.onApply) TEXT_MODAL.onApply(t);
}

/* 등록 소재의 문구를 고쳐 저장하면 서버에 저장 + 같은 상품의 대기 소재 전부 + 상품 고정본까지 같은 문구로 (상품마다 1회 호출) */
async function uplTextPersist(files, t) {
  const byNo = new Map();
  for (const f of files) if (f.creative_id && f.product_no && !f.result && !byNo.has(f.product_no)) byNo.set(f.product_no, f);
  let total = 0;
  for (const [no, f] of byNo) {
    try {
      const { applied } = await uplCall({ action: 'creative_save' }, { id: f.creative_id, text: { ...t, link: f.url || t.link }, apply_product: true });
      for (const o of upl.files) if (o.creative_id && o.product_no === no && !o.result && !(o !== f && o.text && o.text.style === 'test')) { o.text = { ...t, link: o.url || t.link }; o.regen = false; }   // 다른 소재의 테스트 문구는 그대로 (서버와 같은 규칙)
      total += applied;
    } catch (e) { toast('서버 저장 실패: ' + e.message); }
  }
  if (byNo.size) { uplRenderFiles(); reg.list = null; toast(ACCT ? `저장했어요 — 같은 상품 일본 대기 소재 ${total}개에도 넣었어요` : `저장했어요 — 같은 상품 대기 소재 ${total}개와 상품 고정 문구도 함께 바꿨어요`); }
}

/* ── 진단: 쓰기 토큰의 페이지 권한 + validate_only (생성 없음) ── */
async function uplDiagnose() {
  if (!upl.modelAdId) { toast('① 모델 광고를 먼저 선택하세요'); return; }
  uplLog('연결 진단 시작 (실제 생성 없음)');
  try {
    const d = await uplCall({ action: 'diagnose', ad_id: upl.modelAdId });
    uplLog(`쓰기 토큰 사용자: ${d.me && d.me.name ? d.me.name : d.me} · 권한: ${Array.isArray(d.permissions) ? d.permissions.join(', ') : d.permissions}`);
    if (d.app) uplLog(`토큰 발급 앱: ${d.app.name ? `${d.app.name} (ID ${d.app.id})` : d.app} — 크리에이티브 생성에는 이 앱이 '라이브(공개) 모드'여야 해요`);
    const pageOk = d.page && d.page.id;
    uplLog(pageOk ? `페이지 접근 OK: ${d.page.name}` : `페이지 접근 불가 — 비즈니스 설정에서 시스템 사용자에게 페이지 자산을 추가하고 토큰을 재발급하세요 (SETUP-광고업로드.md)`, pageOk ? 'ok' : 'err');
    if (d.instagram) uplLog(d.instagram.username ? `인스타그램 접근 OK: @${d.instagram.username}` : `인스타그램 접근 불가: ${d.instagram}`, d.instagram.username ? 'ok' : 'err');
    const v = await uplCall({ action: 'validate', ad_id: upl.modelAdId });
    for (const k of ['adset', 'creative', 'ad']) uplLog(`${{ adset: '광고세트', creative: '크리에이티브', ad: '광고' }[k]} 생성 검증: ${v[k] === 'skip' ? '건너뜀 (인스타 게시물 광고 — 실제 생성은 올린 파일·문구로 해요)' : v[k]}`, v[k] === 'ok' || v[k] === 'skip' ? 'ok' : 'err');
    const all = ['adset', 'creative', 'ad'].every(k => v[k] === 'ok' || v[k] === 'skip');
    uplLog(all ? '진단 통과 — 광고 생성 가능' : '진단 실패 항목이 있어요 — 위 메시지를 확인하세요', all ? 'ok' : 'err');
  } catch (e) { uplLog('진단 실패: ' + e.message, 'err'); }
}

/* ── 실행 ── */
function uplLog(msg, cls) {
  const box = $('upl-log'); box.style.display = 'block';
  const t = new Date().toTimeString().slice(0, 8);
  box.insertAdjacentHTML('beforeend', `<div style="${cls==='ok'?'color:#4ade80;':cls==='err'?'color:#f87171;':''}">${t} ${cls==='ok'?'✓':cls==='err'?'✗':'→'} ${esc(msg)}</div>`);
  box.scrollTop = box.scrollHeight;
}
function uplSetStatus(f, s) { f.status = s; uplRenderFiles(); }
async function uplUploadMedia(f, pin) {
  /* 끌어다 놓은 뒤 원본이 이동·삭제·수정되면 브라우저가 파일을 못 읽어 fetch가 "Failed to fetch"로만 실패한다 (2026-10-12 실사례: 3개 전부 0초 실패, 서버는 정상) → 먼저 1바이트 읽어 분명한 메시지로 */
  try { await f.file.slice(0, 1).arrayBuffer(); }
  catch { throw new Error('파일을 읽을 수 없어요 — 끌어다 놓은 뒤 원본이 옮겨지거나 지워진 것 같아요. 파인더에서 파일을 다시 끌어다 놓아 주세요'); }
  if (f.kind === 'image') {
    const fd = new FormData(); fd.append('pin', pin); fd.append('file', f.file, f.file.name);
    const r = await uplCall({ action: 'image' }, fd);
    return { type: 'image', image_hash: r.image_hash, url: r.url || null };   // url: 썸네일용 (Meta 보관함 주소)
  }
  const size = f.file.size;
  const st = await uplCall({ action: 'video_start' }, { pin, file_size: size });
  let start = st.start_offset, end = st.end_offset;
  while (start < size) {
    const to = Math.min(end, start + UPL_CHUNK, size);
    const fd = new FormData(); fd.append('pin', pin); fd.append('session_id', st.session_id); fd.append('start_offset', String(start));
    fd.append('chunk', f.file.slice(start, to), 'chunk');
    let r;
    try { r = await uplCall({ action: 'video_chunk' }, fd); }
    catch (e) {
      if (/PIN/.test(e.message) || UPL_CHUNK <= 1024 * 1024) throw e;
      UPL_CHUNK = Math.floor(UPL_CHUNK / 2);   // 요청 크기 한도로 보이면 조각을 줄여 같은 위치부터 재시도
      uplLog(`${f.name}: 조각 전송 실패(${e.message.slice(0, 60)}) → ${fmtMB(UPL_CHUNK)} 조각으로 재시도`);
      continue;
    }
    start = r.start_offset; end = r.end_offset;
    uplSetStatus(f, `영상 전송 ${Math.round(start / size * 100)}%`);
  }
  await uplCall({ action: 'video_finish' }, { pin, session_id: st.session_id, title: f.name });
  uplSetStatus(f, 'Meta 영상 처리 대기…');
  for (let i = 0; i < 100; i++) {   // 최대 5분
    await new Promise(r => setTimeout(r, 3000));
    const v = await uplCall({ action: 'video_status', video_id: st.video_id });
    if (v.video_status === 'error') throw new Error('Meta 영상 처리 실패');
    if (v.ready && v.thumbnail_url) return { type: 'video', video_id: st.video_id, thumbnail_url: v.thumbnail_url };
    uplSetStatus(f, `Meta 영상 처리 중 ${v.progress != null ? v.progress + '%' : ''}`);
  }
  throw new Error('영상 처리 시간 초과 (5분)');
}
async function uplRun() {
  if (upl.running) return;
  if (!upl.model) { toast('① 모델 광고를 먼저 선택하세요'); return; }
  if (!upl.files.length) { toast('② 파일을 추가하세요'); return; }
  const pin = uplPin(); if (!pin) { toast('PIN을 입력하세요'); $('upl-pin').focus(); return; }
  const budget = Number($('upl-budget').value || 0);
  const budgetOf = f => f.budget || budget;   // 개별 지정이 있으면 그것, 없으면 기본
  /* 체크한 파일이 있으면 그것만 생성, 없으면 전부 (2026-09-28 사용자 요청 — 전에는 체크와 상관없이 항상 전부 생성됐다) */
  const picked = upl.files.filter(f => f.sel), target = picked.length ? picked : upl.files;
  if (!upl.model.cbo) {
    const bad = target.filter(f => !f.result && (budgetOf(f) < 1000 || budgetOf(f) > 300000));
    if (bad.length) { toast(`세트당 일예산은 1,000~300,000원 — ${bad[0].name}${bad.length > 1 ? ` 외 ${bad.length - 1}개` : ''}`); if (!budget) $('upl-budget').focus(); return; }
  }
  const mode = document.querySelector('input[name=upl-mode]:checked').value;
  const effText = f => f.text || (upl.commonText ? { ...upl.commonText, link: f.url || upl.commonText.link } : null);
  const missing = target.filter(f => !effText(f));
  if (missing.length) { toast(`문구가 없는 파일 ${missing.length}개 — 기입하거나 일괄 기입하세요`); return; }
  const dup = target.filter(f => !f.name.trim()); if (dup.length) { toast('이름이 빈 파일이 있어요'); return; }
  const noLink = target.filter(f => !f.result && f.media && f.media.type === 'ig_post' && !/^https?:\/\//.test(((f.text || {}).link) || ''));
  if (noLink.length) { toast(`인스타 게시물 ${noLink.length}개에 랜딩 링크가 없어요 — 문구 칸에 https://로 시작하는 주소를 넣어 주세요`); return; }
  /* 품절 확인 (2026-10-30 사용자 요청) — 전체 품절·판매 안 함 상품이면 알림창. 상품 번호가 없는 파일은 이름으로 상품 목록에서 찾음 */
  const prodOf = f => f.product_no ? { no: f.product_no, label: f.product_name || f.name } : (() => { const n = admgrNorm(f.name), p = (typeof admgrProdIdx === 'function' ? admgrProdIdx() : []).find(x => n.includes(x.n)); return p ? { no: p.no, label: p.name } : null; })();
  if (!await stockConfirm(target.filter(f => !f.result).map(prodOf).filter(Boolean), '그래도 광고를 만들까요?', ['all', 'off', 'gone'])) return;
  /* AI 안내문이 섞인 문구(2026-09-30 사고): 앞 문단이면 지우고 진행, 본문 중간에 남아 있으면 멈추고 알림 */
  const noted = target.filter(f => !f.result && copyHasNote(effText(f)));
  if (noted.length) {
    for (const f of noted) { f.text = { ...effText(f) }; f.text.message = copyStripNote(f.text.message); }
    const still = noted.filter(f => copyHasNote(f.text));
    uplRenderFiles();
    uplLog(`문구에 AI 안내문이 섞인 파일 ${noted.length}개 — 앞 문단을 지웠어요: ${noted.map(f => f.name).join(', ')}`, 'err');
    if (still.length) { toast(`오류: AI 안내문이 본문에 남아 있는 파일 ${still.length}개 — ${still[0].name}${still.length > 1 ? ` 외 ${still.length - 1}개` : ''}. 문구를 열어 고친 뒤 다시 눌러 주세요`, 'err'); return; }
    toast(`알림: 문구 ${noted.length}개에서 AI 안내문을 지우고 진행해요 (아래 로그 확인)`, 'err');
  }
  const pending = target.filter(f => !f.result);
  if (!pending.length) { toast(picked.length ? '체크한 파일은 모두 생성 완료됐어요' : '모두 생성 완료됐어요'); return; }
  const custom = pending.filter(f => f.budget && f.budget !== budget).length;
  if (!confirm(`${picked.length ? `체크한 ${pending.length}개만` : `광고 ${pending.length}개를`} ${mode === 'ACTIVE' ? '⚠ 바로 활성 상태로' : '세트 일시중지(광고는 활성) 상태로'} 생성할까요?\n캠페인: ${upl.model.campaign.name}\n${upl.model.cbo ? '캠페인 예산(CBO)' : `세트당 일예산 기본 ${budget.toLocaleString()}원${custom ? ` (개별 지정 ${custom}개)` : ''}`}\n\n${mode === 'ACTIVE' ? '활성 생성은 즉시 지출이 시작돼요.' : '광고관리자에서 세트를 켜기 전까지 지출 없음.'}`)) return;

  upl.running = true; $('upl-run').disabled = true; uplRenderFiles();
  pinSet(pin);
  uplLog(`시작 — ${pending.length}개, ${mode}, 모델 ${upl.model.ad.name} · 미디어 ${UPL_PARALLEL}개씩 동시 전송`);
  const t0 = Date.now();
  // 1단계: 미디어 병렬 업로드 (이미 올라간 파일은 건너뜀 — 재시도 시 재전송 없음)
  let pinFail = false;
  const queue = pending.filter(f => !f.media);
  const worker = async () => {
    while (queue.length && !pinFail) {
      const f = queue.shift();
      try {
        uplSetStatus(f, f.kind === 'video' ? '영상 전송 0%' : '이미지 업로드 중');
        f.media = await uplUploadMedia(f, pin);
        uplSetStatus(f, '미디어 준비됨'); uplLog(`${f.name}: 미디어 업로드 완료`);
      } catch (e) {
        uplSetStatus(f, '실패: ' + e.message); uplLog(`${f.name}: ${e.message}`, 'err');
        if (/PIN/.test(e.message)) pinFail = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(UPL_PARALLEL, queue.length) }, worker));
  uplLog(`미디어 전송 끝 — ${Math.round((Date.now() - t0) / 1000)}초`);
  // 2단계: 세트·광고 순차 생성 — 일시 오류(입력 오류 4xx 빼고 전부)는 10초 뒤 한 번 더 자동으로 (2026-11-04: 17개 중 마지막 1개가 실패로 남던 것. 등록 소재는 서버가 creative_id로 중복을 막아 재시도가 안전)
  let ok = 0;
  const createOne = async f => {
    try {
      uplSetStatus(f, '세트·광고 생성 중');
      const r = await uplCall({ action: 'create' }, { pin, model_ad_id: upl.modelAdId, name: f.name.trim(), budget: budgetOf(f), status: mode, media: f.media, text: effText(f), creative_id: f.creative_id || null });
      f.result = r; f.retry = false; ok++;
      uplSetStatus(f, `완료 (세트 ${r.adset_id} · 광고 ${r.ad_id}${upl.model.cbo ? '' : ` · ${budgetOf(f).toLocaleString()}원`})`);
      uplLog(r.already ? `${f.name}: 이미 생성돼 있던 광고라 새로 만들지 않았어요 → ${r.ad_id}` : `${f.name}: 광고 생성 완료 → ${r.ad_id}`, 'ok');
      if (r.note_stripped) uplLog(`${f.name}: 문구 앞의 AI 안내문을 서버가 지우고 만들었어요 — 저장된 문구를 확인하세요`, 'err');
    } catch (e) {
      uplSetStatus(f, '실패: ' + e.message);
      uplLog(`${f.name}: ${e.message}`, 'err');
      if (/PIN/.test(e.message)) { pinFail = true; uplLog('PIN 오류 — 중단', 'err'); return; }
      f.retry = !(e.status >= 400 && e.status < 500 && e.status !== 429);   // 입력 오류(예산·문구·링크)·Meta 정책 거절(서버가 422)은 다시 해도 같다
    }
  };
  for (const f of pending) { if (!f.media || pinFail) continue; await createOne(f); }
  const again = pinFail ? [] : pending.filter(f => !f.result && f.media && f.retry);
  if (again.length) {   // ponytail: 한 번만 더 — 그래도 실패하면 사람이 '다시' (파일 직접 끌어온 경우 응답만 끊긴 성공은 서버가 못 걸러 중복될 수 있음, creative_id 없는 파일은 이름으로 거르기를 서버에 넣을 때 풀림)
    uplLog(`실패 ${again.length}개 — 10초 뒤 자동으로 한 번 더 만들어 봐요`, 'err');
    for (const f of again) uplSetStatus(f, '잠시 뒤 다시 시도…');
    await new Promise(r => setTimeout(r, 10000));
    for (const f of again) { if (pinFail) break; await createOne(f); }
  }
  upl.running = false; $('upl-run').disabled = false; uplRenderFiles();
  uplLog(`끝 — 성공 ${ok} / ${pending.length} · 총 ${Math.round((Date.now() - t0) / 1000)}초`, ok === pending.length ? 'ok' : 'err');
  if (ok) reg.list = null;   // 체크보드·등록 목록은 다음 렌더에서 다시 읽음
  uplBadgeRefresh();
  toast(`광고 생성 ${ok}/${pending.length} 완료${noted.length ? ` · AI 안내문 ${noted.length}개 지움` : ''}${ok < pending.length ? ` · 실패 ${pending.length - ok}개 (아래 로그 확인)` : ''}`);
}

/* ═══ 작업 내역 (2026-09-14 사용자 요청) — 새 저장소 없이 creatives(등록·광고 생성) + product_copy(문구 저장) 기록을 시간순으로.
   소재 업로드 탭 = 전체 종류, 광고 업로드 탭 = 광고 생성만 기본. 삭제는 기록이 안 남아 표시 불가(컬럼 추가 시 확장) ═══ */
const workLog = { ev: null, period: 7, kind: 'all', who: 'all', loading: false };
const WL_KIND = { reg: '등록', ad: '광고 생성', adtext: '광고 문구 변경', copy: '문구 저장', ai: '문구 AI 생성' };
const wlWho = w => w || '—';   // who는 이미 whoName으로 이름/아이디 정리됨
const wlWhen = iso => { const d = new Date(iso); if (isNaN(d)) return ''; const k = new Date(d.getTime() + 9 * 3600e3); return `${k.getUTCMonth() + 1}/${k.getUTCDate()} ${String(k.getUTCHours()).padStart(2, '0')}:${String(k.getUTCMinutes()).padStart(2, '0')}`; };
async function workLogOpen(tab) {
  workLog.kind = tab === 'ad' ? 'ad' : 'all'; workLog.who = 'all';
  $('worklog-modal').classList.add('show');
  if (!workLog.ev) {
    workLog.loading = true; workLogRender();
    try {
      const { rows } = await sbCall('meta-upload', { action: 'creatives_list', status: 'all', limit: 500 });
      const ev = [];
      for (const r of rows) {
        const base = { name: r.file_name || r.core_name || '', prod: r.product_name || '', no: r.product_no };
        ev.push({ ...base, t: r.created_at, who: whoName(r.created_by_name, r.created_by_email), kind: 'reg' });
        if (r.ad_created_at) ev.push({ ...base, t: r.ad_created_at, who: whoName(r.ad_created_by_name, r.ad_created_by), kind: 'ad', adId: r.ad_id });
        if (r.text && r.text.changed_at) ev.push({ ...base, t: r.text.changed_at, who: whoName(r.text.changed_by, r.text.changed_by), kind: 'adtext', adId: r.ad_id });   // 이미 만든 광고의 문구 바꾸기(12/22) — 광고마다 마지막 1건
      }
      const nos = [...new Set(rows.map(r => r.product_no).filter(Boolean))];
      if (nos.length) {   // 문구 저장 기록 — 상품별 최신 1건(product_copy는 상품당 1행)
        try {
          const { rows: copies } = await sbCall('cafe24-perf', { action: 'copy_get', product_nos: nos.join(',') });
          for (const c of copies || []) if (c.updated_at) ev.push({ t: c.updated_at, who: whoName(c.updated_by_name, c.updated_by), kind: c.source === 'ai' ? 'ai' : 'copy', name: '', prod: c.product_name || '', no: c.product_no });
        } catch { /* 문구 권한 없으면 생략 */ }
      }
      ev.sort((a, b) => (a.t < b.t ? 1 : -1));
      workLog.ev = ev;
    } catch (e) { workLog.ev = []; toast('작업 내역 불러오기 실패: ' + e.message); }
    workLog.loading = false;
  }
  workLogRender();
}
function workLogSet(k, v) { workLog[k] = v; workLogRender(); }
function workLogRender() {
  const ctl = $('worklog-ctl'), body = $('worklog-body');
  if (workLog.loading) { ctl.innerHTML = ''; body.innerHTML = '<div class="empty-state" style="padding:24px;"><p>불러오는 중…</p></div>'; return; }
  const all = workLog.ev || [];
  const since = workLog.period ? new Date(Date.now() - workLog.period * 86400e3).toISOString() : '';
  const whos = [...new Set(all.map(e => e.who).filter(Boolean))];
  const chip = (on, label, on_click) => `<button class="filter-tab ${on ? 'active' : ''}" style="${on ? 'background:#4f46e5;color:#fff;border-color:transparent;' : ''}" onclick="${on_click}">${label}</button>`;
  ctl.innerHTML = [[1, '오늘'], [7, '7일'], [30, '30일'], [0, '전체']].map(([d, l]) => chip(workLog.period === d, l, `workLogSet('period',${d})`)).join('')
    + `<span style="width:1px;height:22px;background:#e7e8ee;margin:0 2px;"></span>`
    + [['all', '전체 종류'], ['reg', '등록'], ['ad', '광고 생성'], ['copy', '문구']].map(([k, l]) => chip(workLog.kind === k, l, `workLogSet('kind','${k}')`)).join('')
    + (whos.length > 1 ? `<select class="inp" style="max-width:150px;padding:4px 8px;font-size:.76rem;" onchange="workLogSet('who',this.value)"><option value="all">모든 사람</option>${whos.map(w => `<option value="${esc(w)}" ${workLog.who === w ? 'selected' : ''}>${esc(wlWho(w))}</option>`).join('')}</select>` : '');
  const rows = all.filter(e => (!since || e.t >= since) && (workLog.kind === 'all' || (workLog.kind === 'copy' ? (e.kind === 'copy' || e.kind === 'ai') : e.kind === workLog.kind)) && (workLog.who === 'all' || e.who === workLog.who));
  if (!rows.length) { body.innerHTML = '<div class="empty-state" style="padding:24px;"><p>이 조건의 작업이 없어요</p></div>'; return; }
  const color = { reg: '#2563eb', ad: '#15803d', copy: '#b45309', ai: '#7c3aed' };
  let day = '';
  body.innerHTML = rows.map(e => {
    const d = wlWhen(e.t).split(' ')[0];
    const head = d !== day ? `<div style="font-size:.7rem;font-weight:800;color:#6b7280;margin:10px 0 4px;">${(day = d)}</div>` : '';
    return head + `<div style="display:flex;gap:8px;align-items:flex-start;padding:6px 0;border-bottom:1px solid #f3f4f6;font-size:.78rem;">
      <span style="flex:none;color:#9ca3af;font-variant-numeric:tabular-nums;">${wlWhen(e.t).split(' ')[1]}</span>
      <span style="flex:none;font-weight:700;color:#374151;max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(String(e.who || ''))}">${esc(wlWho(e.who))}</span>
      <span class="status-badge" style="flex:none;background:${color[e.kind]}1a;color:${color[e.kind]};white-space:nowrap;">${WL_KIND[e.kind]}</span>
      <span style="min-width:0;word-break:break-all;">${e.name ? `<b>${esc(e.name)}</b>` : ''}${e.prod ? `<div style="font-size:.7rem;color:#6b7280;">${esc(e.prod)}${e.no ? ` · #${e.no}` : ''}</div>` : ''}${e.adId ? `<div style="font-size:.68rem;color:#9ca3af;">광고 ${esc(e.adId)}</div>` : ''}</span></div>`;
  }).join('') + `<div style="font-size:.68rem;color:#9ca3af;margin-top:8px;">최근 등록 소재 500개 기준 · 한국 시간 · 삭제한 소재는 기록이 남지 않아 표시되지 않아요</div>`;
}
