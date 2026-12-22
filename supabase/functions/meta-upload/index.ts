// ═══════════════════════════════════════════════
// Meta 광고 업로드 함수 — Ads Uploader 대체 v1 (사용자 실사용 패턴 기준)
//   모델 광고 1개 선택 → 파일 1개 = 광고세트 1개 + 광고 1개. 세트 설정·강화옵션·페이지는 모델과 동일, 예산만 입력.
//   미디어는 브라우저→이 함수→Meta 로 조각 전달(영상은 Meta 재개 가능 업로드, 4MB 조각) — 쓰기 토큰은 서버에만.
//
//   GET  ?action=status                    → { token_set, pin_set, account }
//   POST ?action=verify        { pin }
//   GET  ?action=model&ad_id=…             → 모델 광고·세트·캠페인 설정 + 문구 (5분 캐시)
//   GET  ?action=diagnose&ad_id=…          → 쓰기 토큰 권한·페이지/인스타 접근 진단
//   GET  ?action=validate&ad_id=…          → 모델 자신의 미디어로 세트·크리에이티브·광고 생성을 validate_only 검증 (생성 없음, PIN 불필요)
//   POST ?action=image         multipart(pin, file)                         → { image_hash }
//   POST ?action=video_start   { pin, file_size }                           → { video_id, session_id, start_offset, end_offset }
//   POST ?action=video_chunk   multipart(pin, session_id, start_offset, chunk) → { start_offset, end_offset }
//   POST ?action=video_finish  { pin, session_id, title }                   → { ok }
//   GET  ?action=video_status&video_id=…   → { ready, progress, thumbnail_url }
//   POST ?action=create        { pin, model_ad_id, name, budget, status, media:{type,image_hash|video_id,thumbnail_url}, text:{message,title,description,link,cta}, creative_id? }
//                                          → { adset_id, creative_id, ad_id }   (creative_id 있으면 creatives 행을 ad_created로 갱신)
//   ── 소재 등록 (마케터·관리자, 2026-09-07) — 파일은 위 image/video_* 로 Meta 보관함에 올리고 여기엔 메타데이터만 ──
//   GET  ?action=creatives_list&status=registered|ad_created|all&limit=200
//   GET  ?action=aliases                   → { rows:[{core_name, product_no, product_name}] }
//   POST ?action=creative_add  { file_name, kind, core_name, product_no, product_name, url, text, media }
//   POST ?action=creative_save { id, product_no, product_name, url, text, file_name }
//   POST ?action=creative_del  { id }      (registered 상태만)
//   POST ?action=ad_text       { id, text, validate?, pin }  이미 만든 광고의 문구 바꾸기 — 새 소재를 만들어 광고에 갈아 끼움 (validate는 PIN 없이 검사만)
//   PIN: create/verify 만 WRITE_PIN. image/video_*·creative_* 는 로그인 역할(마케터/관리자)로 충분 (등록 PIN 폐지 2026-09-11)
//
// 보안: DASH_KEY + 매 쓰기 요청 PIN(WRITE_PIN, meta-budget과 동일 규칙: 15분 5회 잠금) + 일예산 상한 300,000원.
// 필요 secrets: META_WRITE_TOKEN, WRITE_PIN, DASH_KEY, META_AD_ACCOUNT_ID
// 일본 계정(2026-12-08): ?acct=jp → META_AD_ACCOUNT_ID_JP 보관함 + creatives.mall='jp'. 소재 등록(JP_ACTIONS)만 열려 있고 광고 생성·복사는 국내만. 응답마다 acct:'jp'를 붙인다
//   GET  ?action=jp_products&acct=jp       → { nos:[…] } 일본몰(카페24 shop_no=4)에 진열·판매 중인 상품 번호 (30분 캐시)
// ═══════════════════════════════════════════════
import { cacheGet, cacheSet, dbRest, getAuth, canAct, denyAct, handleOptions, json , maskTok } from "../_shared/util.ts";
import { NOTE_RE, stripLeadNotes } from "../_shared/copy-check.ts";
import { API_BASE, apiGet, getAccessToken } from "../_shared/cafe24.ts";
const makerKey = (v: unknown) => /^[a-z0-9_]{1,30}$/.test(String(v ?? "")) ? String(v) : null;   // creatives.maker — 목록은 shared_state maker_list(화면에서 관리), 서버는 키 형식만 검사 (0018)

const GRAPH = "https://graph.facebook.com/v23.0";
const MAX_BUDGET = 300_000, MIN_BUDGET = 1_000;
const env = (k: string) => Deno.env.get(k) ?? "";
const act = (a: string) => a.startsWith("act_") ? a : `act_${a}`;
const ACCOUNT = act(env("META_AD_ACCOUNT_ID"));
const JP_ACTIONS = ["status", "creatives_list", "aliases", "jp_products", "video_src", "video_status", "media_urls", "image", "video_start", "video_chunk", "video_finish", "creative_add", "creative_save", "creative_del",
  "model", "diagnose", "validate", "verify", "create", "ad_text"];   // 일본 계정에 열어 둔 액션 — 소재 등록 + 광고 만들기(2026-12-08). ACCOUNT를 직접 쓰는 나머지(복사·상품 CBO·끌올·묶기)는 여기 없다
const JP_SHOP = 4;   // 카페24 일본몰 shop_no (jp.danarobe.com)
type Rec = Record<string, unknown>;

async function clearMetaCaches(): Promise<void> {   // 예산·광고 변경 후 화면이 바로 새 값을 보도록 (meta-budget과 같은 규칙)
  await dbRest(`api_cache?cache_key=like.${encodeURIComponent("meta:hierarchy")}*`, { method: "DELETE", headers: { Prefer: "return=minimal" } }).catch(() => {});
}
/* Meta 일시 오류 자동 재시도 (2026-11-04: 17개 중 마지막 1개가 이유 없이 실패 — 10/27 58개 중 1개와 같은 패턴). 3초·6초 뒤 두 번 더.
   쓰기(POST)는 호출 한도 오류(4·17·32·613·80004·HTTP 429)만 — 이건 Meta가 아무것도 안 만든 게 확실해서. 알 수 없는 오류(1·2)·5xx는 만들어졌을 수도 있어 쓰기엔 재시도 안 함(세트·광고 중복 방지). 읽기(GET)는 전부 */
const META_LIMIT = new Set([4, 17, 32, 613, 80004]), META_TEMP = new Set([1, 2]);
async function graph(path: string, init: { method?: string; params?: Record<string, string>; form?: FormData } = {}, _try = 0): Promise<Rec> {
  const token = env("META_WRITE_TOKEN");
  if (!token) throw new Error("META_WRITE_TOKEN 미설정");
  let res: Response;
  if (init.form) {
    init.form.set("access_token", token);
    res = await fetch(`${GRAPH}/${path}`, { method: "POST", body: init.form });
  } else if (init.method === "POST") {
    res = await fetch(`${GRAPH}/${path}`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...(init.params ?? {}), access_token: token }),
    });
  } else {
    res = await fetch(`${GRAPH}/${path}?${new URLSearchParams({ ...(init.params ?? {}), access_token: token })}`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.error) {
    const e = body?.error ?? {};
    const write = !!(init.form || init.method === "POST"), code = Number(e.code);
    const again = META_LIMIT.has(code) || res.status === 429 || (!write && (META_TEMP.has(code) || e.is_transient || res.status >= 500));
    if (again && _try < 2) { await new Promise((r) => setTimeout(r, 3000 * (_try + 1))); return graph(path, init, _try + 1); }
    const err = new Error(`Meta ${path.split("?")[0]}: ${e.error_user_msg ?? e.message ?? JSON.stringify(body)}${again ? " (3번 시도)" : ""}`.slice(0, 400)) as Error & { permanent?: boolean };
    // Meta가 내용을 보고 거절한 것(정책·입력 오류)은 다시 해도 같다 → 맨 아래 catch가 422로 돌려주고 화면은 4xx라 자동 재시도를 건너뛴다 (2026-11-05: 저작권 음악 릴스 거절을 10초 뒤 또 시도)
    err.permanent = !(again || META_TEMP.has(code) || e.is_transient || res.status >= 500);
    throw err;
  }
  return body as Rec;
}

// PIN 검증 — meta-budget과 같은 카운터 키를 써서 잠금도 공유
async function checkPin(pin: unknown, allowUpload = false): Promise<string | null> {
  const set = env("WRITE_PIN");
  if (!set) return "PIN이 아직 설정되지 않았습니다 (WRITE_PIN secret)";
  if (allowUpload && env("UPLOAD_PIN") && String(pin ?? "") === env("UPLOAD_PIN")) return null;   // 등록용 PIN (미디어 업로드만)
  const key = "pinfail:dashboard";
  const rec = (await cacheGet(key, 15 * 60 * 1000)) as { n?: number } | null;
  const n = rec?.n ?? 0;
  if (n >= 5) return "PIN 5회 오류 — 15분 뒤 다시 시도하세요";
  if (String(pin ?? "") !== set) { await cacheSet(key, { n: n + 1 }); return `PIN이 올바르지 않습니다 (남은 시도 ${4 - n}회)`; }
  return null;
}

// ── 모델 광고 읽기: 세트/캠페인 설정 + 크리에이티브(페이지·문구·강화옵션) ──
const ADSET_FIELDS = "name,campaign_id,daily_budget,lifetime_budget,targeting,optimization_goal,billing_event,bid_strategy,bid_amount,promoted_object,attribution_spec,destination_type,status,dsa_beneficiary,dsa_payor";
async function readModel(adId: string): Promise<Rec> {
  if (!/^\d{5,25}$/.test(adId)) throw new Error("ad_id 형식 오류");
  const key = `upload:model:v6:${adId}`;   // v6: account_id (모델 광고가 어느 계정 것인지)
  const cached = await cacheGet(key, 5 * 60 * 1000);
  if (cached) return cached as Rec;
  const ad = await graph(adId, { params: { fields: "id,name,account_id,adset_id,campaign_id,status,creative{id,name,object_story_spec,object_story_id,effective_object_story_id,actor_id,instagram_user_id,instagram_permalink_url,degrees_of_freedom_spec,contextual_multi_ads,url_tags,asset_feed_spec}" } });
  const adset = await graph(String(ad.adset_id), { params: { fields: ADSET_FIELDS } });
  const campaign = await graph(String(ad.campaign_id), { params: { fields: "name,objective,daily_budget,lifetime_budget,status" } });
  const cre = (ad.creative ?? {}) as Rec;
  const oss = (cre.object_story_spec ?? {}) as Rec;
  const ld = (oss.link_data ?? {}) as Rec, vd = (oss.video_data ?? {}) as Rec;
  const cta = ((ld.call_to_action ?? vd.call_to_action ?? {}) as Rec);
  const ctaVal = (cta.value ?? {}) as Rec;
  const text = {
    message: String(ld.message ?? vd.message ?? ""),
    title: String(ld.name ?? vd.title ?? ""),
    description: String(ld.description ?? vd.link_description ?? ""),
    link: String(ld.link ?? ctaVal.link ?? ""),
    cta: String(cta.type ?? "LEARN_MORE"),
  };
  /* 인스타 게시물로 만든 광고(2026-09-28 실사례 '…_인스타게시물_…'): object_story_spec이 없어 page_id가 비고 문구·소재도 못 읽는다.
     페이지는 object_story_id("페이지ID_게시물ID")·actor_id에서, 인스타 계정은 effective_instagram_user_id에서 채운다 — 새 광고는 우리 파일·문구로 만드니 페이지·타겟만 있으면 된다 */
  const storyId = String(cre.effective_object_story_id ?? cre.object_story_id ?? "");
  const pageId = oss.page_id ?? (storyId.includes("_") ? storyId.split("_")[0] : null) ?? cre.actor_id ?? null;
  const igId = oss.instagram_user_id ?? oss.instagram_actor_id ?? cre.instagram_user_id ?? null;
  const fromPost = !oss.page_id && !!(storyId || cre.instagram_permalink_url);
  const tg = (adset.targeting ?? {}) as Rec;
  const geo = (tg.geo_locations ?? {}) as Rec;
  const body = {
    account_id: String(ad.account_id ?? ""),
    ad: { id: ad.id, name: ad.name, status: ad.status },
    adset: { id: ad.adset_id, ...adset },
    campaign: { id: ad.campaign_id, ...campaign },
    cbo: !!(campaign.daily_budget || campaign.lifetime_budget),
    creative: { id: cre.id, page_id: pageId, instagram_user_id: igId, from_post: fromPost,
      degrees_of_freedom_spec: cre.degrees_of_freedom_spec ?? null, contextual_multi_ads: cre.contextual_multi_ads ?? null, url_tags: cre.url_tags ?? null, dynamic: !!cre.asset_feed_spec,
      kind: oss.video_data ? "video" : oss.link_data ? "image" : "other" },
    text,
    media: ld.image_hash ? { type: "image", image_hash: ld.image_hash } : vd.video_id ? { type: "video", video_id: vd.video_id, thumbnail_url: vd.image_url ?? null } : null,
    summary: {
      countries: (geo.countries as string[]) ?? [], age: `${tg.age_min ?? "?"}~${tg.age_max ?? "?"}`,
      genders: (tg.genders as number[]) ?? [], optimization_goal: adset.optimization_goal, bid_strategy: adset.bid_strategy,
      daily_budget: Number(adset.daily_budget ?? 0), campaign_daily_budget: Number(campaign.daily_budget ?? 0),
    },
  };
  await cacheSet(key, body);
  return body;
}

// ── 광고세트 복제 (예산·이름·상태만 새로) ──
const VALIDATE = { execution_options: JSON.stringify(["validate_only"]) };
async function createAdset(model: Rec, name: string, budget: number, status: string, validate = false, acc = ACCOUNT): Promise<string> {
  const src = model.adset as Rec;
  const p: Record<string, string> = { name, campaign_id: String(src.campaign_id), status, ...(validate ? VALIDATE : {}) };
  if (!model.cbo) p.daily_budget = String(budget);
  for (const k of ["optimization_goal", "billing_event", "bid_strategy", "bid_amount", "destination_type", "dsa_beneficiary", "dsa_payor"]) {
    if (src[k] !== undefined && src[k] !== null && src[k] !== "") p[k] = String(src[k]);
  }
  const tg = { ...((src.targeting ?? {}) as Rec) };
  if (Array.isArray(tg.instagram_positions)) {   // 모델 세트에 남아 있는 지원 중단 위치는 빼야 생성됨 (실측: explore)
    tg.instagram_positions = (tg.instagram_positions as string[]).filter((x) => x !== "explore");
  }
  p.targeting = JSON.stringify(tg);
  for (const k of ["promoted_object", "attribution_spec"]) {
    if (src[k] !== undefined && src[k] !== null) p[k] = JSON.stringify(src[k]);
  }
  const r = await graph(`${acc}/adsets`, { method: "POST", params: p });
  return String(r.id);
}

async function freshThumb(media: Rec): Promise<void> {   // 영상 썸네일 주소를 새로 받는다 (create·ad_text 공용). 못 받으면 저장된 주소 그대로
  if (media.type !== "video") return;
  try {
    const t = await graph(`${media.video_id}/thumbnails`, { params: { fields: "uri,is_preferred" } });
    const list = (t.data ?? []) as Rec[];
    const fresh = String((list.find((x) => x.is_preferred) ?? list[0])?.uri ?? "");
    if (fresh) media.thumbnail_url = fresh;
  } catch { /* 저장된 URL로 진행 */ }
}
async function createCreative(model: Rec, name: string, media: Rec, text: Rec, validate = false, acc = ACCOUNT): Promise<string> {
  const cre = model.creative as Rec;
  const cta = { type: String(text.cta || "LEARN_MORE"), value: { link: String(text.link) } };
  if (media.type === "ig_post") {   // 기존 인스타 게시물 그대로 (2026-10-18 사용자 요청) — 문구·소재는 게시물, 버튼 링크만 우리가 지정
    if (!cre.instagram_user_id) throw new Error("모델 광고에 인스타 계정 정보가 없어요 — '인스타게시물' 세트의 광고를 모델로 고르세요");
    const p: Record<string, string> = { name, object_id: String(cre.page_id), instagram_user_id: String(cre.instagram_user_id), source_instagram_media_id: String(media.media_id),
      call_to_action: JSON.stringify(cta), contextual_multi_ads: JSON.stringify(cre.contextual_multi_ads ?? { enroll_status: "OPT_OUT" }), ...(validate ? VALIDATE : {}) };
    if (cre.url_tags) p.url_tags = String(cre.url_tags);
    const r = await graph(`${acc}/adcreatives`, { method: "POST", params: p });
    return String(r.id);
  }
  const oss: Rec = { page_id: cre.page_id };
  if (cre.instagram_user_id) oss.instagram_user_id = cre.instagram_user_id;
  if (media.type === "video") {
    oss.video_data = { video_id: media.video_id, image_url: media.thumbnail_url, message: text.message, call_to_action: cta,
      ...(text.title ? { title: text.title } : {}), ...(text.description ? { link_description: text.description } : {}) };
  } else {
    oss.link_data = { image_hash: media.image_hash, link: text.link, message: text.message, call_to_action: cta,
      ...(text.title ? { name: text.title } : {}), ...(text.description ? { description: text.description } : {}) };
  }
  const p: Record<string, string> = { name, object_story_spec: JSON.stringify(oss), ...(validate ? VALIDATE : {}) };
  if (cre.degrees_of_freedom_spec) {   // 실측: 'standard_enhancements' 묶음 키는 v23에서 지원 중단 → 개별 기능만 그대로 복사
    const dof = JSON.parse(JSON.stringify(cre.degrees_of_freedom_spec)) as Rec;
    const feats = (dof.creative_features_spec ?? {}) as Rec;
    for (const k of Object.keys(feats)) if (/^standard_enhancements/.test(k)) delete feats[k];
    p.degrees_of_freedom_spec = JSON.stringify(dof);
  }
  if (cre.url_tags) p.url_tags = String(cre.url_tags);
  // '여러 광고주의 광고' — 광고 단위 설정. 안 보내면 Meta가 기본 ON으로 만들므로(실측) 모델 값을 명시, 모델에 없으면 OFF
  p.contextual_multi_ads = JSON.stringify(cre.contextual_multi_ads ?? { enroll_status: "OPT_OUT" });
  const r = await graph(`${acc}/adcreatives`, { method: "POST", params: p });
  return String(r.id);
}

Deno.serve(async (req) => {   // 일본 요청의 응답에는 acct:'jp' — 화면이 '이 서버는 일본 계정을 안다'를 확인한 뒤에만 쓰기를 보낸다 (배포 전 서버는 국내 보관함에 올려 버리므로)
  const r = await handle(req);
  if (new URL(req.url).searchParams.get("acct") !== "jp" || req.method === "OPTIONS") return r;
  const b = await r.clone().json().catch(() => null);
  return b && typeof b === "object" && !Array.isArray(b) ? json({ ...b, acct: "jp" }, r.status) : r;
});
async function handle(req: Request): Promise<Response> {
  const opt = handleOptions(req);
  if (opt) return opt;
  const url = new URL(req.url);
  const action = url.searchParams.get("action") ?? "status";
  try {
    if (!env("DASH_KEY")) return json({ error: "DASH_KEY 미설정" }, 403);
    const acct = url.searchParams.get("acct") === "jp" ? "jp" : "";
    if (acct && !JP_ACTIONS.includes(action)) return json({ error: "일본 계정은 아직 소재 등록·광고 만들기까지만 돼요 (이 기능은 국내 계정만)" }, 400);
    if (acct && !env("META_AD_ACCOUNT_ID_JP")) return json({ error: "일본 광고 계정이 아직 연결되지 않았어요 (META_AD_ACCOUNT_ID_JP)" }, 400);
    const A = acct ? act(env("META_AD_ACCOUNT_ID_JP")) : ACCOUNT;   // 보관함(이미지·영상)이 올라갈 계정
    const mallQ = `&mall=eq.${acct}`;   // creatives 행은 몰별로 따로 (0025)
    /* 모델 광고는 지금 고른 계정의 것이어야 한다 — 일본 화면에서 국내 모델을 본떠 국내에 광고가 생기는 일(또는 그 반대)을 막는 문. 돈이 나가는 create 앞에서 반드시 지난다 */
    const modelOf = async (adId: string) => {
      const m = await readModel(adId);
      const mid = String(m.account_id ?? "");
      if (mid ? act(mid) !== A : !!acct) throw Object.assign(new Error(`이 모델 광고는 ${acct ? "일본" : "국내"} 계정의 광고가 아니에요 — ${acct ? "일본" : "국내"} 계정의 광고를 모델로 골라 주세요`), { permanent: true });
      return m;
    };
    // 미디어 업로드·조회는 마케터도, 광고 생성(create)·검증은 관리자만
    const me = await getAuth(req); if (!me) return json({ error: "로그인이 필요합니다" }, 401);
    if (me.perms) {   // SSO 사용자: 워크스페이스 세부 권한. 미디어 업로드(image/video_*)는 소재 등록에도 필요하므로 creative 권한으로도 허용
      const media = ["image", "video_start", "video_chunk", "video_finish"].includes(action);
      const need = ({ create: "upload", ad_text: "upload", validate: "upload", diagnose: "upload", verify: "upload", ad_copy: "upload", campaign_copy: "upload", adset_repost: "upload", ad_recreate: "upload", product_merge: "upload", adset_rename: "upload", marker_sync: "upload", creative_add: "creative", creative_save: "creative", creative_del: "delete" } as Record<string, "upload" | "creative" | "delete">)[action];
      if (media && !canAct(me, "upload") && !canAct(me, "creative")) return denyAct("upload");
      if (need && !canAct(me, need)) return denyAct(need);
    } else if (["create", "ad_text", "validate", "diagnose", "verify", "ad_copy", "campaign_copy", "adset_repost", "ad_recreate", "product_merge", "adset_rename", "marker_sync"].includes(action) && me.role !== "admin") return json({ error: "권한이 없습니다 (관리자만)" }, 403);

    if (action === "status") return json({ token_set: !!env("META_WRITE_TOKEN"), pin_set: !!env("WRITE_PIN"), account: A });
    if (action === "model") return json(await modelOf(url.searchParams.get("ad_id") ?? ""));
    if (action === "diagnose") {   // 쓰기 토큰이 페이지·인스타에 접근되는지 (크리에이티브 생성 전제조건)
      const adId = url.searchParams.get("ad_id") ?? "";
      const out: Rec = {};
      try { const r = await graph("me/permissions"); out.permissions = ((r.data ?? []) as Rec[]).filter((x) => x.status === "granted").map((x) => x.permission); } catch (e) { out.permissions = String((e as Error).message); }
      try { const r = await graph("me", { params: { fields: "id,name" } }); out.me = r; } catch (e) { out.me = String((e as Error).message); }
      try { out.app = await graph("app", { params: { fields: "id,name" } }); } catch (e) { out.app = String((e as Error).message); }   // 토큰을 발급한 앱 — 개발 모드면 크리에이티브 생성 거부
      if (adId) {
        const model = await modelOf(adId); const cre = model.creative as Rec;
        try { out.page = await graph(String(cre.page_id), { params: { fields: "id,name" } }); } catch (e) { out.page = String((e as Error).message); }
        try { const r = await graph("me/accounts", { params: { fields: "id,name,tasks", limit: "100" } }); out.pages_assigned = (r.data ?? []) as Rec[]; } catch (e) { out.pages_assigned = String((e as Error).message); }
        if (cre.instagram_user_id) { try { out.instagram = await graph(String(cre.instagram_user_id), { params: { fields: "id,username" } }); } catch (e) { out.instagram = String((e as Error).message); } }
      }
      return json(out);
    }
    if (action === "validate") {
      const model = await modelOf(url.searchParams.get("ad_id") ?? "");
      const media = model.media as Rec | null;
      const out: Rec = {};
      const s = model.summary as Rec;
      try { await createAdset(model, "validate_only", Number(s.daily_budget) || MIN_BUDGET, "PAUSED", true, A); out.adset = "ok"; } catch (e) { out.adset = String((e as Error).message); }
      // 인스타 게시물 광고가 모델이면 복사할 미디어·문구가 없다 — 실제 생성은 우리 파일·문구로 하니 크리에이티브 검증은 건너뛴다 (2026-09-28)
      if (!media) out.creative = "skip";
      else try { await createCreative(model, "validate_only", media, model.text as Rec, true, A); out.creative = "ok"; } catch (e) { out.creative = String((e as Error).message); }
      try {
        await graph(`${A}/ads`, { method: "POST", params: { name: "validate_only", adset_id: String((model.adset as Rec).id), creative: JSON.stringify({ creative_id: (model.creative as Rec).id }), status: "PAUSED", ...VALIDATE } });
        out.ad = "ok";
      } catch (e) { out.ad = String((e as Error).message); }
      return json(out);
    }
    if (action === "creatives_list") {
      const st = url.searchParams.get("status") ?? "registered";
      if (!/^[a-z_]{1,30}$/.test(st)) return json({ error: "status 형식 오류" }, 400);   // PostgREST 필터에 그대로 들어가므로 (2026-10-26 보안 점검)
      const limit = Math.min(500, Number(url.searchParams.get("limit") ?? 200));
      const q = st === "all" ? "" : `&status=eq.${st}`;
      let r = await dbRest(`creatives?select=*${q}${mallQ}&order=created_at.desc&limit=${limit}`);
      if (!r.ok && !acct) r = await dbRest(`creatives?select=*${q}&order=created_at.desc&limit=${limit}`);   // mall 칸(0025)을 아직 안 만든 DB — 국내 목록은 전처럼
      if (!r.ok) return json({ error: `목록 실패: ${await r.text()}` }, 500);
      return json({ rows: await r.json() });
    }
    if (action === "jp_products") {   // 일본몰에 진열·판매 중인 상품 번호 — 소재 등록의 상품 검색을 이 안으로 좁힌다 (상품번호는 국내몰과 같음)
      const key = "upload:jp_products", hit = await cacheGet(key, 30 * 60 * 1000);
      if (hit) return json(hit);
      const token = await getAccessToken(), nos: number[] = [];
      // ponytail: 최대 30페이지(3,000개) 상한 — cafe24-perf products와 같은 방식
      for (let offset = 0; offset < 3000; offset += 100) {
        const page = ((await apiGet(`${API_BASE}/admin/products?shop_no=${JP_SHOP}&display=T&selling=T&fields=product_no&limit=100&offset=${offset}`, token)).products ?? []) as Rec[];
        for (const pr of page) nos.push(Number(pr.product_no));
        if (page.length < 100) break;
      }
      const out = { shop_no: JP_SHOP, nos };
      if (nos.length) await cacheSet(key, out);
      return json(out);
    }
    if (action === "aliases") {
      const r = await dbRest("product_alias?select=core_name,product_no,product_name");
      return json({ rows: r.ok ? await r.json() : [] });
    }
    // 영상 원본 주소 (2026-09-18) — 릴스 프레임 분석용. 로컬 스크립트가 받아서 프레임을 뽑는다. source가 막히면 Meta가 만든 썸네일 여러 장으로 대체
    if (action === "video_src") {
      const id = url.searchParams.get("video_id") ?? "";
      if (!/^\d{5,25}$/.test(id)) return json({ error: "video_id 형식 오류" }, 400);
      let src = "", length = 0, err = "";
      try { const v = await graph(id, { params: { fields: "source,length,created_time" } }); src = String(v.source ?? ""); length = Number(v.length ?? 0); }
      catch (e) { err = String((e as Error).message).slice(0, 200); }
      let thumbs: string[] = [];
      try { const t = await graph(`${id}/thumbnails`, { params: { fields: "uri,is_preferred", limit: "20" } }); thumbs = ((t.data ?? []) as Rec[]).map((x) => String(x.uri ?? "")).filter(Boolean); }
      catch { /* 썸네일 목록 실패는 무해 */ }
      return json({ video_id: id, source: src, length, thumbnails: thumbs, error: err || undefined });
    }
    if (action === "video_status") {
      const id = url.searchParams.get("video_id") ?? "";
      if (!/^\d{5,25}$/.test(id)) return json({ error: "video_id 형식 오류" }, 400);
      const v = await graph(id, { params: { fields: "status" } });
      const st = (v.status ?? {}) as Rec;
      const ready = st.video_status === "ready";
      let thumbnail_url: string | null = null;
      if (ready) {
        const t = await graph(`${id}/thumbnails`, { params: { fields: "uri,is_preferred" } });
        const list = (t.data ?? []) as Rec[];
        thumbnail_url = String((list.find((x) => x.is_preferred) ?? list[0])?.uri ?? "") || null;
      }
      return json({ ready, video_status: st.video_status ?? null, progress: st.processing_progress ?? null, thumbnail_url });
    }

    if (req.method !== "POST") return json({ error: "POST 필요" }, 405);
    // ── 쓰기: JSON 또는 multipart — 둘 다 pin 필수 ──
    const isForm = (req.headers.get("content-type") ?? "").includes("multipart/form-data");
    const form = isForm ? await req.formData() : null;
    const body: Rec = form ? Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === "string")) : await req.json();
    /* 미리보기 주소 새로 받기 (2026-09-28) — 등록 소재에 저장된 이미지 url·영상 thumbnail_url은 Meta CDN 서명 주소라 며칠 뒤 만료된다.
       이미지는 image_hash로 adimages 한 번, 영상은 ?ids= 한 번에 50개씩 thumbnails. 광고 생성과 무관하게 화면 표시용 */
    if (action === "media_urls" && req.method === "POST") {
      const hashes = ((body.hashes ?? []) as unknown[]).map(String).filter((h) => /^[0-9a-f]{16,64}$/.test(h)).slice(0, 200);
      const vids = ((body.video_ids ?? []) as unknown[]).map(String).filter((v) => /^\d{5,25}$/.test(v)).slice(0, 200);
      const images: Record<string, string> = {}, videos: Record<string, string> = {};
      for (let i = 0; i < hashes.length; i += 50) {
        try { const r = await graph(`${A}/adimages`, { params: { hashes: JSON.stringify(hashes.slice(i, i + 50)), fields: "hash,url", limit: "50" } });
          for (const x of (r.data ?? []) as Rec[]) if (x.hash && x.url) images[String(x.hash)] = String(x.url); } catch { /* 일부 실패는 무시 */ }
      }
      for (let i = 0; i < vids.length; i += 50) {
        try { const r = await graph("", { params: { ids: vids.slice(i, i + 50).join(","), fields: "thumbnails{uri,is_preferred}" } }) as Record<string, Rec>;
          for (const [id, v] of Object.entries(r)) { const list = ((((v ?? {}) as Rec).thumbnails ?? {}) as Rec).data as Rec[] | undefined; const t = (list ?? []).find((x) => x.is_preferred) ?? (list ?? [])[0]; if (t?.uri) videos[id] = String(t.uri); } } catch { /* 무시 */ }
      }
      return json({ images, videos });
    }
    const MEDIA_ACTIONS = ["image", "video_start", "video_chunk", "video_finish"];
    const CREATIVE_ACTIONS = ["creative_add", "creative_save", "creative_del"];
    const COPY_ACTIONS = ["ad_copy", "adset_rename", "marker_sync", "ig_media"];   // ig_media = 인스타 게시물 목록 읽기(쓰기 아님)   // 광고 복사·세트 이름 표시 (2026-09-16) — 예산 변경이 아니라 PIN 없이 로그인 역할로
    // 미디어 업로드·소재 기록은 로그인 역할(마케터/관리자)만으로 허용 — 등록 PIN 폐지(2026-09-11 사용자 요청). PIN은 광고 생성(create/verify)에만.
    const dryRepost = (action === "adset_repost" || action === "ad_recreate" || action === "product_merge" || action === "ad_text") && body.validate === true;   // 지난 소재: Meta validate_only로 세트 설정만 검사 — 아무것도 안 만들어서 PIN 없이 (2026-10-27)
    if (!CREATIVE_ACTIONS.includes(action) && !MEDIA_ACTIONS.includes(action) && !COPY_ACTIONS.includes(action) && action !== "media_urls" && !dryRepost) {   // media_urls = 미리보기 주소 읽기(쓰기 아님) — PIN 없이
      const pinErr = await checkPin(body.pin);
      if (pinErr) return json({ error: pinErr }, 403);
    }

    /* ═══ 광고 복사 (2026-09-16 사용자 요청) — 고른 광고의 소재를 다른 캠페인/광고세트에 같은 이름으로 새 광고로. 항상 꺼진 상태로 만들고,
       같은 세트에 같은 소재가 이미 있으면 건너뛰고 알려준다 ═══ */
    /* 인스타 게시물 목록 (2026-10-18) — 기존 게시물로 광고 만들기용. 페이지에 연결된 인스타 비즈니스 계정의 최근 게시물 */
    if (action === "ig_media") {
      let ig = url.searchParams.get("ig_user_id") ?? "";
      if (ig && !/^\d{5,25}$/.test(ig)) return json({ error: "ig_user_id 형식 오류" }, 400);   // 숫자 id만 — Graph 경로에 그대로 들어가므로 (2026-10-26 보안 점검)
      const out: Rec = {};
      if (!ig) {
        const pages = await graph("me/accounts", { params: { fields: "id,name,instagram_business_account", limit: "50" } });
        const pg = ((pages.data ?? []) as Rec[]).find((x) => x.instagram_business_account);
        ig = String(((pg?.instagram_business_account ?? {}) as Rec).id ?? "");
        out.page = pg ? { id: pg.id, name: pg.name } : null;
      }
      if (!ig) return json({ error: "페이지에 연결된 인스타 계정을 찾지 못했어요", ...out }, 400);
      out.ig_user_id = ig;
      try {
        const r = await graph(`${ig}/media`, { params: { fields: "id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp", limit: String(Math.min(100, Number(url.searchParams.get("limit") ?? 50))) } });
        out.rows = ((r.data ?? []) as Rec[]).map((m) => ({ id: String(m.id), caption: String(m.caption ?? "").slice(0, 200), type: String(m.media_type ?? ""), product: String(m.media_product_type ?? ""), thumb: String(m.thumbnail_url ?? m.media_url ?? ""), permalink: String(m.permalink ?? ""), at: String(m.timestamp ?? "") }));
      } catch (e) { out.error = String((e as Error).message); }
      return json(out);
    }
    if (action === "ad_copy") {
      const adsetId = String(body.adset_id ?? "");
      if (!/^\d{5,25}$/.test(adsetId)) return json({ error: "복사할 광고세트를 골라주세요" }, 400);
      const ids = (body.ads ?? []) as unknown[];
      if (!Array.isArray(ids) || !ids.length || ids.length > 50) return json({ error: "광고를 1~50개 선택하세요" }, 400);
      const exist = await graph(`${adsetId}/ads`, { params: { fields: "name,creative{id},effective_status", limit: "200" } });
      const have = new Map<string, string>();   // creative_id → 이미 있는 광고 이름
      for (const a of ((exist.data ?? []) as Rec[])) {
        const cid = String((a.creative as Rec)?.id ?? ""); if (cid) have.set(cid, String(a.name ?? ""));
      }
      const created: Rec[] = [], skipped: Rec[] = [], failed: Rec[] = [];
      for (const raw of ids) {
        const id = String(raw);
        if (!/^\d{5,25}$/.test(id)) { failed.push({ id, error: "광고 id 형식 오류" }); continue; }
        try {
          const src = await graph(id, { params: { fields: "name,creative{id}" } });
          const cid = String((src.creative as Rec)?.id ?? "");
          const name = String(src.name ?? "").normalize("NFC").slice(0, 200);
          if (!cid) throw new Error("이 광고의 소재를 찾지 못했어요");
          if (have.has(cid)) { skipped.push({ id, name, existing: have.get(cid) }); continue; }
          const ad = await graph(`${ACCOUNT}/ads`, { method: "POST", params: { name, adset_id: adsetId, creative: JSON.stringify({ creative_id: cid }), status: "PAUSED" } });
          have.set(cid, name);
          created.push({ id, name, new_id: String(ad.id) });
        } catch (e) { failed.push({ id, error: String((e as Error).message).slice(0, 200) }); }
      }
      if (created.length) await clearMetaCaches();
      return json({ created, skipped, failed });
    }
    /* 상품 CBO 캠페인 만들기 (2026-10-16 사용자 요청) — 고른 캠페인의 설정(목표·입찰·타겟·노출 위치·전환 이벤트)을 본떠 새 CBO 캠페인 + 세트 1개를 만들고,
       고른 광고들을 같은 소재로 복사해 넣는다. 캠페인·세트는 꺼진 상태, 광고는 켜진 상태(세트를 켜면 바로 게재). 이름 = 상품CBO_상품명_생성날짜. 예산이 걸리는 생성이라 PIN */
    if (action === "campaign_copy") {
      const modelId = String(body.model_campaign_id ?? "");
      if (!/^\d{5,25}$/.test(modelId)) return json({ error: "본뜰 캠페인을 골라주세요" }, 400);
      const kindAll = body.kind === "all";   // 종합 CBO (2026-10-26): 이름 종합CBO_날짜, 상품명 불필요
      const product = String(body.product ?? "").normalize("NFC").replace(/[_/\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
      if (!kindAll && !product) return json({ error: "상품명이 필요합니다" }, 400);
      const budget = Math.round(Number(body.daily_budget ?? 0));
      if (budget < MIN_BUDGET || budget > 3_000_000) return json({ error: `캠페인 일예산은 ${MIN_BUDGET.toLocaleString()}~3,000,000원 사이여야 합니다` }, 400);
      const ids = (body.ads ?? []) as unknown[];
      if (!Array.isArray(ids) || !ids.length || ids.length > 50) return json({ error: "광고를 1~50개 선택하세요" }, 400);
      const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "2-digit", month: "2-digit", day: "2-digit" }).format(new Date()).replace(/-/g, "");
      const name = kindAll ? `종합CBO_${ymd}` : `상품CBO_${product}_${ymd}`;
      const mc = await graph(modelId, { params: { fields: "name,objective,buying_type,bid_strategy,special_ad_categories,daily_budget,lifetime_budget" } });
      const setsR = await graph(`${modelId}/adsets`, { params: { fields: ADSET_FIELDS + ",effective_status", limit: "50" } });
      const sets = (setsR.data ?? []) as Rec[];
      const src = sets.find((x) => String(x.effective_status ?? "") === "ACTIVE") ?? sets[0];
      if (!src) return json({ error: "본뜰 캠페인에 광고세트가 없어요" }, 400);
      const bidStrategy = String(mc.bid_strategy ?? src.bid_strategy ?? "LOWEST_COST_WITHOUT_CAP");
      const cp: Record<string, string> = {
        name, objective: String(mc.objective ?? "OUTCOME_SALES"), buying_type: String(mc.buying_type ?? "AUCTION"),
        bid_strategy: bidStrategy, daily_budget: String(budget), status: "PAUSED",
        special_ad_categories: JSON.stringify(Array.isArray(mc.special_ad_categories) ? mc.special_ad_categories : []),
      };
      const camp = await graph(`${ACCOUNT}/campaigns`, { method: "POST", params: cp });
      const campaign_id = String(camp.id);
      const adsetSrc: Rec = { ...src, campaign_id, bid_strategy: bidStrategy };   // CBO는 입찰 방식이 캠페인에 있다 — 세트는 캠페인과 같은 값만
      const adset_id = await createAdset({ adset: adsetSrc, cbo: true }, name, 0, "PAUSED");
      const created: Rec[] = [], failed: Rec[] = []; const have = new Set<string>();
      for (const raw of ids) {
        const id = String(raw);
        try {
          const a = await graph(id, { params: { fields: "name,creative{id}" } });
          const cid = String((a.creative as Rec)?.id ?? ""); if (!cid) throw new Error("이 광고의 소재를 찾지 못했어요");
          const adName = String(a.name ?? "").normalize("NFC").slice(0, 200);
          if (have.has(cid)) { failed.push({ id, name: adName, error: "같은 소재가 이미 들어갔어요" }); continue; }
          const ad = await graph(`${ACCOUNT}/ads`, { method: "POST", params: { name: adName, adset_id, creative: JSON.stringify({ creative_id: cid }), status: "ACTIVE" } });
          have.add(cid); created.push({ id, name: adName, new_id: String(ad.id) });
        } catch (e) { failed.push({ id, error: String((e as Error).message).slice(0, 200) }); }
      }
      await clearMetaCaches();
      return json({ campaign_id, adset_id, name, created, failed });
    }
    /* 지난 소재 다시 테스트 (2026-10-27 사용자 요청) — 고른 지난 광고마다: 그 광고가 돌던 세트의 타겟 + 고른 캠페인 지금 세트의 입찰·최적화·전환 이벤트로 새 세트 1개 +
       같은 소재로 광고 1개. 이름은 화면이 끌올 규칙으로 지어 보낸다. 세트·광고 모두 켜진 상태(사용자 지정) — 바로 돈이 나가므로 PIN */
    /* 카탈로그 뺀 새 소재로 광고 다시 만들기 (2026-10-28 사용자 요청) — 끌올 소재 중 카탈로그 상품 세트가 붙은 것은 카탈로그 없는 캠페인에서
       "product_catalog_id를 캠페인에 설정하거나 광고에서 제품 세트를 삭제" 오류로 거부됨. 원본 소재의 사진·영상·문구·강화옵션은 그대로 두고
       제품 세트만 뺀 새 소재를 만들어, 이미 만들어 둔(빈) 세트에 광고로 넣고 세트를 켠다. validate:true면 아무것도 안 만들고 검사만(PIN 없이)
       swap:true 항목 = 그 광고 자신의 소재를 새로 만들어 같은 광고에 갈아 끼움 (2026-10-28: 링크 제목에 '카페24'가 박힌 광고 — 제목은 빈칸 유지).
       만들기 전에 Meta가 링크 페이지를 다시 읽게 해서(scrape) 막힘 화면 제목('카페24'·'429')이면 만들지 않는다 */
    if (action === "ad_recreate") {
      const items = (body.items ?? []) as { src_ad_id?: unknown; adset_id?: unknown; swap?: unknown; link?: unknown }[];
      if (!Array.isArray(items) || !items.length || items.length > 5) return json({ error: "1~5개씩 보내세요" }, 400);
      const CRE_FIELDS = "id,title,call_to_action,source_instagram_media_id,name,object_story_spec,asset_feed_spec,degrees_of_freedom_spec,url_tags,contextual_multi_ads,product_set_id,object_type";
      const created: Rec[] = [], failed: Rec[] = [];
      for (const it of items) {
        const srcId = String(it.src_ad_id ?? ""), adsetId = String(it.adset_id ?? "");
        const swap = it.swap === true;
        if (!/^\d{5,25}$/.test(srcId) || (!swap && !/^\d{5,25}$/.test(adsetId))) { failed.push({ src_ad_id: srcId, error: "항목 오류" }); continue; }
        try {
          const src = await graph(srcId, { params: { fields: `name,created_time,updated_time,creative{${CRE_FIELDS}}` } });
          let name = String(src.name ?? "").normalize("NFC"), set: Rec = {};
          if (!swap) {
            set = await graph(adsetId, { params: { fields: "name,ads.limit(1){id},destination_type,promoted_object,optimization_goal,billing_event" } });
            name = String(set.name ?? "").normalize("NFC");
            if (body.validate !== true && ((set.ads as Rec)?.data as Rec[] ?? []).length) { failed.push({ src_ad_id: srcId, name, error: "이미 광고가 있는 세트 — 건너뜀" }); continue; }
          }
          const cre = (src.creative ?? {}) as Rec;
          /* 인스타 게시물 광고의 버튼 링크 바꾸기 (2026-11-01: 모델 광고 링크가 그대로 들어가 모카 브이 니트 광고가 런던 코트로 랜딩) — 같은 게시물·새 링크로 소재를 만들어 갈아 끼움 */
          if (swap && cre.source_instagram_media_id) {
            const link = String((it as Rec).link ?? "");
            if (!/^https:\/\/(www\.)?danarobe\.com\//.test(link)) { failed.push({ src_ad_id: srcId, name, error: "인스타 게시물 광고는 새 링크(https://danarobe.com/…)가 필요해요" }); continue; }
            const cta = String(((cre.call_to_action as Rec)?.type) ?? "LEARN_MORE");
            if (body.validate === true) { created.push({ src_ad_id: srcId, name, validated: true, old_link: ((cre.call_to_action as Rec)?.value as Rec)?.link ?? null, link }); continue; }
            const model = await readModel(srcId);
            const nid = await createCreative(model, `${name} #${Date.now().toString(36)}`, { type: "ig_post", media_id: String(cre.source_instagram_media_id) }, { link, cta });
            await graph(srcId, { method: "POST", params: { creative: JSON.stringify({ creative_id: nid }) } });
            created.push({ src_ad_id: srcId, name, link, new_creative_id: nid }); continue;
          }
          const oss = JSON.parse(JSON.stringify(cre.object_story_spec ?? {})) as Rec;
          const removed: string[] = [];
          for (const k of ["link_data", "video_data"]) {   // 상품 세트를 가리키는 키만 뺀다
            const d = oss[k] as Rec | undefined; if (!d) continue;
            for (const x of ["retailer_item_ids", "product_set_id", "multi_share_end_card", "multi_share_optimized", "child_attachments"]) if (d[x] !== undefined) { removed.push(`${k}.${x}`); delete d[x]; }
          }
          if (oss.template_data) { removed.push("template_data"); delete oss.template_data; }
          for (const k of ["link_data", "video_data"]) {   // 읽어 온 버튼엔 링크가 빠져 있다 — 그대로 보내면 Meta가 WhatsApp 버튼으로 보고 거부(실측)
            const d = oss[k] as Rec | undefined, cta = d?.call_to_action as Rec | undefined, link = d?.link ?? (cta?.value as Rec)?.link;
            if (cta && !(cta.value as Rec)?.link && link) cta.value = { ...((cta.value ?? {}) as Rec), link };
          }
          const vd = oss.video_data as Rec | undefined;   // 읽어 오면 썸네일이 image_url·image_hash 둘 다 온다 — 하나만 보내야 생성됨
          if (vd?.image_hash && vd.image_url) delete vd.image_url;
          const link = String((oss.link_data as Rec)?.link ?? (((vd?.call_to_action as Rec)?.value as Rec)?.link) ?? "");
          let og = "";
          if (link) { try { og = String((await graph("", { method: "POST", params: { id: link, scrape: "true" } })).title ?? ""); } catch { /* 못 읽으면 그대로 진행 */ } }
          if (/카페24|cafe24|Too Many|^\d{3} /i.test(og)) { failed.push({ src_ad_id: srcId, name, error: `Meta가 페이지를 다시 읽어도 제목이 '${og}' — 잠시 뒤 다시 시도하세요` }); continue; }
          // swap: 내용이 같으면 Meta가 기존 소재 id를 그대로 돌려준다(2026-10-28 실측 — 제목 '카페24'도 그대로) → 내부용 소재 이름만 달리해 새로 만들게 함
          const p: Record<string, string> = { name: swap ? `${name} #${Date.now().toString(36)}` : name, object_story_spec: JSON.stringify(oss) };
          if (cre.asset_feed_spec) p.asset_feed_spec = JSON.stringify(cre.asset_feed_spec);
          if (cre.degrees_of_freedom_spec) {
            const dof = JSON.parse(JSON.stringify(cre.degrees_of_freedom_spec)) as Rec;
            const feats = (dof.creative_features_spec ?? {}) as Rec;
            for (const k of Object.keys(feats)) if (/^standard_enhancements|^advantage_plus_creative$|product_extension|catalog|carousel/.test(k)) { removed.push(`dof.${k}`); delete feats[k]; }
            p.degrees_of_freedom_spec = JSON.stringify(dof);
          }
          if (cre.product_set_id) removed.push("product_set_id");
          if (cre.url_tags) p.url_tags = String(cre.url_tags);
          p.contextual_multi_ads = JSON.stringify(cre.contextual_multi_ads ?? { enroll_status: "OPT_OUT" });
          if (body.validate === true) {
            try { await graph(`${ACCOUNT}/adcreatives`, { method: "POST", params: { ...p, ...VALIDATE } }); }   // 소재만 검사 — 광고에 소재를 바로 넣어 검사하면 Meta가 엉뚱한 WhatsApp 오류를 냄(실측)
            catch (e) { failed.push({ src_ad_id: srcId, name, error: String((e as Error).message).slice(0, 300), removed, spec: p, set, cta: cre.call_to_action ?? null, ig_media: cre.source_instagram_media_id ?? null }); continue; }   // 검사 때는 무엇을 보냈는지 같이
            created.push({ src_ad_id: srcId, name, og, cur: { creative_id: cre.id, title: cre.title, headline: ((cre.object_story_spec as Rec)?.link_data as Rec)?.name ?? ((cre.object_story_spec as Rec)?.video_data as Rec)?.title ?? null, ad_created: src.created_time, ad_updated: src.updated_time }, removed, validated: true, dof: Object.entries((((cre.degrees_of_freedom_spec ?? {}) as Rec).creative_features_spec ?? {}) as Record<string, Rec>).filter(([, v]) => v?.enroll_status === "OPT_IN").map(([k]) => k), link: (oss.link_data as Rec)?.link ?? ((cre.call_to_action as Rec)?.value as Rec)?.link ?? null });   // 켜진 자동 기능만
            continue;
          }
          const cr = await graph(`${ACCOUNT}/adcreatives`, { method: "POST", params: p });
          if (swap) {
            if (String(cr.id) === String(cre.id)) { failed.push({ src_ad_id: srcId, name, error: "Meta가 똑같은 기존 소재를 돌려줬어요 — 교체 안 됨" }); continue; }
            const t = String((await graph(String(cr.id), { params: { fields: "title" } })).title ?? "");
            if (/카페24|cafe24|Too Many/i.test(t)) { failed.push({ src_ad_id: srcId, name, error: `새 소재도 제목이 '${t}' — 교체 안 함` }); continue; }
            await graph(srcId, { method: "POST", params: { creative: JSON.stringify({ creative_id: String(cr.id) }) } });
            created.push({ src_ad_id: srcId, name, og, title: t, new_creative_id: String(cr.id) }); continue;
          }
          const ad = await graph(`${ACCOUNT}/ads`, { method: "POST", params: { name, adset_id: adsetId, creative: JSON.stringify({ creative_id: String(cr.id) }), status: "ACTIVE" } });
          await graph(adsetId, { method: "POST", params: { status: "ACTIVE" } });   // 옮긴 다른 세트와 같게 켬 — 캠페인이 꺼져 있으면 지출 없음
          created.push({ src_ad_id: srcId, name, adset_id: adsetId, new_ad_id: String(ad.id), removed });
        } catch (e) { failed.push({ src_ad_id: srcId, error: maskTok(String((e as Error).message)).slice(0, 300) }); }
      }
      if (created.length && body.validate !== true) await clearMetaCaches();
      return json({ created, failed, ...(body.validate === true ? { validate_only: true } : {}) });
    }
    /* 1상품 1세트 묶기 (2026-10-31 사용자 요청) — 파일마다 세트 1개로 올라간 같은 상품 소재들을 새 세트 1개에 모은다.
       새 세트 = 첫 광고가 있던 세트의 설정(타겟·입찰·전환) 그대로 + 지정 예산, 꺼진 상태로. 광고는 같은 소재로 켜진 채(세트를 켜면 바로 게재).
       원래 세트·광고는 그대로 둔다. 등록 기록(creatives)의 광고·세트 id는 새 것으로 바꿔 체크보드·작업 내역이 새 광고를 가리키게. validate:true면 세트만 검사(PIN 없이) */
    if (action === "product_merge") {
      const name = String(body.name ?? "").normalize("NFC").trim().slice(0, 200);
      const budget = Math.round(Number(body.budget ?? 0));
      const ids = ((body.ad_ids ?? []) as unknown[]).map(String);
      if (!name) return json({ error: "세트 이름 필요" }, 400);
      if (budget < MIN_BUDGET || budget > MAX_BUDGET) return json({ error: `일예산은 ${MIN_BUDGET.toLocaleString()}~${MAX_BUDGET.toLocaleString()}원 사이여야 합니다` }, 400);
      if (!ids.length || ids.length > 30 || ids.some((x) => !/^\d{5,25}$/.test(x))) return json({ error: "광고 id 1~30개" }, 400);
      const first = await graph(ids[0], { params: { fields: "adset_id" } });
      const src = await graph(String(first.adset_id), { params: { fields: ADSET_FIELDS } });
      const camp = await graph(String(src.campaign_id), { params: { fields: "daily_budget,lifetime_budget" } });
      if (Number(camp.daily_budget ?? 0) > 0 || Number(camp.lifetime_budget ?? 0) > 0) return json({ error: "CBO 캠페인은 세트 예산을 따로 못 정해요" }, 400);
      const dup = await graph(`${src.campaign_id}/adsets`, { params: { fields: "id", limit: "1", filtering: JSON.stringify([{ field: "name", operator: "EQUAL", value: name }, { field: "effective_status", operator: "NOT_IN", value: ["DELETED", "ARCHIVED"] }]) } });
      if (((dup.data ?? []) as Rec[]).length) return json({ error: `같은 이름 세트가 이미 있어요 — 건너뜀 (${name})`, exists: true }, 409);   // 다시 실행해도 중복 세트 안 생기게
      if (body.validate === true) { await createAdset({ adset: src, cbo: false }, name, budget, "PAUSED", true); return json({ validate_only: true, name, campaign_id: src.campaign_id }); }
      const adset_id = await createAdset({ adset: src, cbo: false }, name, budget, "PAUSED");
      const created: Rec[] = [], failed: Rec[] = [];
      for (const id of ids) {
        try {
          const a = await graph(id, { params: { fields: "name,creative{id}" } });
          const cid = String((a.creative as Rec)?.id ?? ""); if (!cid) throw new Error("이 광고의 소재를 찾지 못했어요");
          const adName = String(a.name ?? "").normalize("NFC").slice(0, 200);
          const ad = await graph(`${ACCOUNT}/ads`, { method: "POST", params: { name: adName, adset_id, creative: JSON.stringify({ creative_id: cid }), status: "ACTIVE" } });
          created.push({ id, name: adName, new_id: String(ad.id) });
          await dbRest(`creatives?ad_id=eq.${id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ad_id: String(ad.id), adset_id }) }).catch(() => {});
        } catch (e) { failed.push({ id, error: maskTok(String((e as Error).message)).slice(0, 300) }); }
      }
      await clearMetaCaches();
      return json({ adset_id, name, created, failed });
    }
    if (action === "adset_repost") {
      const campId = String(body.campaign_id ?? "");
      if (!/^\d{5,25}$/.test(campId)) return json({ error: "캠페인을 골라주세요" }, 400);
      const items = (body.items ?? []) as { ad_id?: unknown; name?: unknown }[];
      if (!Array.isArray(items) || !items.length || items.length > 20) return json({ error: "소재를 1~20개 고르세요" }, 400);
      const tc = await graph(campId, { params: { fields: "name,daily_budget,lifetime_budget,bid_strategy" } });
      const cbo = Number(tc.daily_budget ?? 0) > 0 || Number(tc.lifetime_budget ?? 0) > 0;
      const budget = Math.round(Number(body.daily_budget ?? 0));
      if (!cbo && (budget < MIN_BUDGET || budget > MAX_BUDGET)) return json({ error: `세트 일예산은 ${MIN_BUDGET.toLocaleString()}~${MAX_BUDGET.toLocaleString()}원 사이여야 합니다` }, 400);
      /* 입찰·최적화·전환 이벤트는 넣을 캠페인의 지금 세트를 따르고, 타겟만 옛 세트에서 (2026-10-27 validate 실측: 옛 CBO 세트의 입찰 상한 설정·
         어드밴티지 타겟 플래그 없음으로 절반이 거절됨) */
      const ms = ((await graph(`${campId}/adsets`, { params: { fields: ADSET_FIELDS + ",effective_status", limit: "50" } })).data ?? []) as Rec[];
      const model = ms.find((x) => String(x.effective_status ?? "") === "ACTIVE") ?? ms[0] ?? null;
      const created: Rec[] = [], failed: Rec[] = [];
      for (const it of items) {
        const adId = String(it.ad_id ?? ""), name = String(it.name ?? "").normalize("NFC").trim().slice(0, 200);
        if (!/^\d{5,25}$/.test(adId) || !name) { failed.push({ ad_id: adId, error: "항목 오류" }); continue; }
        try {
          const src = await graph(adId, { params: { fields: "adset_id,creative{id}" } });
          const cid = String((src.creative as Rec)?.id ?? ""); if (!cid) throw new Error("이 광고의 소재를 찾지 못했어요");
          const old = await graph(String(src.adset_id), { params: { fields: ADSET_FIELDS } });
          const a: Rec = model ? { ...model, targeting: old.targeting, campaign_id: campId } : { ...old, campaign_id: campId };
          const tg = { ...((a.targeting ?? {}) as Rec) }, ta = (tg.targeting_automation ?? {}) as Rec;
          if (ta.advantage_audience === undefined) tg.targeting_automation = { ...ta, advantage_audience: 0 };   // 옛 세트엔 이 값이 없다 — 예전처럼 끈 상태로 명시해야 생성됨
          a.targeting = tg;
          if (cbo) { a.bid_strategy = tc.bid_strategy ?? a.bid_strategy; if (!/CAP|BID/.test(String(a.bid_strategy ?? ""))) delete a.bid_amount; }   // CBO는 입찰 방식이 캠페인에 — 세트는 같은 값만
          if (dryRepost) { await createAdset({ adset: a, cbo }, name, budget, "ACTIVE", true); created.push({ ad_id: adId, name, validated: true }); continue; }
          const adset_id = await createAdset({ adset: a, cbo }, name, budget, "ACTIVE");
          try {
            const ad = await graph(`${ACCOUNT}/ads`, { method: "POST", params: { name, adset_id, creative: JSON.stringify({ creative_id: cid }), status: "ACTIVE" } });
            created.push({ ad_id: adId, name, adset_id, new_ad_id: String(ad.id) });
          } catch (e) {   // 광고를 못 만들면 빈 세트가 켜진 채 남지 않게 끈다
            await graph(adset_id, { method: "POST", params: { status: "PAUSED" } }).catch(() => {});
            throw new Error("세트는 만들었지만 광고 생성 실패(세트 꺼둠): " + (e as Error).message);
          }
        } catch (e) { failed.push({ ad_id: adId, name, error: maskTok(String((e as Error).message)).slice(0, 300) }); }
      }
      if (created.length && !dryRepost) await clearMetaCaches();
      return json({ campaign: String(tc.name ?? ""), cbo, created, failed, ...(dryRepost ? { validate_only: true } : {}) });
    }
    /* 표시 정리 (2026-09-16) — 세트 이름의 " [→캠페인명]" 표시를 점검해서, 그 캠페인의 복사본이 꺼져 있거나 사라졌으면 표시를 뗀다.
       복사 직후(48시간 안)에 아직 켜지 않은 것은 남겨 둔다 — 복사본은 항상 꺼진 상태로 만들기 때문 */
    if (action === "marker_sync") {
      const MARK = /\s*\[→([^\]]+)\]/g;
      const marked = await graph(`${ACCOUNT}/adsets`, { params: { fields: "id,name", limit: "200",
        filtering: JSON.stringify([{ field: "name", operator: "CONTAIN", value: "[→" }]) } });
      const sets = ((marked.data ?? []) as Rec[]).map((a) => ({ id: String(a.id), name: String(a.name ?? "").normalize("NFC") }));
      if (!sets.length) return json({ checked: 0, cleared: 0 });
      const camps = await graph(`${ACCOUNT}/campaigns`, { params: { fields: "id,name", limit: "300" } });
      const campByName = new Map(((camps.data ?? []) as Rec[]).map((c) => [String(c.name ?? "").normalize("NFC").trim(), String(c.id)]));
      const adsOf = new Map<string, Rec[]>();   // 캠페인/세트 id → 광고 목록 (한 번만 조회)
      const listAds = async (id: string) => {
        if (!adsOf.has(id)) {
          const r = await graph(`${id}/ads`, { params: { fields: "name,effective_status,created_time", limit: "300" } }).catch(() => ({ data: [] }));
          adsOf.set(id, ((r.data ?? []) as Rec[]));
        }
        return adsOf.get(id)!;
      };
      const base = (n: string) => n.replace(MARK, "").trim();
      const fresh = Date.now() - 48 * 3600_000;
      let cleared = 0; const changed: Rec[] = [];
      for (const s of sets) {
        const marks = [...s.name.matchAll(MARK)].map((m) => m[1].trim());
        if (!marks.length) continue;
        const own = new Set((await listAds(s.id)).map((a) => base(String(a.name ?? "").normalize("NFC"))));
        const keep: string[] = [];
        for (const cn of marks) {
          const cid = campByName.get(cn);
          if (!cid) continue;   // 캠페인이 없어졌으면 표시도 뗀다
          const copies = (await listAds(cid)).filter((a) => own.has(base(String(a.name ?? "").normalize("NFC"))));
          const alive = copies.some((a) => String(a.effective_status ?? "") === "ACTIVE") ||
            copies.some((a) => new Date(String(a.created_time ?? "")).getTime() > fresh);   // 복사 직후(아직 켜기 전)
          if (alive) keep.push(cn);
        }
        if (keep.length === marks.length) continue;
        const name = base(s.name) + keep.map((c) => ` [→${c}]`).join("");
        try { await graph(s.id, { method: "POST", params: { name } }); cleared++; changed.push({ id: s.id, name }); } catch { /* 무시 */ }
      }
      if (cleared) await clearMetaCaches();
      return json({ checked: sets.length, cleared, changed });
    }
    /* 광고세트 이름 바꾸기 — 복사한 소재의 원본 세트에 "어느 캠페인에 들어갔는지" 표시를 붙이고 떼는 용도 (PIN 없음) */
    if (action === "adset_rename") {
      const items = (body.items ?? []) as { id?: unknown; name?: unknown }[];
      if (!Array.isArray(items) || !items.length || items.length > 100) return json({ error: "items 1~100개" }, 400);
      let ok = 0; const failed: Rec[] = [];
      for (const it of items) {
        const id = String(it.id ?? ""), name = String(it.name ?? "").normalize("NFC").trim().slice(0, 400);
        if (!/^\d{5,25}$/.test(id) || !name) { failed.push({ id, error: "항목 오류" }); continue; }
        try { await graph(id, { method: "POST", params: { name } }); ok++; }
        catch (e) { failed.push({ id, error: String((e as Error).message).slice(0, 200) }); }
      }
      if (ok) await clearMetaCaches();
      return json({ ok, failed });
    }
    if (action === "creative_add") {
      const media = (body.media ?? {}) as Rec;
      if (!(media.type === "video" ? media.video_id : media.image_hash)) return json({ error: "미디어 정보 부족" }, 400);
      const row = {
        created_by: /^[0-9a-f-]{36}$/i.test(me.id) ? me.id : null, created_by_email: me.email, created_by_name: me.name || null,   // UUID가 아닌 로그인 id(접근키·dnrb:… 계정)는 이메일만 기록
        file_name: String(body.file_name ?? "").normalize("NFC").slice(0, 200), kind: media.type === "video" ? "video" : "image",
        core_name: body.core_name ? String(body.core_name).normalize("NFC").slice(0, 200) : null,
        product_no: body.product_no ? Number(body.product_no) : null, product_name: body.product_name ? String(body.product_name).normalize("NFC").slice(0, 300) : null,
        url: body.url ? String(body.url).slice(0, 1000) : null, text: body.text ?? null, media,
        maker: makerKey(body.maker),   // 만든 사람 (2026-09-20) — 등록 화면에서 고른 값
        ...(acct ? { mall: acct } : {}),   // 국내는 칸 기본값('') 그대로
      };
      if (!row.file_name) return json({ error: "file_name 필요" }, 400);
      const r = await dbRest("creatives", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
      if (!r.ok) return json({ error: `저장 실패: ${await r.text()}` }, 500);
      if (row.core_name && row.product_no) {   // 이 상품명은 이 상품 — 다음 매칭 기본값
        await dbRest("product_alias?on_conflict=core_name", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify({ core_name: row.core_name, product_no: row.product_no, product_name: row.product_name, updated_at: new Date().toISOString() }) }).catch(() => {});
      }
      return json({ row: (await r.json())[0] });
    }
    if (action === "creative_save") {
      const id = String(body.id ?? ""); if (!/^[0-9a-f-]{36}$/.test(id)) return json({ error: "id 필요" }, 400);
      const patch: Rec = {};
      for (const k of ["product_no", "product_name", "url", "text", "file_name", "core_name", "regen"]) if (k in body) patch[k] = typeof body[k] === "string" ? String(body[k]).normalize("NFC") : body[k];
      if (patch.text && typeof (patch.text as Rec).message === "string") patch.text = { ...(patch.text as Rec), message: stripLeadNotes(String((patch.text as Rec).message)) };   // AI 안내 문단 제거
      if ("maker" in body) patch.maker = makerKey(body.maker);   // 만든 사람 고치기 (올린 사람 ≠ 만든 사람일 때)
      const r = await dbRest(`creatives?id=eq.${id}${acct ? mallQ : ""}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) });
      if (!r.ok) return json({ error: `수정 실패: ${await r.text()}` }, 500);
      const row = (await r.json())[0];
      if (row?.core_name && row?.product_no) {
        await dbRest("product_alias?on_conflict=core_name", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify({ core_name: row.core_name, product_no: row.product_no, product_name: row.product_name, updated_at: new Date().toISOString() }) }).catch(() => {});
      }
      // 문구를 고치고 저장하면 같은 상품의 대기 소재 전부 + 상품 고정본(product_copy)도 같은 문구로 (2026-09-11 사용자 요청)
      let applied = 0;
      const t = (body.text ?? null) as Rec | null;
      if (body.apply_product && row?.product_no && t && String(t.message ?? "").trim()) {
        const others = await dbRest(`creatives?product_no=eq.${row.product_no}&status=eq.registered&id=neq.${id}${mallQ}&select=id,url,text`);   // 같은 몰의 소재에만 — 일본어 문구가 국내 소재로(또는 반대로) 번지지 않게
        for (const o of (others.ok ? await others.json() : []) as Rec[]) {
          if ((o.text as Rec | null)?.style === "test") continue;   // '테스트' 문구 소재는 상품 문구를 고쳐도 그대로 (2026-11-26)
          const pr = await dbRest(`creatives?id=eq.${o.id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ text: { ...t, link: o.url || t.link }, regen: false }) });
          if (pr.ok) applied++;
        }
        if (!acct) await dbRest("product_copy?on_conflict=product_no", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },   // 상품 고정 문구는 국내(한국어) 것 — 일본 문구는 소재에만
          body: JSON.stringify({ product_no: row.product_no, product_name: row.product_name, text: { message: t.message, title: t.title ?? "", description: t.description ?? "", cta: t.cta ?? "LEARN_MORE" }, source: "manual", updated_at: new Date().toISOString(), updated_by: me.email }) }).catch(() => {});
      }
      return json({ row, applied });
    }
    if (action === "creative_del") {
      const id = String(body.id ?? ""); if (!/^[0-9a-f-]{36}$/.test(id)) return json({ error: "id 필요" }, 400);
      const r = await dbRest(`creatives?id=eq.${id}&status=eq.registered${acct ? mallQ : ""}`, { method: "DELETE", headers: { Prefer: "return=representation" } });
      if (!r.ok) return json({ error: `삭제 실패: ${await r.text()}` }, 500);
      return json({ ok: true, deleted: (await r.json()).length });
    }

    if (action === "verify") return json({ ok: true });

    if (action === "image") {
      const file = form?.get("file");
      if (!(file instanceof File)) return json({ error: "file 필요" }, 400);
      const fd = new FormData(); fd.append("filename", file, file.name);
      const r = await graph(`${A}/adimages`, { form: fd });
      const images = (r.images ?? {}) as Record<string, Rec>;
      const first = Object.values(images)[0];
      if (!first?.hash) return json({ error: "이미지 해시를 받지 못했습니다" }, 500);
      return json({ image_hash: first.hash, url: first.url ?? null });
    }
    if (action === "video_start") {
      const size = Number(body.file_size ?? 0);
      if (!size) return json({ error: "file_size 필요" }, 400);
      const r = await graph(`${A}/advideos`, { method: "POST", params: { upload_phase: "start", file_size: String(size) } });
      return json({ video_id: r.video_id, session_id: r.upload_session_id, start_offset: Number(r.start_offset), end_offset: Number(r.end_offset) });
    }
    if (action === "video_chunk") {
      const chunk = form?.get("chunk");
      if (!(chunk instanceof File)) return json({ error: "chunk 필요" }, 400);
      const fd = new FormData();
      fd.append("upload_phase", "transfer"); fd.append("upload_session_id", String(body.session_id)); fd.append("start_offset", String(body.start_offset));
      fd.append("video_file_chunk", chunk, "chunk");
      const r = await graph(`${A}/advideos`, { form: fd });
      return json({ start_offset: Number(r.start_offset), end_offset: Number(r.end_offset) });
    }
    if (action === "video_finish") {
      const r = await graph(`${A}/advideos`, { method: "POST", params: { upload_phase: "finish", upload_session_id: String(body.session_id), title: String(body.title ?? "") } });
      return json({ ok: r.success !== false });
    }

    /* 이미 만든 광고의 문구 바꾸기 (2026-12-22 사용자 요청 — 일본어 문구를 새 규칙으로 다시 쓴 뒤 17개 광고를 손으로 고쳐야 했음).
       Meta는 소재의 문구만 고칠 수 없어서, 그 광고 자신을 모델로 읽어 같은 미디어·페이지·인스타·강화옵션으로 새 소재를 만들고 광고에 갈아 끼운다.
       세트·예산·켜짐 상태는 안 건드린다. 광고는 다시 심사에 들어가고 좋아요·댓글은 새 게시물이라 0부터. validate:true면 Meta 검사만(PIN 없이) */
    if (action === "ad_text") {
      const id = String(body.id ?? ""); if (!/^[0-9a-f-]{36}$/.test(id)) return json({ error: "id 필요" }, 400);
      const r0 = await dbRest(`creatives?id=eq.${id}${acct ? mallQ : ""}&select=id,status,ad_id,text`);
      const row = r0.ok ? ((await r0.json()) as Rec[])[0] : null;
      if (!row || row.status !== "ad_created" || !row.ad_id) return json({ error: "광고가 만들어진 소재만 문구를 바꿀 수 있어요" }, 400);
      const model = await modelOf(String(row.ad_id));   // 계정 확인 포함 — 일본 화면에서 국내 광고(또는 반대)는 여기서 거절
      const cre = model.creative as Rec, old = model.text as Rec, media = model.media ? { ...(model.media as Rec) } : null;
      if (cre.from_post || cre.dynamic || !media || !cre.page_id) return json({ error: "이 광고는 문구를 바꿀 수 없어요 (인스타 게시물·다이내믹 광고이거나 소재를 읽지 못함) — Meta 광고 관리자에서 고쳐 주세요" }, 400);
      const t = (body.text ?? {}) as Rec;
      const text: Rec = { message: stripLeadNotes(String(t.message ?? "")), title: String(t.title ?? ""), description: String(t.description ?? ""),
        link: String(t.link ?? "").startsWith("http") ? String(t.link) : String(old.link ?? ""), cta: String(t.cta || old.cta || "LEARN_MORE") };
      if (!String(text.message).trim()) return json({ error: "본문이 비어 있어요" }, 400);
      if (NOTE_RE.test(String(text.message))) return json({ error: "문구에 AI 안내문이 섞여 있어요 — '권한·근거로 썼습니다' 같은 문장을 지우고 다시 시도하세요" }, 400);
      if (!String(text.link).startsWith("http")) return json({ error: "웹사이트 URL이 필요합니다" }, 400);
      const same = ["message", "title", "description", "link", "cta"].every((k) => String(text[k] ?? "") === String(old[k] ?? ""));
      const validate = body.validate === true;
      if (same) return json({ ok: true, same: true, ad_id: row.ad_id });   // 이미 같은 문구 — 다시 심사에 넣지 않는다
      await freshThumb(media);
      const creative_id = await createCreative(model, String((model.ad as Rec).name ?? "").slice(0, 200), media, text, validate, A);
      if (validate) return json({ ok: true, validated: true, ad_id: row.ad_id });
      await graph(String(row.ad_id), { method: "POST", params: { creative: JSON.stringify({ creative_id }) } });
      await dbRest(`api_cache?cache_key=eq.${encodeURIComponent(`upload:model:v6:${row.ad_id}`)}`, { method: "DELETE", headers: { Prefer: "return=minimal" } }).catch(() => {});   // 방금 바꾼 문구가 '지금 문구'로 읽히게
      // ponytail: 바꾼 기록은 소재 행의 text에 마지막 1건만(changed_at·changed_by) — 이력 전체가 필요하면 표를 따로
      await dbRest(`creatives?id=eq.${id}${acct ? mallQ : ""}`, { method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ text: { ...text, changed_at: new Date().toISOString(), changed_by: me.name || me.email || null } }) }).catch(() => {});
      return json({ ok: true, ad_id: row.ad_id, creative_id, old_creative_id: cre.id ?? null });
    }
    if (action === "create") {
      const model = await modelOf(String(body.model_ad_id ?? ""));
      const name = String(body.name ?? "").normalize("NFC").trim().slice(0, 200);   // 맥 파일명 자모 분리(NFD) → 정상 한글. 소재 등록 경로에서 깨진 채 들어오던 것 차단 (2026-09-15)
      const budget = Math.round(Number(body.budget ?? 0));
      const status = body.status === "ACTIVE" ? "ACTIVE" : "PAUSED";
      const media = (body.media ?? {}) as Rec, text = (body.text ?? {}) as Rec;
      if (!name) return json({ error: "이름 필요" }, 400);
      if (!model.cbo && (budget < MIN_BUDGET || budget > MAX_BUDGET)) return json({ error: `일예산은 ${MIN_BUDGET.toLocaleString()}~${MAX_BUDGET.toLocaleString()}원 사이여야 합니다` }, 400);
      if (media.type === "ig_post" ? !/^\d{5,30}$/.test(String(media.media_id ?? "")) : media.type === "video" ? !(media.video_id && media.thumbnail_url) : !media.image_hash) return json({ error: "미디어 정보 부족" }, 400);
      if (!String(text.link ?? "").startsWith("http")) return json({ error: "웹사이트 URL이 필요합니다" }, 400);
      /* 마지막 관문(2026-09-30): "상품 페이지는 접근 권한이 없어 … 근거로 썼습니다" 같은 AI 안내문이 광고 9개에 그대로 나갔다 — 앞 문단이면 지우고, 그래도 남아 있으면 만들지 않는다 */
      const rawMsg = String(text.message ?? ""); text.message = stripLeadNotes(rawMsg);
      const note_stripped = text.message !== rawMsg.trim();
      if (NOTE_RE.test(String(text.message))) return json({ error: "문구에 AI 안내문이 섞여 있어 광고를 만들지 않았어요 — 문구를 열어 '권한·근거로 썼습니다' 같은 문장을 지우고 다시 시도하세요" }, 400);
      if (!(model.creative as Rec).page_id) return json({ error: "모델 광고에서 페이지 ID를 읽지 못했습니다" }, 400);
      /* 중복 차단(2026-10-27 실사례: 58개 중 1개가 서버에선 생성됐는데 응답만 끊겨 화면엔 '실패' — 다시 누르면 같은 광고가 하나 더 생김).
         등록 소재가 이미 광고로 만들어졌으면 새로 만들지 않고 그때 결과를 돌려준다 */
      const cid0 = String(body.creative_id ?? "");
      if (/^[0-9a-f-]{36}$/.test(cid0)) {
        const r = await dbRest(`creatives?id=eq.${cid0}${acct ? mallQ : ""}&select=status,ad_id,adset_id`);
        const row = r.ok ? ((await r.json()) as Rec[])[0] : null;
        if (row?.status === "ad_created" && row.ad_id) return json({ adset_id: row.adset_id, creative_id: null, ad_id: row.ad_id, already: true });
      }

      /* 영상 썸네일은 Meta CDN의 서명 URL이라 며칠 지나면 만료된다 — 등록해 둔 소재를 나중에 광고로 만들 때 '읽어들일 수 없는 이미지' 오류(2026-09-28 실사례, 9/22 등록분).
         생성 직전에 영상의 썸네일 목록을 다시 받아 새 URL로 바꾼다. 못 받으면 저장된 것으로 시도 */
      await freshThumb(media);
      if (acct && media.type === "ig_post") return json({ error: "일본 계정은 아직 인스타 게시물로 광고를 만들 수 없어요" }, 400);
      const adset_id = await createAdset(model, name, budget, status, false, A);
      const creative_id = await createCreative(model, name, media, text, false, A);
      // 광고는 항상 활성 — 일시중지 모드는 세트만 멈춤(세트가 꺼져 있으면 지출 없음). 사용자가 세트만 켜면 바로 게재.
      const ad = await graph(`${A}/ads`, { method: "POST", params: { name, adset_id, creative: JSON.stringify({ creative_id }), status: "ACTIVE" } });
      const cid = String(body.creative_id ?? "");
      if (/^[0-9a-f-]{36}$/.test(cid)) {   // 등록된 소재로 만든 경우 → 기록 갱신 (체크보드 '진행중' 근거)
        await dbRest(`creatives?id=eq.${cid}${acct ? mallQ : ""}`, { method: "PATCH", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ status: "ad_created", ad_id: ad.id, adset_id, ad_created_at: new Date().toISOString(), ad_created_by: me.email, ad_created_by_name: me.name || null, model_ad_id: String(body.model_ad_id ?? ""), text }) }).catch(() => {});
      }
      return json({ adset_id, creative_id, ad_id: ad.id, note_stripped });
    }
    return json({ error: `알 수 없는 action: ${action}` }, 400);
  } catch (e) {
    return json({ error: maskTok(String((e as Error).message ?? e)).slice(0, 400) }, (e as { permanent?: boolean })?.permanent ? 422 : 500);
  }
}
