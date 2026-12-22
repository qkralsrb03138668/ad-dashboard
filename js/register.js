/* ④-2b 소재 등록 (파일 → 카페24 상품 매칭 → Meta 보관함)
   (index.html에서 분리 — 2026-09-08 2단계. 파일 순서는 index.html의 <script> 순서, 전역 함수·변수를 그대로 공유) */
'use strict';

/* ═══════════ ④-2b 소재 등록 (광고소재 대시보드 안) ═══════════
   파일명 → 핵심 상품명(괄호 묶음 제거) → 카페24 상품 매칭(정확히 1개면 자동, 여러 개면 선택, 없으면 후보) →
   URL 자동 → 문구(선택) → 파일은 Meta 보관함(meta-upload image/video_*)으로, 메타데이터는 creatives 표로.
   체크보드는 creatives를 읽어 스토리(이미지)·릴스(영상) 칸을 자동 채운다. */
const reg = { products: null, aliases: null, rows: [], list: null, listLoading: false, filter: 'registered', running: false, preset: null };
const SHOP_URL = (window.DASH_CFG && window.DASH_CFG.SHOP_URL) || 'https://danarobe.com';
const REG_KIND_TYPE = { image: '스토리', video: '릴스' };
// 맥 파일명은 한글이 자모 분리(NFD)로 들어와 카페24 상품명(NFC)과 문자열이 달라진다 → 항상 NFC로 맞춘 뒤 비교 (실사고 2026-09-10)
function coreName(n) { let s = String(n || '').normalize('NFC').replace(/[（）]/g, m => m === '（' ? '(' : ')'); for (let i = 0; i < 6; i++) s = s.replace(/\([^()]*\)|\[[^\[\]]*\]/g, ' '); return s.replace(/\s+/g, ' ').trim(); }
function fileCore(fileName) { let n = String(fileName).normalize('NFC').replace(/\.[^.]+$/, ''); n = n.split('_')[0]; n = n.replace(/\s+\d{6}\b.*$/, ''); return coreName(n); }
const normKey = s => coreName(s).toLowerCase().replace(/\s+/g, '');
const SHOP_URL_JP = (window.DASH_CFG && window.DASH_CFG.SHOP_URL_JP) || 'https://jp.danarobe.com';   // 일본몰 — 상품번호는 국내몰과 같다
const productUrl = no => `${ACCT ? SHOP_URL_JP : SHOP_URL}/product/detail.html?product_no=${no}`;
/* 썸네일: 로컬 파일은 브라우저 객체 URL(첫 장면), 등록된 소재는 Meta가 준 주소(영상 thumbnail_url · 이미지 url) */
function mediaThumbHtml(src, kind, size) {
  const s = size || 44, box = `width:${s}px;height:${s}px;border-radius:6px;background:#f3f4f6;object-fit:cover;flex:none;`;
  if (!src) return `<span style="${box}display:inline-flex;align-items:center;justify-content:center;color:#c7d2fe;"><i class="fa-solid ${kind === 'video' ? 'fa-video' : 'fa-image'}"></i></span>`;
  return kind === 'video' && src.startsWith('blob:')
    ? `<video src="${esc(src)}#t=0.1" muted playsinline preload="metadata" style="${box}"></video>`
    : `<img src="${esc(src)}" loading="lazy" style="${box}" onerror="this.style.visibility='hidden'" />`;
}
function regFileThumb(r) { if (!r.thumbUrl) { try { r.thumbUrl = URL.createObjectURL(r.file); } catch (e) { r.thumbUrl = ''; } } return mediaThumbHtml(r.thumbUrl, r.kind); }
const mediaThumbSrc = m => m ? (m.thumbnail_url || m.url || '') : '';
/* 썸네일 눌러서 크게 보기 (2026-09-28 사용자 요청) — 업로드 대기 파일·등록된 소재·체크보드 공통.
   entry: { title, kind, local(브라우저 파일 URL) | media(등록 소재: 이미지 url · 영상 video_id) }. 등록 영상은 Meta에서 원본 주소를 새로 받아 재생(저장된 주소는 며칠 뒤 만료) */
const MEDIA_PV = new Map();
function mediaThumbPv(src, kind, size, entry) {
  const key = 'pv' + (MEDIA_PV.size + 1) + '_' + Math.random().toString(36).slice(2, 7);
  MEDIA_PV.set(key, entry);
  return `<span style="cursor:zoom-in;display:inline-flex;flex:none;" onclick="event.stopPropagation();mediaPreview('${key}')" title="누르면 크게 보기">${mediaThumbHtml(src, kind, size)}</span>`;
}
/* 목록에 보이는 등록 소재의 만료된 미리보기 주소를 한 번에 새로 받는다 — rows = creatives 행들. 이미 받은 건 다시 안 받음. 끝나면 rerender() */
async function mediaRefresh(rows, rerender) {
  const need = rows.filter(r => r.media && !r.media._fresh && (r.media.image_hash || r.media.video_id));
  if (!need.length || typeof uplCall !== 'function' || !admgrCfg()) return;
  need.forEach(r => { r.media._fresh = true; });   // 실패해도 한 번만 시도
  try {
    const d = await uplCall({ action: 'media_urls' }, { hashes: [...new Set(need.filter(r => r.media.image_hash).map(r => r.media.image_hash))], video_ids: [...new Set(need.filter(r => r.media.video_id).map(r => r.media.video_id))] });
    let n = 0;
    for (const r of need) { const u = r.media.image_hash ? (d.images || {})[r.media.image_hash] : (d.videos || {})[r.media.video_id]; if (u) { if (r.media.image_hash) r.media.url = u; else r.media.thumbnail_url = u; n++; } }
    if (n && typeof rerender === 'function') rerender();
  } catch (e) { /* 미리보기만 못 보일 뿐 */ }
}
async function mediaPreview(key) {
  const e = MEDIA_PV.get(key); if (!e) return;
  const box = $('media-modal-body'); $('media-modal-title').textContent = e.title || '';
  const modal = $('media-modal'); modal.classList.add('show');
  const dead = '<div style="padding:24px;color:#6b7280;font-size:.8rem;text-align:center;">미리보기 주소가 만료돼 보여줄 수 없어요 — 소재 자체는 정상이고 광고 생성에도 문제없어요</div>';
  const vid = src => `<video src="${esc(src)}" controls autoplay muted playsinline style="max-width:100%;max-height:70vh;border-radius:10px;background:#000;display:block;margin:0 auto;"></video>`;
  const img = src => `<img src="${esc(src)}" style="max-width:100%;max-height:70vh;border-radius:10px;display:block;margin:0 auto;" onerror="this.outerHTML=${JSON.stringify(dead).replace(/"/g, '&quot;')}" />`;
  if (e.local) { box.innerHTML = e.kind === 'video' ? vid(e.local) : img(e.local); return; }
  const m = e.media || {};
  if (e.kind !== 'video') {
    if (m.image_hash && !m._fresh) { try { const d = await uplCall({ action: 'media_urls' }, { hashes: [m.image_hash] }); if (d.images && d.images[m.image_hash]) m.url = d.images[m.image_hash]; m._fresh = true; } catch (err) { /* 저장된 주소로 */ } }
    if (!modal.classList.contains('show')) return;
    box.innerHTML = m.url ? img(m.url) : dead; return;
  }
  box.innerHTML = '<div style="padding:24px;color:#9ca3af;font-size:.8rem;text-align:center;"><i class="fa-solid fa-spinner fa-spin"></i> 영상을 불러오는 중…</div>';
  try {
    const r = await uplCall({ action: 'video_src', video_id: m.video_id });
    if (!modal.classList.contains('show')) return;
    box.innerHTML = r.source ? vid(r.source) : (r.thumbnails && r.thumbnails[0]) ? img(r.thumbnails[0]) + '<div style="margin-top:6px;text-align:center;font-size:.72rem;color:#9ca3af;">영상 원본은 못 받아 대표 장면만 보여줘요</div>' : dead;
  } catch (err) { box.innerHTML = `<div style="padding:24px;color:#dc2626;font-size:.8rem;text-align:center;">불러오기 실패: ${esc(err.message)}</div>`; }
}

/* ── 카페24 품절 확인 (2026-10-30 사용자 요청 "품절 상품에 광고비 낭비 안 되게") — 소재 업로드·광고 업로드·광고관리자 알림판 공용.
   서버 cafe24-perf stock: state = off(진열·판매 안 함) · all(전체 품절) · part(일부 옵션 품절, sold) · ok · gone(카페24에 없음). 이 화면에서 5분 기억 */
const stockMemo = new Map();   // product_no → { at, row }
async function stockGet(nos) {
  nos = [...new Set(nos.map(Number).filter(n => n > 0))].sort((a, b) => a - b);
  const need = nos.filter(n => !(stockMemo.has(n) && Date.now() - stockMemo.get(n).at < 5 * 60000));
  if (need.length) { const { rows } = await perfApi({ action: 'stock', product_nos: need.join(',') }); for (const r of rows || []) stockMemo.set(r.product_no, { at: Date.now(), row: r }); }
  return new Map(nos.filter(n => stockMemo.has(n)).map(n => [n, stockMemo.get(n).row]));
}
const STOCK_TXT = { all: '전체 품절', off: '진열·판매 안 함', gone: '카페24에 없는 상품' };
function stockLine(r) { return !r ? '' : r.state === 'part' ? `일부 품절: ${r.sold.slice(0, 6).join(', ')}${r.sold.length > 6 ? ` 외 ${r.sold.length - 6}개` : ''}` : STOCK_TXT[r.state] || ''; }
function stockBadge(no, pre) {   // 상품 칸 아래 한 줄 — 빨강(전체 품절·없음) / 노랑(일부 품절, pre=true면 판매 전도 노랑)
  const r = (stockMemo.get(Number(no)) || {}).row; if (!r || r.state === 'ok') return '';
  const red = r.state === 'all' || r.state === 'gone' || (r.state === 'off' && !pre);
  return `<div style="font-size:.7rem;margin-top:3px;color:${red ? '#dc2626' : '#b45309'};font-weight:${red ? 800 : 600};"><i class="fa-solid fa-${red ? 'ban' : 'triangle-exclamation'}"></i> ${esc(r.state === 'off' && pre ? '아직 진열·판매 전 상품' : stockLine(r))}</div>`;
}
/* bad 상태가 섞였으면 알림창으로 묻는다. 조회 실패는 막지 않음 (알림만). true = 진행 */
async function stockConfirm(items, ask, bad) {   // items: [{ no, label }]
  let m; try { m = await stockGet(items.map(i => i.no)); } catch (e) { toast('재고 확인 못 함 — 그대로 진행해요 (' + e.message + ')'); return true; }
  const hit = [...new Map(items.filter(i => bad.includes((m.get(Number(i.no)) || {}).state)).map(i => [Number(i.no), i])).values()];
  if (!hit.length) return true;
  return confirm(`⚠ 품절 상품이 있어요 — 광고비가 낭비될 수 있어요\n\n${hit.map(i => `· ${i.label}\n   ${stockLine(m.get(Number(i.no)))}`).join('\n')}\n\n${ask}`);
}
async function regStockLoad() {   // 등록 전 목록의 상품 재고 → 행에 배지
  const nos = reg.rows.filter(r => !r.done && r.product).map(r => r.product.product_no); if (!nos.length) return;
  try { await stockGet(nos); regRender(); } catch (e) { /* 조회 실패는 배지만 안 나옴 */ }
}
async function regLoadRefs(force) {
  if (force || !reg.products) reg.products = (await perfApi({ action: 'products' })).rows.map(r => ({ ...r, core: coreName(r.name), key: normKey(r.name) }));
  if (force || !reg.aliases) reg.aliases = (await uplCall({ action: 'aliases' })).rows;
  if (ACCT && !reg.jpOnly) {   // 일본몰: 일본몰에 진열·판매 중인 상품만 고르게 (카페24 shop 4). 못 받으면 전체를 보여주고 알린다
    try { const nos = new Set((await uplCall({ action: 'jp_products' })).nos); reg.products = reg.products.filter(p => nos.has(p.product_no)); reg.jpOnly = true; }
    catch (e) { toast('일본몰 진열 상품을 못 받아 전체 상품이 나와요 — 일본몰에 있는 상품인지 확인하고 고르세요 (' + e.message + ')'); }
  }
  $('reg-dl').innerHTML = reg.products.map(p => `<option value="${esc(p.name)}"></option>`).join('');
}
function regMatch(fileName) {
  const core = fileCore(fileName), key = normKey(core);
  const exact = reg.products.filter(p => p.key === key);
  const alias = reg.aliases.find(a => normKey(a.core_name) === key);
  let cands = exact;
  if (!cands.length && key) cands = reg.products.filter(p => p.key.includes(key) || key.includes(p.key)).slice(0, 8);
  if (!cands.length && key) {
    const toks = core.split(' ').filter(t => t.length > 1);
    cands = reg.products.filter(p => toks.filter(t => p.core.includes(t)).length >= Math.max(1, Math.ceil(toks.length * 0.6))).slice(0, 8);
  }
  const aliasHit = alias && reg.products.find(p => p.product_no === alias.product_no);
  let pick = null, why = 'none';
  if (exact.length === 1) { pick = exact[0]; why = 'auto'; }
  else if (aliasHit) { pick = aliasHit; why = 'alias'; if (!cands.find(p => p.product_no === aliasHit.product_no)) cands = [aliasHit, ...cands]; }
  return { core, cands, pick, why, multi: exact.length > 1 };
}
async function regAddFiles(list) {
  list = [...list];   // 먼저 복사 — 클릭으로 고른 파일은 onchange가 곧바로 input을 비워(this.value='') 아래 await 뒤엔 빈 목록이 되던 것 (2026-12-15: 끌어놓기만 되고 클릭 추가는 안 됨)
  try { await regLoadRefs(); if (reg.preset && !reg.list) await regRefresh(); } catch (e) { toast('상품 목록 불러오기 실패: ' + e.message); return; }
  for (const f of list) {
    const isVideo = /^video\//.test(f.type) || /\.(mp4|mov|m4v)$/i.test(f.name);
    const isImage = /^image\//.test(f.type) || /\.(jpe?g|png|webp)$/i.test(f.name);
    if (!isVideo && !isImage) { toast(`${f.name}: 지원하지 않는 형식`); continue; }
    if (isImage && f.size > 30 * 1024 * 1024) { toast(`${f.name}: 이미지는 30MB까지`); continue; }
    if (reg.rows.some(r => r.file.name === f.name && r.file.size === f.size)) continue;
    if (reg.preset) {   // 상품을 먼저 골랐으면 파일명은 안 본다 — 규칙대로 새 파일명 생성 (광고세트·광고명이 됨)
      const pr = reg.preset, kind = isVideo ? 'video' : 'image', seq = regPresetSeq(pr, kind), ext = (f.name.match(/\.([^.]+)$/) || [])[1] || (isVideo ? 'mp4' : 'jpg');
      const tag = ($('reg-preset-tag') && $('reg-preset-tag').value || '').trim();
      const fileName = regPresetFileName(pr, kind, seq, ext, null, tag);
      reg.rows.push({ id: newId(), file: f, fileName, seq, ext, tag, kind, name: fileName.replace(/\.[^.]+$/, ''), core: pr.core, cands: [pr], product: pr, why: 'preset', multi: false,
        url: productUrl(pr.product_no), text: null, sel: false, status: '대기', media: null, done: false });
      continue;
    }
    const m = regMatch(f.name);
    reg.rows.push({ id: newId(), file: f, fileName: f.name, kind: isVideo ? 'video' : 'image', name: f.name.replace(/\.[^.]+$/, ''), core: m.core, cands: m.cands, product: m.pick, why: m.why, multi: m.multi,
      url: m.pick ? productUrl(m.pick.product_no) : '', text: null, sel: false, status: '대기', media: null, done: false });
  }
  regRender();
  const ask = reg.rows.filter(r => !r.done && (r.multi || !r.product)).length;
  if (ask) toast(`상품을 골라야 하는 파일 ${ask}개 — 노란 행을 확인하세요`);
  regLoadCopies(); regStockLoad();
}
/* ── 상품별 고정 문구 (product_copy) ── */
const regCopies = new Map();   // product_no → { text, source, updated_at }
function regCopyText(copy, url) { return { message: copy.text.message || '', title: copy.text.title || '', description: copy.text.description || '', link: url || '', cta: copy.text.cta || 'LEARN_MORE' }; }
/* 순수 함수(검사용): 상품이 정해졌고 문구가 비어 있는 행에 저장본을 채운다. 채운 행 수를 돌려준다 */
function regApplySavedCopies(rows, copies) {
  let n = 0;
  for (const r of rows) {
    if (r.done || r.text || !r.product) continue;
    const c = copies.get(r.product.product_no); if (!c) continue;
    r.text = regCopyText(c, r.url); r.textFrom = 'saved'; n++;
  }
  return n;
}
async function regLoadCopies() {
  if (ACCT) return;   // 상품 고정 문구는 국내(한국어) 것 — 일본 소재에 붙이지 않는다
  const nos = [...new Set(reg.rows.filter(r => !r.done && r.product).map(r => r.product.product_no))].filter(no => !regCopies.has(no));
  if (nos.length) {
    try { for (const row of (await perfApi({ action: 'copy_get', product_nos: nos.join(',') })).rows) regCopies.set(row.product_no, row); }
    catch (e) { toast('저장 문구 조회 실패: ' + e.message); return; }
  }
  const n = regApplySavedCopies(reg.rows, regCopies);
  if (n) { regRender(); toast(`저장된 상품 문구 ${n}개를 자동으로 넣었어요`); }
}
async function regGen(i) {   // 행 하나 AI 생성 → 그 상품에 고정
  const r = reg.rows[i]; if (!r || !r.product) { toast('상품을 먼저 정하세요'); return; }
  await regGenRows([r]);
}
async function regGenSel() { const rows = reg.rows.filter(r => r.sel && !r.done && r.product); if (!rows.length) { toast('상품이 정해진 파일을 체크하세요'); return; } await regGenRows(rows); }
async function regGenRows(rows) {
  const byNo = new Map(); for (const r of rows) if (!byNo.has(r.product.product_no)) byNo.set(r.product.product_no, r);   // 같은 상품은 한 번만 생성
  let ok = 0;
  for (const [no, first] of byNo) {
    for (const r of rows) if (r.product.product_no === no) { r.status = 'AI 문구 생성 중…'; }
    regRender();
    try {
      const { row } = await perfApi({ action: 'copy_generate' }, { product_no: no, product_name: first.product.name });
      regCopies.set(no, row);
      for (const r of rows) if (r.product.product_no === no) { r.text = regCopyText(row, r.url); r.textFrom = 'ai'; r.status = '대기'; r.sel = false; ok++; }
    } catch (e) {
      for (const r of rows) if (r.product.product_no === no) r.status = '문구 생성 실패: ' + e.message;
      toast(`문구 생성 실패 (${first.product.name}): ${e.message}`, 'err');
    }
    regRender();
  }
  if (ok) toast(`AI 문구 ${ok}개 생성 — 상품에 고정했어요. 열어서 다듬어도 돼요`);
}
async function regCopySave(product, text) {   // 직접 기입·수정한 문구를 그 상품에 고정
  if (ACCT) return;   // 일본 문구는 그 소재에만 (상품 고정본은 한국어)
  try { const { row } = await perfApi({ action: 'copy_save' }, { product_no: product.product_no, product_name: product.name, text: { message: text.message, title: text.title, description: text.description, cta: text.cta } }); regCopies.set(product.product_no, row); }
  catch (e) { toast('상품 문구 저장 실패: ' + e.message); }
}
/* ── 상품 먼저 고르기 (핸드폰 업로드처럼 파일명을 못 바꿀 때) ── */
/* 먼저 고른 상품의 파일명 규칙: `상품명_R1|P1_마진_YYMMDD_test.확장자`
   상품명 = 괄호 묶음 뺀 핵심명 · R=영상/P=이미지 + 순번(이미 등록된 것 이어서) · 마진 = (판매가−공급가) 천 원 단위 내림 · 날짜 = 오늘 */
/* 상품명 괄호 안의 버전 표기(여름ver / 기모ver. / 봄.가을VER.)는 파일명 상품명 앞에 붙인다 — 같은 이름 다른 버전 구분 */
function regVerTag(name) {
  // 'ver' 바로 앞 한글 단어(봄/가을, 봄.가을, 투포켓 등) + ver(.)(숫자) — 'silver' 같은 영단어 안의 ver은 제외. 파일명에 못 쓰는 / 는 . 으로
  const m = String(name || '').normalize('NFC').match(/([가-힣0-9.\/]+?)\s*ver\.?(\d*)(?=[\s),\]]|$)/i);   // 쉼표는 단어 경계 → '2사이즈,여름ver' → 여름ver
  return m ? `${m[1].replace(/\//g, '.')}ver${m[2]}` : '';
}
function regPresetFileName(pr, kind, seq, ext, ymd, tag) {   // tag(소구점: 착용컷·인스타·다나대표…)는 순번 뒤에
  const ver = regVerTag(pr.name), pname = ver ? `${ver} ${pr.core}` : pr.core;
  const margin = Math.floor(Math.max(0, (Number(pr.price) || 0) - (Number(pr.supply_price) || 0)) / 1000);
  const d = (ymd || todayStr(0)).replace(/-/g, '').slice(2);   // 2026-09-11 → 260911
  const t = String(tag || '').trim().replace(/[_\/\\:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim();
  return `${pname}_${kind === 'video' ? 'R' : 'P'}${seq}${t ? '_' + t : ''}_${margin}_${d}_test${ext ? '.' + ext.toLowerCase() : ''}`;
}
function regRowRename(i, tag) {   // 행의 소구점 바꾸면 파일명 다시 생성 (먼저 고른 상품 행만)
  const r = reg.rows[i]; if (!r || r.why !== 'preset' || r.done) return;
  r.tag = tag; r.fileName = regPresetFileName(r.product, r.kind, r.seq, r.ext, null, tag); r.name = r.fileName.replace(/\.[^.]+$/, '');
  const cell = document.querySelector(`#reg-rows tbody tr:nth-child(${i + 1}) .reg-fname`); if (cell) cell.textContent = r.fileName;
}
function regPresetSeq(pr, kind) {   // 다음 순번 = 서버에 등록된 같은 상품·같은 유형 수 + 이번 배치에 담긴 수 + 1
    const onServer = (reg.list || []).filter(r => r.product_no === pr.product_no && r.kind === kind).length;
    const inBatch = reg.rows.filter(r => r.product && r.product.product_no === pr.product_no && r.kind === kind && !r.done).length;
    return onServer + inBatch + 1;
}
async function regPresetInit() {
  if (reg.products) { regRecentRender(); return; }
  try { await regLoadRefs(); } catch (e) { toast('상품 목록 불러오기 실패: ' + e.message); return; }
  regRecentRender(); regPresetFilter();
}
/* 검색 → 썸네일 목록 (최대 8개). 고르는 건 사용자가 직접 (입력 중 자동 선택은 2026-10-30 요청으로 뺌) */
function regPresetFilter() {
  const q = ($('reg-preset-q').value || '').trim().toLowerCase(), box = $('reg-preset-results');
  if (!q) { box.style.display = 'none'; box.innerHTML = ''; return; }
  const rows = (reg.products || []).filter(p => p.name.toLowerCase().includes(q) || String(p.product_no).includes(q)).slice(0, 8);
  box.style.display = 'block';
  box.innerHTML = rows.map(p => `<div onclick="regPresetPick('${p.product_no}')" style="display:flex;align-items:center;gap:10px;padding:7px 10px;cursor:pointer;border-bottom:1px solid #f1f5f9;">
      ${mediaThumbHtml(p.image, 'image', 40)}<div style="flex:1;min-width:0;"><div style="font-size:.84rem;color:#1e1b4b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(p.name)}</div>
      <div style="font-size:.7rem;color:#9ca3af;">${regVerTag(p.name) ? esc(regVerTag(p.name)) + ' · ' : ''}${esc(p.core)} · 등록 ${p.created ? p.created.slice(2).replace(/-/g, '.') : '-'} · 마진 ${Math.floor(Math.max(0, p.price - p.supply_price) / 1000)}</div></div></div>`).join('')
    || `<div style="padding:12px;font-size:.8rem;color:#9ca3af;">검색 결과 없음 — ${ACCT && reg.jpOnly ? '일본몰에 진열·판매 중인 상품만 나와요' : '진열·판매 중 상품과 최근 60일 등록 상품만 나와요'}</div>`;
}
function regPresetPick(no) {
  reg.preset = (reg.products || []).find(p => String(p.product_no) === String(no)) || null;
  const card = $('reg-preset-card'), picker = $('reg-preset-picker');
  if (reg.preset) {
    const p = reg.preset;
    card.style.display = 'flex'; picker.style.display = 'none';
    card.innerHTML = `${mediaThumbHtml(p.image, 'image', 56)}<div id="reg-preset-info" style="flex:1;min-width:0;">
      <div style="font-size:.72rem;color:#6b7280;">① 이 상품으로 등록돼요 — 파일명은 안 봐요</div>
      <div style="font-size:.9rem;font-weight:800;color:#1e1b4b;">${esc(p.name)}</div>
      <div style="font-size:.72rem;color:#6b7280;">파일명: <b>${esc((regVerTag(p.name) ? regVerTag(p.name) + ' ' : '') + p.core)}</b>_R1·P1_소구점_<b>${Math.floor(Math.max(0, p.price - p.supply_price) / 1000)}</b>_오늘_test</div></div>
      <button class="btn-ghost" style="padding:6px 12px;" onclick="regPresetPick('')"><i class="fa-solid fa-xmark"></i> 다른 상품</button>`;
    $('reg-preset-q').value = ''; $('reg-preset-results').style.display = 'none';
    regPresetStock(p);
  } else {
    card.style.display = 'none'; picker.style.display = 'block'; card.innerHTML = '';
    setTimeout(() => $('reg-preset-q').focus(), 0);
  }
  regStepsRender();
}
/* 상품을 고르면 바로 재고 확인 — 전체 품절이면 알림창(그래도 올릴지 선택), 일부 품절·판매 전이면 카드에 노란 안내 */
async function regPresetStock(p) {
  let m; try { m = await stockGet([p.product_no]); } catch (e) { toast('재고 확인 못 함: ' + e.message); return; }
  if (reg.preset !== p) return;   // 그 사이 다른 상품으로 바꿈
  const b = stockBadge(p.product_no, true);
  if (b) $('reg-preset-info').insertAdjacentHTML('beforeend', b);
  const r = m.get(Number(p.product_no));
  if (r && (r.state === 'all' || r.state === 'gone') && !confirm(`⚠ '${p.name}'\n${stockLine(r)}이에요 — 광고를 올리면 광고비가 낭비될 수 있어요.\n\n그래도 이 상품으로 올릴까요?\n(취소 = 다른 상품 고르기)`)) regPresetPick('');
}
/* 최근 등록 상품 (브라우저 기억, 5개) */
function regRecentRender() {
  const box = $('reg-recent'); if (!box) return;
  const nos = lsGet('adc_reg_recent', []), items = nos.map(no => (reg.products || []).find(p => p.product_no === no)).filter(Boolean);
  box.innerHTML = items.length ? `<span style="font-size:.7rem;color:#9ca3af;">최근:</span>` + items.map(p => `<button class="btn-ghost" style="padding:3px 10px;font-size:.72rem;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" onclick="regPresetPick('${p.product_no}')" title="${esc(p.name)}">${esc(p.core)}</button>`).join('') : '';
}
function regRecentPush(no) { const list = [no, ...lsGet('adc_reg_recent', []).filter(x => x !== no)].slice(0, 5); lsSet('adc_reg_recent', list); regRecentRender(); }
/* 소구점 버튼 — 기본 3개 + 직접 추가(브라우저 기억). 누르면 선택, 다시 누르면 해제 */
const REG_TAGS_DEFAULT = ['착용컷', '인스타', '다나대표'];
function regTags() { return lsGet('adc_reg_tags', null) || REG_TAGS_DEFAULT; }
function regTagsRender() {
  const box = $('reg-tags'); if (!box) return;
  const cur = $('reg-preset-tag').value;
  box.innerHTML = regTags().map(t => `<button class="${cur === t ? 'btn-analyze' : 'btn-ghost'}" style="padding:4px 12px;font-size:.76rem;" onclick="regTagPick('${esc(t)}')">${esc(t)}</button>`).join('')
    + `<button class="btn-ghost" style="padding:4px 10px;font-size:.72rem;color:#6b7280;" onclick="regTagAdd()" title="소구점 버튼 추가"><i class="fa-solid fa-plus"></i> 추가</button>`
    + (regTags().length > REG_TAGS_DEFAULT.length || regTags().some(t => !REG_TAGS_DEFAULT.includes(t)) ? `<button class="btn-ghost" style="padding:4px 8px;font-size:.68rem;color:#9ca3af;" onclick="regTagRemove()" title="버튼 지우기"><i class="fa-solid fa-minus"></i></button>` : '')
    + `<span style="font-size:.7rem;color:#9ca3af;margin-left:4px;">${cur ? `선택: <b style="color:#3730a3;">${esc(cur)}</b> (파일명 순번 뒤에 들어가요)` : '선택 안 함 — 순번_마진 형식'}</span>`;
}
function regTagPick(t) { const v = $('reg-preset-tag').value === t ? '' : t; $('reg-preset-tag').value = v; regTagsRender(); regStepsRender(); if (v) regApplyTag(v); }
/* 소구점은 필수 (2026-09-17 — 리포트에서 '어떤 소구점이 통했나'를 보려면 빠지면 안 된다).
   행의 소구점 = 먼저 고른 상품 행은 r.tag, 파일명 인식 행은 파일명 규칙(_R3_소구점_28_260911_test)에서. ② 소구점을 고르면 아직 없는 대기 행에 적용 */
const regRowTag = r => r.tag || (String(r.fileName || r.file.name).match(/_(?:R|P)\d+_([^_]+)_\d+_\d{6}_test/) || [])[1] || '';
function regApplyTag(tag) {
  let n = 0;
  reg.rows.forEach((r, i) => {
    if (r.done || regRowTag(r)) return;
    if (r.why === 'preset') { regRowRename(i, tag); n++; return; }
    const m = String(r.fileName || r.file.name).match(/^(.*?_[RP]\d+)_(\d+_\d{6}_test)(\.[^.]+)$/);   // 규칙 파일명인데 소구점 자리만 빈 경우 → 끼워 넣기
    r.tag = tag; if (m) { r.fileName = `${m[1]}_${tag}_${m[2]}${m[3]}`; r.name = r.fileName.replace(/\.[^.]+$/, ''); }
    n++;
  });
  if (n) { regRender(); toast(`소구점 '${tag}'을(를) 파일 ${n}개에 적용했어요`); }
}
function regTagAdd() {
  const t = (prompt('추가할 소구점 (예: 착용컷2, 리뷰, 상세컷)') || '').trim().replace(/[_\/\\:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return; const list = regTags(); if (list.includes(t)) { regTagPick(t); return; }
  lsSet('adc_reg_tags', [...list, t]); regTagPick(t);
}
function regTagRemove() {
  const list = regTags(); const t = (prompt(`지울 소구점 이름을 입력하세요\n${list.join(' · ')}`) || '').trim();
  if (!t || !list.includes(t)) return;
  lsSet('adc_reg_tags', list.filter(x => x !== t)); if ($('reg-preset-tag').value === t) $('reg-preset-tag').value = ''; regTagsRender();
}
/* 단계 표시: ① 상품 → ② 소구점 → ③ 파일 → ④ 등록 */
function regStepsRender() {
  const box = $('reg-steps'); if (!box) return;
  const cur = reg.rows.some(r => !r.done) ? 4 : reg.preset ? ($('reg-preset-tag').value ? 3 : 2) : 1;
  const steps = [['① 상품 고르기', '핸드폰 업로드는 필수 · PC는 파일명 자동 인식이면 생략'], ['② 소구점', '선택'], ['③ 파일 올리기', ''], ['④ 등록', '']];
  box.innerHTML = steps.map(([t, hint], i) => `<span title="${esc(hint)}" style="padding:3px 10px;border-radius:999px;${i + 1 === cur ? 'background:#4f46e5;color:#fff;font-weight:800;' : i + 1 < cur ? 'background:#e0e7ff;color:#3730a3;' : 'background:#f1f5f9;color:#9ca3af;'}">${t}</span>${i < 3 ? '<span style="color:#cbd5e1;">→</span>' : ''}`).join('');
}
function regDel(id) { reg.rows = reg.rows.filter(r => r.id !== id); regRender(); }
function regPick(i, no) {
  const r = reg.rows[i], p = reg.products.find(p => String(p.product_no) === String(no));
  r.product = p || null; r.url = p ? productUrl(p.product_no) : ''; r.why = p ? 'manual' : 'none';
  if (p && r.textFrom === 'saved') { r.text = null; r.textFrom = null; }   // 다른 상품으로 바꾸면 이전 상품 저장본은 뺀다
  regRender(); if (p) { regLoadCopies(); regStockLoad(); }
}
function regSearch(i, name) { const p = reg.products.find(p => p.name === name); if (p) { if (!reg.rows[i].cands.find(c => c.product_no === p.product_no)) reg.rows[i].cands.unshift(p); regPick(i, p.product_no); } }
function regSelBtn() { const n = reg.rows.filter(r => r.sel && !r.done).length, b = $('reg-text-sel'); if (!b) return; b.disabled = !n; b.innerHTML = `<i class="fa-solid fa-pen-to-square"></i> 선택 문구 기입${n ? ` (${n})` : ''}`; }
function regRender() {
  regStepsRender(); regTagsRender(); regMakerRender();
  const box = $('reg-rows'), bar = $('reg-bar');
  if (!reg.rows.length) { box.innerHTML = ''; bar.style.display = 'none'; return; }
  bar.style.display = 'flex';
  box.innerHTML = `<div class="table-wrap"><table>
    <thead><tr><th style="width:28px;"><input type="checkbox" onchange="reg.rows.forEach(r=>r.sel=this.checked);regRender()" ${reg.rows.every(r => r.sel) ? 'checked' : ''} /></th>
      <th style="text-align:left;">파일</th><th style="text-align:left;">상품</th><th style="text-align:left;">URL</th><th>문구</th><th style="text-align:left;">상태</th><th></th></tr></thead>
    <tbody>${reg.rows.map((r, i) => {
      const warn = !r.done && (r.multi || !r.product || !regRowTag(r));
      const opts = r.cands.map(c => `<option value="${c.product_no}" ${r.product && r.product.product_no === c.product_no ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
      return `<tr style="${warn ? 'background:#fffbeb;' : ''}">
        <td><input type="checkbox" ${r.sel ? 'checked' : ''} ${r.done ? 'disabled' : ''} onchange="reg.rows[${i}].sel=this.checked;regSelBtn()" /></td>
        <td style="font-size:.78rem;"><div style="display:flex;gap:8px;align-items:flex-start;">${regFileThumb(r)}<div><span class="reg-fname">${esc(r.fileName || r.file.name)}</span>${r.done ? '' : regRowTag(r) ? ` <span class="status-badge badge-blue" style="font-size:.6rem;">${esc(regRowTag(r))}</span>` : ' <span class="status-badge badge-red" style="font-size:.6rem;" title="② 소구점을 고르면 적용돼요">소구점 없음</span>'}<div style="color:#9ca3af;font-size:.7rem;">${fmtMB(r.file.size)} · ${REG_KIND_TYPE[r.kind]} · ${r.why === 'preset' ? `먼저 고른 상품 (원본 ${esc(r.file.name)})` : `인식한 상품명: <b>${esc(r.core || '-')}</b>`}</div>${r.why === 'preset' && !r.done ? `<div style="margin-top:4px;"><input class="inp" value="${esc(r.tag || '')}" placeholder="소구점 (착용컷·인스타·다나대표)" style="width:200px;font-size:.72rem;padding:3px 8px;background:#fff;" oninput="regRowRename(${i}, this.value)" /></div>` : ''}</div></div></td>
        <td style="min-width:240px;">${r.done ? esc(r.product ? r.product.name : '-') : `
          <select class="inp" style="width:100%;font-size:.78rem;background:#fff;padding:5px 8px;" onchange="regPick(${i}, this.value)">
            <option value="">— 상품 선택 —</option>${opts}</select>
          ${r.multi ? `<div style="font-size:.7rem;color:#b45309;margin-top:3px;"><i class="fa-solid fa-triangle-exclamation"></i> 같은 이름 상품 ${r.cands.length}개 (버전 다름) — 어느 상품인지 골라주세요${r.why === 'alias' ? ' · 지난번 선택을 기본으로 넣었어요' : ''}</div>`
            : !r.product ? `<div style="font-size:.7rem;color:#b45309;margin-top:3px;"><i class="fa-solid fa-triangle-exclamation"></i> 자동 매칭 실패 — ${r.cands.length ? '비슷한 상품을 골라주세요' : '아래에서 검색하세요'}</div>` : ''}
          <input class="inp" list="reg-dl" placeholder="🔍 상품명 검색" style="width:100%;font-size:.74rem;background:#fff;padding:4px 8px;margin-top:4px;" onchange="regSearch(${i}, this.value)" />${r.product ? stockBadge(r.product.product_no, true) : ''}`}</td>
        <td><input class="inp" value="${esc(r.url)}" style="min-width:220px;font-size:.74rem;background:#fff;padding:5px 8px;" oninput="reg.rows[${i}].url=this.value" ${r.done ? 'disabled' : ''} /></td>
        <td style="text-align:center;white-space:nowrap;"><button class="btn-ghost" style="padding:3px 10px;font-size:.72rem;" onclick="regTextOpen(${i})" ${r.done ? 'disabled' : ''} title="${r.textFrom === 'saved' ? '이 상품에 저장된 문구' : r.textFrom === 'ai' ? 'AI가 방금 생성한 문구' : ''}">${r.text ? `<i class="fa-solid fa-check" style="color:#15803d;"></i> ${r.textFrom === 'saved' ? '저장 문구' : r.textFrom === 'ai' ? 'AI 문구' : '기입됨'}` : '<i class="fa-solid fa-pen"></i> 기입'}</button>${!r.done && r.product && !r.text && !ACCT ? `<button class="btn-ghost" style="padding:3px 8px;font-size:.72rem;margin-left:4px;" onclick="regGen(${i})" title="이 상품 문구를 AI로 생성해 상품에 고정"><i class="fa-solid fa-wand-magic-sparkles" style="color:#7c3aed;"></i> AI</button>` : ''}</td>
        <td style="font-size:.78rem;${/실패/.test(r.status) ? 'color:#dc2626;' : r.done ? 'color:#15803d;font-weight:700;' : ''}">${esc(r.status)}</td>
        <td>${r.done || reg.running ? '' : `<button class="btn-ghost btn-danger-ghost" style="padding:3px 9px;font-size:.7rem;" onclick="regDel('${r.id}')"><i class="fa-solid fa-xmark"></i></button>`}</td></tr>`; }).join('')}</tbody></table></div>`;
  const todo = reg.rows.filter(r => !r.done).length;
  $('reg-run').innerHTML = `<i class="fa-solid fa-check"></i> 등록 (${todo}개)`; $('reg-run').disabled = !todo || reg.running;
  $('reg-noperm').style.display = dnrbCan('creative') ? 'none' : '';   // 권한 없으면 버튼이 숨겨짐(dnrbApplyPerms) — 이유를 보여준다 (폰에서 직원 계정으로 '등록 버튼이 안 보인다' 2026-11-09)
  regSelBtn();
}
/* 문구 모달 공용 사용 — 등록 행: idx>=0 / 전체 -1 / 선택 -2 */
function regTextOpen(idx) {
  const targets = idx >= 0 ? [reg.rows[idx]] : idx === -2 ? reg.rows.filter(r => r.sel && !r.done) : reg.rows.filter(r => !r.done);
  if (!targets.length) { toast(idx === -2 ? '파일을 먼저 체크하세요' : '파일이 없어요'); return; }
  const first = targets[0];
  const base = first.text || { message: '', title: '', description: '', link: first.url || '', cta: 'LEARN_MORE' };
  textModalOpen(idx >= 0 ? `광고 문구 — ${first.name}` : `광고 문구 — ${idx === -2 ? '선택한' : '전체'} ${targets.length}개 파일에 적용 (URL은 파일별 상품 URL 유지)`, base, t => {
    for (const r of targets) { r.text = { ...t, link: targets.length > 1 && r.url ? r.url : t.link }; r.textFrom = 'manual'; r.sel = false; }
    regRender(); toast(`${targets.length}개 파일에 문구를 넣었어요`);
    const prods = new Map(); for (const r of targets) if (r.product) prods.set(r.product.product_no, r.product);
    if (targets.length === 1 && prods.size) regCopySave([...prods.values()][0], t);   // 행별 기입은 그 상품에 고정 (여러 파일 일괄은 상품이 섞이므로 고정 안 함)
  }, { linkOptional: targets.length > 1 });
}
function regLog(msg, cls) {
  const box = $('reg-log'); box.style.display = 'block';
  box.insertAdjacentHTML('beforeend', `<div style="${cls === 'ok' ? 'color:#4ade80;' : cls === 'err' ? 'color:#f87171;' : ''}">${new Date().toTimeString().slice(0, 8)} ${cls === 'ok' ? '✓' : cls === 'err' ? '✗' : '→'} ${esc(msg)}</div>`);
  box.scrollTop = box.scrollHeight;
}
/* 만든 사람 (2026-09-20 사용자 요청) — 등록할 때만 고른다. 기본 = 이 브라우저에서 마지막에 고른 사람 → 없으면 로그인한 사람(이름에 도희/다나).
   평소 화면에는 표시하지 않고 광고관리자 '만든 사람 ▾'로 골랐을 때만 그 사람 소재를 거른다 */
function regMakerRender() {
  const box = $('reg-maker'); if (!box) return;
  if (ACCT) { box.innerHTML = ''; return; }   // 일본몰은 올리는 사람이 한 명 — 만든 사람 없이 등록
  if (!reg.makerFix || !MAKERS[reg.maker]) {   // 목록을 받기 전엔 임시 — 받은 뒤 한 번 더 정한다(추가한 사람은 목록에만 있음). 빠진 사람을 골라둔 상태면 다시 고르게
    const saved = lsGet('adc_reg_maker', null); reg.maker = (saved && MAKERS[saved] ? saved : '') || makerMine() || null; reg.makerFix = !!makersState.items;
  }
  box.innerHTML = `<span style="font-size:.74rem;font-weight:700;color:${reg.maker ? '#6b7280' : '#dc2626'};">만든 사람</span>` + Object.entries(MAKERS).map(([k, n]) => `<button class="filter-tab ${reg.maker === k ? 'active' : ''}" style="padding:4px 12px;" onclick="regMakerSet('${esc(k)}')">${esc(n)}</button>`).join('')
    + `<button class="btn-ghost" style="padding:4px 10px;font-size:.72rem;color:#6b7280;" onclick="regMakerAdd()" title="만든 사람 추가 — 모든 계정에 같이 보여요"><i class="fa-solid fa-plus"></i> 추가</button>`
    + (Object.keys(MAKERS).length > 1 ? `<button class="btn-ghost" style="padding:4px 8px;font-size:.68rem;color:#9ca3af;" onclick="regMakerRemove()" title="만든 사람 빼기"><i class="fa-solid fa-minus"></i></button>` : '');
}
function regMakerSet(k) { reg.maker = k; reg.makerFix = true; lsSet('adc_reg_maker', k); regMakerRender(); }
/* 추가·빼기 (2026-12-16 사용자 요청, 소구점과 같은 방식) — 저장은 데이터 관리 › 컨텐츠마케터 목록과 같은 곳(계정 공유) */
async function regMakerAdd() {
  const n = (prompt("추가할 만든 사람 이름\n(로그인 계정 이름과 똑같이 적으면 그 사람의 '내 소재'가 자동으로 잡혀요)") || '').trim(); if (!n) return;
  const k = await mkAdd(n); if (k) regMakerSet(k);
}
function regMakerRemove() {
  const n = (prompt(`뺄 사람 이름을 입력하세요\n${Object.values(MAKERS).join(' · ')}`) || '').normalize('NFC').trim(); if (!n) return;
  const k = Object.keys(MAKERS).find(k => MAKERS[k] === n); if (!k) { toast(`'${n}' 이름이 목록에 없어요`); return; }
  mkListOff(k);
}
async function regListMaker(id, k) {
  try {
    await uplCall({ action: 'creative_save' }, { id, maker: k || null });
    const r = (reg.list || []).find(x => x.id === id); if (r) r.maker = k || null;
    if (typeof admgr === 'object' && admgr.test) admgr.test.creatives = null;   // 광고관리자 거르기가 다음에 새로 읽게
    toast('만든 사람을 저장했어요');
  } catch (e) { toast('저장 실패: ' + e.message); regRenderList(); }
}
async function regRun() {
  if (reg.running) return;
  const todo = reg.rows.filter(r => !r.done);
  if (!todo.length) return;
  if (!reg.maker && !ACCT) { toast('만든 사람을 먼저 골라주세요 — 소재 등록 제목 오른쪽'); $('reg-maker').scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
  const pin = '';   // 등록 PIN 폐지 — 로그인 계정으로 충분
  const noTag = todo.filter(r => !regRowTag(r));
  if (noTag.length) { toast(`소구점이 없는 파일 ${noTag.length}개 — ② 소구점을 고르면 적용돼요 (리포트가 소구점별로 비교하려면 필수)`); $('reg-tags').scrollIntoView({ behavior: 'smooth', block: 'center' }); regRender(); return; }
  const noProd = todo.filter(r => !r.product);
  if (noProd.length && !confirm(`상품이 안 정해진 파일 ${noProd.length}개가 있어요. 상품 없이(URL만) 등록할까요?\n취소하면 돌아가서 고를 수 있어요.`)) return;
  const ask = todo.filter(r => r.multi && r.why !== 'manual' && r.why !== 'alias');
  if (ask.length && !confirm(`같은 이름 상품이 여러 개인데 아직 고르지 않은 파일 ${ask.length}개가 있어요. 첫 번째 후보로 등록할까요?`)) return;
  const withProd = todo.map(r => r.product || (r.multi ? r.cands[0] : null)).filter(Boolean);
  if (!await stockConfirm(withProd.map(p => ({ no: p.product_no, label: p.name })), '그래도 등록할까요?', ['all', 'gone'])) return;   // 판매 전(off)은 신상품 선등록이라 안 막음
  reg.running = true; regRender();
  regLog(`등록 시작 — ${todo.length}개, ${UPL_PARALLEL}개씩 동시 전송`);
  const t0 = Date.now(); let ok = 0, pinFail = false;
  const queue = [...todo];
  const worker = async () => {
    while (queue.length && !pinFail) {
      const r = queue.shift();
      try {
        r.status = r.kind === 'video' ? '영상 전송 0%' : '이미지 업로드 중'; regRender();
        if (!r.media) r.media = await uplUploadMedia({ kind: r.kind, file: r.file, name: r.name, _reg: r }, pin);
        r.status = '기록 저장 중'; regRender();
        const p = r.product || (r.multi ? r.cands[0] : null);
        await uplCall({ action: 'creative_add' }, { file_name: r.fileName || r.file.name, kind: r.kind, core_name: r.core, product_no: p ? p.product_no : null, product_name: p ? p.name : null, url: r.url || null, text: r.text, media: r.media, maker: ACCT ? null : reg.maker });
        r.done = true; r.status = '등록됨'; ok++; regLog(`${r.fileName || r.file.name}: 등록 완료`, 'ok'); if (p) regRecentPush(p.product_no);
      } catch (e) {
        r.status = '실패: ' + e.message; regLog(`${r.file.name}: ${e.message}`, 'err');
        if (/PIN/.test(e.message)) pinFail = true;
      }
      regRender();
    }
  };
  await Promise.all(Array.from({ length: Math.min(UPL_PARALLEL, queue.length) }, worker));
  reg.running = false; regRender();
  regLog(`끝 — 성공 ${ok} / ${todo.length} · ${Math.round((Date.now() - t0) / 1000)}초`, ok === todo.length ? 'ok' : 'err');
  toast(`소재 등록 ${ok}/${todo.length} 완료${ok < todo.length ? ` · 실패 ${todo.length - ok}개 (아래 로그 확인)` : ''}`);
  reg.aliases = null; regRefresh(true);
  reg.rows = reg.rows.filter(r => !r.done); regRender(); if (typeof uplBadgeRefresh === 'function') uplBadgeRefresh();   // 등록된 파일은 위 목록에서 제거 (아래 '등록된 소재'에 남음) — 실패한 것만 남겨 재시도
  // 끝나면 알림창으로 확실히 알림 (핸드폰에서도 보이게) — 사용자 요청 2026-09-11
  const failed = todo.filter(r => /실패/.test(r.status));
  alert(ok === todo.length
    ? `소재 등록 완료 ✓\n${ok}개 등록됐어요.\n\n${ACCT ? '일본 광고 계정 보관함에 올라갔어요. 일본 광고 업로드는 준비 중이에요.' : '광고 업로드 탭에서 바로 쓸 수 있어요.'}`
    : `소재 등록 ${ok}/${todo.length} 완료\n\n실패 ${failed.length}개:\n${failed.map(r => `· ${r.fileName || r.file.name}\n  ${r.status.replace(/^실패: /, '')}`).join('\n')}\n\n[등록]을 다시 누르면 실패한 것만 다시 시도해요.`);
}
/* 등록된 소재 목록 + 체크보드 반영 */
async function regRefresh(force) {
  if (reg.listLoading) return;
  if (reg.list && !force) { regRenderList(); return; }
  reg.listLoading = true;
  try { reg.list = (await uplCall({ action: 'creatives_list', status: 'all', limit: 500 })).rows; }
  catch (e) { if (/로그인/.test(e.message) && !reg.list) { reg.list = null; } else { reg.list = reg.list || []; toast('등록 목록 불러오기 실패: ' + e.message); } }   // 로그인 전 401은 토스트 없이 — 로그인 뒤 다시 받는다 (2026-10-26 점검: 빈 목록이 굳던 것)
  reg.listLoading = false; renderPTest();   // renderPTest가 등록 목록도 그린다
}
function regRenderList() {
  regMakerRender();
  const box = $('reg-list'); if (!box || !reg.list) return;
  setTimeout(() => mediaRefresh((reg.filter === 'all' ? reg.list : reg.list.filter(r => r.status === reg.filter)).slice(0, 200), regRenderList), 0);   // 만료된 썸네일 주소 새로 받기
  const all = reg.list, wait = all.filter(r => r.status === 'registered'), made = all.filter(r => r.status === 'ad_created');
  $('reg-tabs').innerHTML = [['registered', `대기 ${wait.length}`], ['ad_created', `광고 생성됨 ${made.length}`], ['all', `전체 ${all.length}`]].map(([k, l]) => `<button class="filter-tab ${reg.filter === k ? 'active' : ''}" onclick="reg.filter='${k}';regRenderList()">${l}</button>`).join('');
  const rows = reg.filter === 'all' ? all : all.filter(r => r.status === reg.filter);
  if (!rows.length) { box.innerHTML = '<div style="padding:10px;">없음</div>'; return; }
  box.innerHTML = `<div class="table-wrap"><table><thead><tr><th class="m-hide">등록일</th><th style="text-align:left;">파일</th><th style="text-align:left;">상품</th><th>유형</th><th>문구</th><th style="text-align:left;">상태</th><th class="m-hide">등록자</th><th class="m-hide jp-hide" title="올린 사람과 만든 사람이 다르면 여기서 고쳐요">만든 사람</th><th></th></tr></thead><tbody>
    ${rows.slice(0, 200).map(r => `<tr>
      <td class="m-hide" style="text-align:center;font-size:.74rem;color:#6b7280;">${(r.created_at || '').slice(5, 10)}</td>
      <td style="font-size:.78rem;"><div style="display:flex;gap:8px;align-items:center;">${mediaThumbPv(mediaThumbSrc(r.media), r.kind, 40, { title: r.file_name, kind: r.kind, media: r.media })}<span>${esc(r.file_name)}</span></div></td>
      <td style="font-size:.78rem;" id="reg-prod-${r.id}">${esc(r.product_name || '-')}${safeUrl(r.url) ? ` <a href="${esc(r.url)}" target="_blank" rel="noopener" style="font-size:.7rem;">↗</a>` : ''}${r.status === 'registered' ? ` <button class="btn-ghost" style="padding:1px 7px;font-size:.66rem;margin-left:4px;" title="상품을 잘못 골랐을 때 바꾸기 (URL·파일명도 같이)" onclick="regListProduct('${r.id}')">변경</button>` : ''}</td>
      <td style="text-align:center;font-size:.74rem;">${REG_KIND_TYPE[r.kind] || r.kind}</td>
      <td style="text-align:center;"><button class="btn-ghost" style="padding:2px 8px;font-size:.7rem;" onclick="regListText('${r.id}')">${r.text && r.text.message ? '<i class="fa-solid fa-check" style="color:#15803d;"></i>' : '<i class="fa-solid fa-pen"></i>'}</button></td>
      <td style="font-size:.76rem;">${r.status === 'ad_created' ? `<span class="status-badge badge-green">광고 생성됨</span> <span style="color:#9ca3af;font-size:.68rem;">${(r.ad_created_at || '').slice(5, 10)} · ${esc(whoName(r.ad_created_by_name, r.ad_created_by))}</span>` : '<span class="status-badge badge-blue">대기</span>'}</td>
      <td class="m-hide" style="text-align:center;font-size:.72rem;color:#6b7280;">${esc(whoName(r.created_by_name, r.created_by_email))}</td>
      <td class="m-hide jp-hide" style="text-align:center;"><select class="inp" style="padding:2px 4px;font-size:.7rem;min-height:0;width:auto;" onchange="regListMaker('${r.id}',this.value)"><option value="">—</option>${Object.entries(r.maker && !MAKERS[r.maker] && MAKER_NAMES[r.maker] ? { ...MAKERS, [r.maker]: MAKER_NAMES[r.maker] } : MAKERS).map(([k, n]) => `<option value="${esc(k)}" ${r.maker === k ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></td>
      <td>${r.status === 'registered' ? `<button class="btn-ghost btn-danger-ghost" data-act="delete" style="padding:2px 8px;font-size:.7rem;${dnrbCan('delete') ? '' : 'display:none;'}" onclick="regListDel('${r.id}')"><i class="fa-solid fa-xmark"></i></button>` : ''}</td></tr>`).join('')}
  </tbody></table></div>`;
}
/* 등록된 소재의 상품 바꾸기 — 셀을 검색창으로 바꾸고, 고르면 상품·URL·(규칙 파일명이면) 파일명까지 저장 */
async function regListProduct(id) {
  const r = reg.list.find(x => x.id === id); if (!r) return;
  try { await regLoadRefs(); } catch (e) { toast('상품 목록 불러오기 실패: ' + e.message); return; }
  const cell = $('reg-prod-' + id); if (!cell) return;
  cell.innerHTML = `<input class="inp" list="reg-dl" placeholder="상품명 검색 후 선택" style="width:100%;font-size:.76rem;padding:4px 8px;background:#fff;" onchange="regListProductPick('${id}', this.value)" autofocus />
    <a href="#" style="font-size:.68rem;color:#6b7280;" onclick="regRenderList();return false;">취소</a>`;
  cell.querySelector('input').focus();
}
async function regListProductPick(id, name) {
  const r = reg.list.find(x => x.id === id), p = (reg.products || []).find(p => p.name === name);
  if (!r || !p) { toast('목록에서 상품을 골라주세요'); return; }
  const patch = { product_no: p.product_no, product_name: p.name, core_name: p.core, url: productUrl(p.product_no) };
  const m = String(r.file_name || '').match(/^(.+?)_(R|P)(\d+)((?:_[^_]+)?)_(\d+)_(\d{6})_test(\.\w+)$/);   // 규칙대로 지은 파일명이면 상품 부분만 갈아끼움
  if (m) patch.file_name = regPresetFileName(p, m[2] === 'R' ? 'video' : 'image', Number(m[3]), m[7].slice(1), `20${m[6].slice(0, 2)}-${m[6].slice(2, 4)}-${m[6].slice(4, 6)}`, m[4].slice(1));
  if (r.text && r.text.link) patch.text = { ...r.text, link: patch.url };
  try {
    const res = await uplCall({ action: 'creative_save' }, { id, ...patch });
    Object.assign(r, res.row); regRenderList(); renderPTest();
    toast(`상품을 '${p.core}'(으)로 바꿨어요${patch.file_name ? ' · 파일명도 갱신' : ''}`);
  } catch (e) { toast('변경 실패: ' + e.message); regRenderList(); }
}
function regListText(id) {
  const r = reg.list.find(x => x.id === id); if (!r) return;
  textModalOpen(`광고 문구 — ${r.file_name}`, r.text || { message: '', title: '', description: '', link: r.url || '', cta: 'LEARN_MORE' },
    t => regAdTextCan(r) && dnrbCan('upload') ? regAdTextAsk(r, t) : regListTextSave(r, t));   // 이미 광고가 된 줄은 Meta 광고에도 반영할지 묻는다 (12/22)
}
async function regListTextSave(r, t) {   // 대시보드 기록만 — 같은 상품 대기 소재·상품 고정 문구도 함께 (Meta 광고는 그대로)
  try {
    const res = await uplCall({ action: 'creative_save' }, { id: r.id, text: t, url: t.link, apply_product: true });
    Object.assign(r, res.row);
    if (r.product_no) { for (const o of reg.list) if (o.product_no === r.product_no && o.status === 'registered' && o.id !== r.id) o.text = { ...t, link: o.url || t.link }; regCopies.delete(r.product_no); }
    regRenderList(); toast(res.applied ? `문구를 저장했어요 — 같은 상품 대기 소재 ${res.applied}개와 상품 고정 문구도 함께` : '문구를 저장했어요');
  }
  catch (e) { toast('저장 실패: ' + e.message); }
}
/* 이미 만든 광고의 문구 바꾸기 (2026-12-22 사용자 요청) — 문구 창 [적용] 뒤 확인 창(#ad-text-modal): 같은 상품 광고 전부(기본) 또는 이 광고만, PIN.
   서버 ad_text가 광고 하나씩 새 소재로 갈아 끼운다(다시 심사·좋아요 0부터). 광고마다 한 번씩 불러 진행 수를 보여 주고, PIN이 틀리면 바로 멈춘다(5회 잠금 방지) */
const AD_TEXT = { row: null, text: null, busy: false };
const regAdTextCan = o => o.status === 'ad_created' && !!o.ad_id && !(o.media && o.media.type === 'ig_post');   // 인스타 게시물 광고는 문구가 게시물 것이라 못 바꾼다
const regAdTextTargets = (list, r, all) => all && r.product_no ? list.filter(o => o.product_no === r.product_no && regAdTextCan(o)) : [r];
function regAdTextAsk(r, t) {
  Object.assign(AD_TEXT, { row: r, text: t, busy: false });
  $('at-pin').value = pinGet() || ''; $('at-all').checked = true; $('at-msg').textContent = '';
  regAdTextRender(); $('ad-text-modal').classList.add('show');
}
function regAdTextRender() {
  const r = AD_TEXT.row; if (!r) return;
  const n = regAdTextTargets(reg.list, r, true).length, pick = regAdTextTargets(reg.list, r, $('at-all').checked).length;
  $('at-name').textContent = r.file_name + (r.product_name ? ` · ${r.product_name}` : '');
  $('at-all-wrap').style.display = n > 1 ? 'flex' : 'none';
  $('at-all-label').textContent = `같은 상품 광고 ${n}개 전부에 적용 (끄면 이 광고 1개만)`;
  $('at-run').textContent = `Meta 광고 ${pick}개에 반영`;
  $('at-run').disabled = $('at-save').disabled = $('at-all').disabled = AD_TEXT.busy;
}
async function regAdTextRun() {
  const r = AD_TEXT.row, t = AD_TEXT.text, pin = $('at-pin').value.trim(), msg = $('at-msg');
  if (AD_TEXT.busy || !r) return;
  if (!pin) { toast('PIN을 입력하세요'); return; }
  const targets = regAdTextTargets(reg.list, r, $('at-all').checked);
  AD_TEXT.busy = true; regAdTextRender(); msg.style.color = '#374151';
  let ok = 0, same = 0; const failed = [];
  for (let i = 0; i < targets.length; i++) {
    const o = targets[i], text = { ...t, link: o === r ? t.link : (o.url || t.link) };
    msg.textContent = `Meta 광고에 반영 중… ${i + 1} / ${targets.length}`;
    try { const res = await uplCall({ action: 'ad_text' }, { id: o.id, text, pin }); o.text = text; if (res.same) same++; else ok++; }
    catch (e) { failed.push(`${o.file_name} — ${e.message}`); if (/PIN/.test(e.message)) break; }
  }
  AD_TEXT.busy = false; regAdTextRender(); regRenderList();
  if (ok || same) { pinSet(pin); if (typeof workLog === 'object') workLog.ev = null; }
  const done = `광고 ${ok}개의 문구를 바꿨어요${same ? ` (이미 같은 문구 ${same}개는 그대로)` : ''}`;
  if (failed.length) { msg.style.color = '#dc2626'; msg.textContent = `${ok || same ? done + '\n' : ''}실패 ${failed.length}개${targets.length - ok - same - failed.length ? ` · 안 한 것 ${targets.length - ok - same - failed.length}개` : ''}\n${failed.slice(0, 5).join('\n')}`; return; }
  closeModal('ad-text-modal'); toast(ok ? done + ' — Meta가 다시 심사해요' : '이미 같은 문구라 바꾼 게 없어요');
}
function regAdTextSaveOnly() { if (AD_TEXT.busy || !AD_TEXT.row) return; closeModal('ad-text-modal'); regListTextSave(AD_TEXT.row, AD_TEXT.text); }
async function regListDel(id) {
  const name = ((reg.list || []).find(x => x.id === id) || {}).file_name || '';
  if (!confirm(`'${name}' 등록을 삭제할까요? (Meta 보관함의 파일은 남아요)`)) return;
  try { await uplCall({ action: 'creative_del' }, { id }); reg.list = reg.list.filter(x => x.id !== id); renderPTest(); toast('삭제했어요'); }
  catch (e) { toast('삭제 실패: ' + e.message); }
}
/* 체크보드용: 상품번호 → 유형별 {n, run, latest}. 이름만 있는 행은 핵심 이름으로 연결 */
function regBoardIndex() {
  const idx = new Map();
  for (const r of (reg.list || [])) {
    const type = REG_KIND_TYPE[r.kind]; if (!type) continue;
    const keys = [r.product_no ? 'no:' + r.product_no : null, r.core_name ? 'nm:' + normKey(r.core_name) : null].filter(Boolean);
    for (const k of keys) {
      if (!idx.has(k)) idx.set(k, {});
      const cell = idx.get(k)[type] || (idx.get(k)[type] = { n: 0, run: 0, latest: '' });
      cell.n++; if (r.status === 'ad_created') cell.run++;
      const d = (r.ad_created_at || r.created_at || '').slice(0, 10); if (d > cell.latest) cell.latest = d;
    }
  }
  return idx;
}
function regCellFor(idx, p, t) { return (p.product_no && idx.get('no:' + p.product_no) || idx.get('nm:' + normKey(p.name)) || {})[t] || null; }
/* 등록된 소재의 상품이 체크보드에 없으면 행 추가 (마케터 PC에서 등록한 것도 관리자 보드에 보이게) */
function regSyncBoard() {
  if (!reg.list) return;
  let changed = false;
  for (const r of reg.list) {
    if (!r.product_no) continue;
    if (pt.products.some(p => p.product_no === r.product_no)) continue;
    if ((pt.hidden || []).includes(r.product_no)) continue;   // 사용자가 보드에서 지운 상품은 다시 안 올림
    const byName = pt.products.find(p => !p.product_no && normKey(p.name) === normKey(r.product_name || r.core_name || ''));
    if (byName) { byName.product_no = r.product_no; changed = true; continue; }
    const cp = (reg.products || []).find(p => p.product_no === r.product_no);
    pt.products.unshift({ id: newId(), name: r.product_name || r.core_name, product_no: r.product_no, created: cp && cp.created || '', cells: {} }); changed = true;
  }
  if (changed) lsSet(LS.pt, pt);   // 브라우저 사본만 — 등록 기록에서 파생된 행이라 서버 공유본(ptSave→ptPush)을 만들지 않는다 (예시 보드가 공유본이 되던 버그, 2026-09-11)
}
