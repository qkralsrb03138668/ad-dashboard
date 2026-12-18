// ═══════════════════════════════════════════════
// Meta(페이스북·인스타그램) 광고관리자 연동 함수
// danarobe/dnrb-dashboard의 meta-ads에서 이식 (이식 가이드 1단계: 읽기 전용) —
//   GET ?action=hierarchy&preset=...  → 캠페인/광고세트/광고 전체 현황 (60초 캐시)
//   GET ?action=adstats&ad_id=...     → 소재 기간 7종 지출·ROAS (오늘/어제/3일/7일/이전7일/14일/30일)
//   GET ?action=preview&ad_id=...     → 소재 미리보기(iframe HTML) + 썸네일
//
// 필요 secrets: META_ACCESS_TOKEN (비즈니스 설정 > 시스템 사용자 토큰, ads_read 권한),
//               META_AD_ACCOUNT_ID (act_ 제외 숫자만 또는 act_숫자),
//               DASH_KEY (선택 — 설정하면 x-dash-key 헤더 일치 필요)
//
// 이식 가이드가 강조한 원칙 그대로:
//   ① 토큰은 서버에만 (클라이언트가 Meta를 직접 부르지 않음)
//   ② 60초 캐시 = 호출 한도 방어선 (원본에서 "User request limit reached" 실사고)
//   ③ 하향식 조립 — /ads 무필터 500 한도 잘림으로 캠페인 통째 누락 사고를 피하는 구조
// ═══════════════════════════════════════════════
import { cacheGet as cacheGet0, cacheGetAny as cacheGetAny0, cacheSet as cacheSet0, getAuth, dbRest, handleOptions, json, maskTok } from "../_shared/util.ts";
import { AsyncLocalStorage } from "node:async_hooks";

const GRAPH = "https://graph.facebook.com/v23.0";

// ═══ Meta 호출 한도 방어 (2026-09-07) ═══
// ① 응답 헤더의 사용량(%)을 기억 → 80% 넘으면 캐시 유효시간을 3배로 늘려 호출을 줄인다
// ② 한도 초과 오류(코드 4/17/32/613/80xxx)면 쿨다운(Meta가 알려준 시간, 없으면 10분)을 기록하고, 그동안은 Meta를 부르지 않고 마지막 데이터(stale)를 돌려준다
// ③ 오류가 나도 마지막 데이터가 있으면 stale 표시로 반환 → 화면이 비지 않는다
type Usage = { pct: number; regain: number; at: string; detail: Record<string, unknown> };
const reqCtx = new AsyncLocalStorage<{ key: string; acct: string }>();   // 요청별 저장소 (2026-10-26 점검: 모듈 전역이라 동시 요청끼리 키가 섞였다)
let curKeyFallback = "";   // 요청 컨텍스트 밖(없을 일은 없지만)에서의 안전망
const setCurKey = (k: string) => { const c = reqCtx.getStore(); if (c) c.key = k; else curKeyFallback = k; };   // 현재 처리 중인 액션의 캐시 키 (오류 시 stale 반환용)
const curKey = () => reqCtx.getStore()?.key ?? curKeyFallback;
/* 계정 전환 1단계 (2026-12-08): ?acct=jp = 일본 광고 계정(META_AD_ACCOUNT_ID_JP), 보기 전용. 캐시 키·사용량·쿨다운을 계정별로 갈라 국내 것과 섞이지 않게 한다.
   국내 요청은 acct가 빈 문자열이라 키·동작이 전과 똑같다 */
const acctOf = () => reqCtx.getStore()?.acct ?? "";
const ak = (k: string) => (acctOf() ? `${acctOf()}:${k}` : k);
const cacheGet = (k: string, ttl: number) => cacheGet0(ak(k), ttl);
const cacheGetAny = (k: string) => cacheGetAny0(ak(k));
const cacheSet = (k: string, v: unknown) => cacheSet0(ak(k), v);
const usageBy: Record<string, Usage | null> = {};
const U = { get v(): Usage | null { return usageBy[acctOf()] ?? null; }, set v(x: Usage | null) { usageBy[acctOf()] = x; } };   // 사용량(%)은 광고 계정마다 따로
const JP_ACTIONS = ["hierarchy", "usage", "budgethistory", "creatives", "preview", "adstats", "adcopy", "targeting", "hourlystats", "mycre"];   // 일본 계정에 열어 둔 액션 — 전부 읽기. 우리 DB에 쓰는 건 mycre의 꺼진 날짜 기록(일본 전용 키 set_off_dates_jp)뿐
function readUsage(res: Response) {
  let pct = 0, regain = 0; const detail: Record<string, unknown> = {};
  for (const h of ["x-business-use-case-usage", "x-ad-account-usage", "x-fb-ads-insights-throttle", "x-app-usage"]) {
    const v = res.headers.get(h); if (!v) continue;
    try {
      const j = JSON.parse(v); detail[h] = j;
      const walk = (o: unknown) => {
        if (Array.isArray(o)) { o.forEach(walk); return; }
        if (!o || typeof o !== "object") return;
        for (const [k, x] of Object.entries(o as Record<string, unknown>)) {
          if (typeof x === "number") {
            if (k === "estimated_time_to_regain_access") regain = Math.max(regain, x);
            else if (/pct|call_count|total_cputime|total_time/.test(k)) pct = Math.max(pct, x);
          } else walk(x);
        }
      };
      walk(j);
    } catch { /* 헤더 형식이 바뀌어도 무해 */ }
  }
  if (Object.keys(detail).length) {
    const prev = U.v; U.v = { pct, regain, at: new Date().toISOString(), detail };
    // 저장은 60초에 1회, 또는 사용률이 5%p 넘게 움직였거나 회복 대기 시간이 생겼을 때만 — Meta 호출마다 DB 쓰기 2건이 붙던 것 (2026-10-26 점검)
    if (!prev || Date.now() - usagePersistAt > 60_000 || Math.abs(prev.pct - pct) >= 5 || (regain > 0) !== (prev.regain > 0)) { usagePersistAt = Date.now(); cacheSet("meta:usage", U.v).catch(() => {}); }
  }
}
let usagePersistAt = 0;
async function metaFetch(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });   // 2026-10-26 점검: 응답이 없으면 60초에 끊고 stale 폴백·오류로
  readUsage(res);
  const body = await res.json();
  if (!res.ok) {
    const err = ((body as Record<string, unknown>)?.error ?? {}) as Record<string, unknown>;
    const e = new Error(`Meta API ${res.status}: ${String(err.message ?? JSON.stringify(body)).slice(0, 300)}`) as Error & { code?: number };
    e.code = Number(err.code ?? 0);
    throw e;
  }
  return body;
}
function isRateLimit(e: unknown): boolean {
  const c = Number((e as { code?: number })?.code ?? 0);
  return [4, 17, 32, 613].includes(c) || (c >= 80000 && c < 80100) || /request limit|rate limit|too many calls|throttle/i.test(String((e as Error)?.message ?? e));
}
async function cooldownUntil(): Promise<string | null> {
  const cd = await cacheGetAny("meta:cooldown") as { until?: string } | null;
  return cd?.until && new Date(cd.until).getTime() > Date.now() ? cd.until : null;
}
async function cooldownInfo(): Promise<{ until: string | null; error: string | null; at: string | null; key: string | null }> {   // 마지막 한도 오류 원인 (2026-09-15: 원인 없이 "한도 대기"만 떠서 추가)
  const cd = await cacheGetAny("meta:cooldown") as { until?: string; set_at?: string; error?: string; key?: string } | null;
  return { until: cd?.until && new Date(cd.until).getTime() > Date.now() ? cd.until : null, error: cd?.error ?? null, at: cd?.set_at ?? null, key: cd?.key ?? null };
}
async function setCooldown(e?: unknown): Promise<string> {
  const mins = Math.max(5, Math.min(60, U.v?.regain || 10));
  const until = new Date(Date.now() + mins * 60_000).toISOString();
  const err = e ? `${(e as { code?: number })?.code ?? ""} ${String((e as Error)?.message ?? e)}`.trim().slice(0, 300) : "";
  await cacheSet("meta:cooldown", { until, set_at: new Date().toISOString(), error: err, key: curKey(), usage_pct: U.v?.pct ?? null });
  return until;
}
function withMeta(body: unknown, meta: Record<string, unknown>): Response {
  return json({ ...(body as Record<string, unknown>), _meta: { usage_pct: U.v?.pct ?? null, ...meta } });
}
// 액션 시작 시: 캐시가 살아 있으면 그것, 쿨다운 중이면 마지막 데이터(stale), 아니면 null(→ Meta 호출 진행)
async function metaPre(key: string, ttlMs: number): Promise<Response | null> {
  setCurKey(key);
  if (!U.v) U.v = (await cacheGetAny("meta:usage")) as Usage | null;
  const ttl = (U.v?.pct ?? 0) >= 80 ? ttlMs * 3 : ttlMs;
  const fresh = await cacheGet(key, ttl);
  if (fresh) return withMeta(fresh, { cached: true, ...(await syncInfo()) });   // sync_at: 화면 배너 "서버 자동 수집" 표시용
  const until = await cooldownUntil();
  if (until) { const stale = await cacheGetAny(key); if (stale) return withMeta(stale, { stale: true, cooldown_until: until }); }
  return null;
}

/* Meta가 성과를 못 줄 때 받아 둔 마지막 결과로 대신 (2026-12-14) — Meta 쪽 장애로 일부 날짜의 성과 조회가 "Service temporarily unavailable"(code 2)로 거절되면
   그 날짜가 낀 기간(60일 누적 등)이 통째로 실패해 광고 소재 현황·테스트 소재 탭이 빈 화면이 됐다. 거절되는 날짜가 그때그때 바뀌고(60일 중 10일) 기여기간을 빼도 안 되는 날이 많아
   나눠 받아 더하면 숫자가 빠진다 → 새로 만들지 못하면 오늘·어제 키에 남은 마지막 결과를 stale_error와 함께 준다(화면이 '언제 받아 둔 것'인지 알림). 없으면 오류 그대로. 한도 오류는 바깥 대기 처리로 */
async function staleOr(e: unknown, keys: string[]): Promise<Response> {
  if (isRateLimit(e)) throw e;
  for (const k of keys) { const st = await cacheGetAny(k); if (st) return withMeta(st, { stale: true, stale_error: String((e as Error)?.message ?? e).slice(0, 200) }); }
  throw e;
}

/* 테스트 소재만 쉬기 (2026-12-15): 테스트 소재 조회(이름에 test가 든 세트 1,300여 개의 2024년부터 누적 성과)가 Meta에 "request limit"(code 4)로 거절되면 — 사용량 1%인데도 —
   계정 전체가 10분 '한도 대기'로 잠겼고, 화면(30분마다)과 5분 수집이 같은 조회를 다시 물어 대기가 하루 종일 되풀이됐다 (12/14 13:41·13:54, 12/15 10:26 전부 이 조회).
   받아 둔 결과(오늘·어제)가 있으면 그것을 주고 이 조회만 30분 쉰다 — 전체 대기는 안 건다. 받아 둔 게 없으면 예전처럼 전체 대기.
   ponytail: 조회 자체를 가볍게(꺼진 지 오래된 세트 빼기)는 안 건드림 — 30분 뒤에도 계속 거절되면 그때 */
const TESTADS_PAUSE_MS = 30 * 60_000;
async function testadsGuarded(c: Creds, kw: string, today: string): Promise<{ body: unknown; stale?: string }> {
  const k = kw.toLowerCase(), key = `meta:testads:${k}:${today}`, pk = `meta:testads:pause:${k}`;
  const last = async () => (await cacheGetAny(key)) ?? (await cacheGetAny(`meta:testads:${k}:${addDays(today, -1)}`));
  const p = await cacheGet(pk, TESTADS_PAUSE_MS) as { error?: string } | null;
  if (p) { const st = await last(); if (st) return { body: st, stale: p.error ?? "" }; }
  try { const body = await fetchTestads(c, kw, today); await cacheSet(key, body); return { body }; }
  catch (e) {
    const st = isRateLimit(e) ? await last() : null; if (!st) throw e;
    const error = `${(e as { code?: number })?.code ?? ""} ${String((e as Error)?.message ?? e)}`.trim().slice(0, 200);
    await cacheSet(pk, { error, at: new Date().toISOString() });
    return { body: st, stale: error };
  }
}

function creds(): { token: string; account: string } | null {
  const sfx = acctOf() ? "_" + acctOf().toUpperCase() : "";   // 일본: META_AD_ACCOUNT_ID_JP (토큰은 META_ACCESS_TOKEN_JP가 있으면 그것, 없으면 국내 토큰 — 같은 시스템 사용자에 새 계정 권한만 주면 됨)
  const token = (sfx && Deno.env.get("META_ACCESS_TOKEN" + sfx)) || (Deno.env.get("META_ACCESS_TOKEN") ?? "");
  let account = Deno.env.get("META_AD_ACCOUNT_ID" + sfx) ?? "";
  if (!token || !account) return null;
  if (!account.startsWith("act_")) account = "act_" + account;
  return { token, account };
}

async function graphGet(path: string, params: Record<string, string>, token: string): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams({ ...params, access_token: token });
  return await metaFetch(`${GRAPH}/${path}?${qs}`);
}

// 페이지네이션 — Meta는 한 번에 최대 500개. paging.next를 따라가며 모은다 (maxPages 상한 = 호출 폭주 방지)
let noReachAt = 0;   // 이번 실행에서 도달·빈도를 빼고 받은 적이 있으면 그 시각
async function graphGetAll(path: string, params: Record<string, string>, token: string, maxPages = 6): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let body: Record<string, unknown>;
  const slimOf = (f: string) => f.replace(/,(reach|frequency)(?=[,}]|$)/g, "");
  if (params.fields && Date.now() - noReachAt < 10 * 60_000) params = { ...params, fields: slimOf(params.fields) };   // 방금 거절됐으면 10분은 처음부터 빼고 묻는다
  try { body = await graphGet(path, params, token); }
  catch (e) {
    /* 도달·빈도 없이 다시 (2026-12-14): Meta가 여러 날 기간의 도달(reach)·빈도(frequency)를 "Service temporarily unavailable"(code 2)로 거절 — 하루 기간은 되고, 다른 항목(지출·구매·노출·클릭)은 다 된다.
       캠페인 하나(광고 100개)·한 번에 25줄로 줄여도 같아서 양 문제가 아님. 이 둘 때문에 광고 소재 현황·테스트 소재 탭이 통째로 실패하던 것 → 빼고 받으면 빈도 표시만 비고 나머지는 그대로 */
    const f = params.fields ?? "", slim = slimOf(f);
    if ((e as { code?: number })?.code !== 2 || slim === f) throw e;
    noReachAt = Date.now(); body = await graphGet(path, { ...params, fields: slim }, token);
  }
  for (let i = 0; i < maxPages; i++) {
    out.push(...((body.data ?? []) as Record<string, unknown>[]));
    const next = (body.paging as { next?: string } | undefined)?.next;
    if (!next) break;
    body = await metaFetch(next);   // next에는 access_token이 이미 포함돼 있다
  }
  return out;
}

const num = (v: unknown) => {
  const n = parseFloat(String(v ?? "0"));
  return isFinite(n) ? n : 0;
};

// ad_test_state 행 정제 — 클라이언트가 보낸 값 중 허용 필드만, 타입 강제 (판정 저장 API용)
function sanitizeState(r: Record<string, unknown>): Record<string, unknown> | null {
  const adId = String(r.ad_id ?? "");
  if (!/^\d{5,25}$/.test(adId)) return null;
  const iso = (v: unknown) => { const s = v == null ? "" : String(v); return s && !isNaN(new Date(s).getTime()) ? new Date(s).toISOString() : null; };
  const verdict = r.verdict === "good" || r.verdict === "meh" || r.verdict === "off" ? r.verdict : null;   // off = 판정만 (광고 상태는 안 바꿈)
  return {
    ad_id: adId,
    ad_name: String(r.ad_name ?? "").slice(0, 300),
    hidden: !!r.hidden,
    recommend: false,
    memo: r.memo == null || r.memo === "" ? null : String(r.memo).slice(0, 500),
    verdict,
    verdict_at: verdict ? iso(r.verdict_at) : null,   // 판정 시각(클라가 판정 바꿀 때만 갱신) — 리포트 기간 필터
    asset_req_at: iso(r.asset_req_at),
    asset_done_at: iso(r.asset_done_at),
    updated_by: String(r.updated_by ?? "dashboard").slice(0, 60),
    updated_at: new Date().toISOString(),
  };
}

// 광고계정 시간대(한국) 기준 오늘 — date_preset도 계정 시간대로 계산되므로 UTC를 쓰면 하루 어긋난다 (가이드 §7-9)
function seoulToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date());
}

// YYYY-MM-DD ± 일수 (UTC 정오 기준이라 경계 영향 없음)
function addDays(ymd: string, d: number): string {
  const t = new Date(`${ymd}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + d);
  return t.toISOString().slice(0, 10);
}

// actions/action_values 배열에서 구매 항목 추출 (픽셀 설정에 따라 purchase 또는 omni_purchase)
function pickAct(arr: unknown, types: string[]): number {   // actions 배열에서 첫 번째로 맞는 action_type 값
  const list = (arr ?? []) as { action_type?: string; value?: unknown }[];
  for (const t of types) { const hit = list.find((a) => a.action_type === t); if (hit) return num(hit.value); }
  return 0;
}
function pickPurchase(arr: unknown, key = "value"): number {   // key: "value"(계정 기본 창) | "1d_click" (action_attribution_windows 요청 시)
  const list = (arr ?? []) as Record<string, unknown>[];
  for (const t of ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase"]) {
    const hit = list.find((a) => a.action_type === t);
    if (hit) return num(hit[key]);
  }
  return 0;
}

// 인사이트 행 → 표준 광고 행
function mapAdRow(r: Record<string, unknown>) {
  const spend = num(r.spend);
  const purchases = pickPurchase(r.actions);
  const purchaseValue = pickPurchase(r.action_values);
  const roasArr = (r.purchase_roas ?? []) as { value?: unknown }[];
  return {
    ad_id: String(r.ad_id ?? ""),
    ad_name: String(r.ad_name ?? ""),
    spend,
    purchases,
    purchase_value: purchaseValue,
    purchases_1d: pickPurchase(r.actions, "1d_click"), value_1d: pickPurchase(r.action_values, "1d_click"),
    purchases_1dv: pickPurchase(r.actions, "1d_view"),   // 조회 후 1일 (조회 의존 배지용)   // 클릭 후 1일 기여 (2026-10-22 사용자 요청: 타이트한 판정용)
    purchases_7d: pickPurchase(r.actions, "7d_click"), value_7d: pickPurchase(r.action_values, "7d_click"),   // 클릭 후 7일 — 화면 '구매(클릭7일)'·판정 기준 (2026-10-25 사용자: 조회 기여 제외)
    roas: roasArr.length ? num(roasArr[0].value) : (spend > 0 ? purchaseValue / spend : 0),
  };
}

// 계층 현황 조립 (Meta 4호출) — 사용자 요청과 5분 주기 서버 수집(sync)이 같이 쓴다 (2026-09-07 2단계)
type Creds = { token: string; account: string };
function presetRange(preset: string, custom?: { since: string; until: string } | null) {
  const t = seoulToday();
  return preset === "custom" && custom ? { start: custom.since, end: custom.until }   // 직접 지정 기간 (2026-09-16 사용자 요청)
    : preset === "today" ? { start: t, end: t }
    : preset === "yesterday" ? { start: addDays(t, -1), end: addDays(t, -1) }
    : preset === "last_7d" ? { start: addDays(t, -7), end: addDays(t, -1) }
    : { start: addDays(t, -30), end: addDays(t, -1) };
}
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function customRange(url: URL): { since: string; until: string } | null {   // ?since=YYYY-MM-DD&until=YYYY-MM-DD
  const since = url.searchParams.get("since") ?? "", until = url.searchParams.get("until") ?? "";
  if (!DAY_RE.test(since) || !DAY_RE.test(until) || since > until) return null;
  const days = (new Date(until + "T00:00:00Z").getTime() - new Date(since + "T00:00:00Z").getTime()) / 86400_000;
  if (days > 400 || until > addDays(seoulToday(), 1)) return null;   // 400일 넘거나 미래 날짜는 거부
  return { since, until };
}
async function fetchHierarchy(c: Creds, preset: string, custom?: { since: string; until: string } | null) {
  const range = presetRange(preset, custom);
  type Node = Record<string, unknown>;
  const [camps, adsets, adsAct, ins] = await Promise.all([
    graphGet(`${c.account}/campaigns`, { fields: "id,name,effective_status,daily_budget,lifetime_budget,created_time,updated_time", limit: "200" }, c.token),
    graphGet(`${c.account}/adsets`, {
      fields: "id,name,effective_status,daily_budget,lifetime_budget,campaign_id,created_time,updated_time",
      filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: ["ACTIVE"] }]),
      limit: "500",
    }, c.token),   // 활성 필터 — 무필터 500 한도에 활성 세트가 잘리던 원본 버그 수정분 그대로
    graphGet(`${c.account}/ads`, {
      fields: "id,name,effective_status,adset_id,campaign_id,created_time,updated_time",
      filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: ["ACTIVE"] }]),
      limit: "500",
    }, c.token),
    graphGet(`${c.account}/insights`, {
      ...(preset === "custom" && custom ? { time_range: JSON.stringify({ since: custom.since, until: custom.until }) } : { date_preset: preset }), level: "ad",
      fields: "ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,spend,clicks,actions,action_values,purchase_roas",
      action_attribution_windows: JSON.stringify(["1d_click", "7d_click", "1d_view", "default"]),   // value(기본 창)는 그대로 오고 창별 키가 추가된다 (실측 2026-10-22) · 7d_click = 기본 − 1d_view (2026-10-25 실측, 겹침 없음)
      limit: "500",
    }, c.token),
  ]);

  // 캠페인/세트 뼈대
  const cMap = new Map<string, Node>();
  for (const r of (camps.data ?? []) as Node[]) {
    cMap.set(String(r.id), { id: String(r.id), name: String(r.name ?? ""), status: String(r.effective_status ?? ""),
      budget: num(r.daily_budget), budget_life: num(r.lifetime_budget),
      created: String(r.created_time ?? ""), updated: String(r.updated_time ?? ""),
      spend: 0, purchases: 0, value: 0, clicks: 0, adsets: new Map<string, Node>() });
  }
  const sMap = new Map<string, Node>();
  const ensureCamp = (id: string, name = "") => {
    if (!cMap.has(id)) cMap.set(id, { id, name, status: "", budget: 0, budget_life: 0, created: "", updated: "", spend: 0, purchases: 0, value: 0, clicks: 0, adsets: new Map() });
    return cMap.get(id)!;
  };
  const ensureAdset = (id: string, campId: string, name = "", status = "", budget = 0, budgetLife = 0, created = "", updated = "") => {
    if (!sMap.has(id)) {
      const node: Node = { id, name, status, budget, budget_life: budgetLife, created, updated, spend: 0, purchases: 0, value: 0, clicks: 0, ads: new Map<string, Node>() };
      sMap.set(id, node);
      (ensureCamp(campId).adsets as Map<string, Node>).set(id, node);
    }
    return sMap.get(id)!;
  };
  for (const r of (adsets.data ?? []) as Node[]) {
    ensureAdset(String(r.id), String(r.campaign_id ?? ""), String(r.name ?? ""), String(r.effective_status ?? ""),
      num(r.daily_budget), num(r.lifetime_budget), String(r.created_time ?? ""), String(r.updated_time ?? ""));
  }
  /* 끌올 사본 (2026-10-27 사용자 요청): 꺼진 채로 복사한 세트도 '끌올 사본 정리'에 잡히게 — 오늘 화면에서만, 이름에 '사본'이 있고 1시간 안에 만든 세트 + 그 광고.
     실패해도 화면은 그대로 (사본만 안 보임) */
  let recentCopies = 0, recentErr = "";
  if (preset === "today") {
    try {
      const since = Date.parse(`${seoulToday()}T00:00:00+09:00`);   // 2026-10-27 사용자: 1시간 → 오늘 0시(한국)부터 만든 사본 전부 (꺼진 채 복사해 두고 나중에 정리해도 잡히게)
      // 예외 (2026-10-27 사용자 요청): 10/26에 꺼진 채 복사한 (기모ver.) 클레르 블라우스 사본 5개 — 1시간이 지났어도 정리할 수 있게. 11/3까지만
      const COPY_EXTRA = seoulToday() <= "2026-11-03" ? new Set(["120249272638370775", "120249272638350775", "120249272638310775", "120249272638300775", "120249272638290775"]) : new Set<string>();
      // 페이지 넘김 (2026-10-27): 계정 전체 '사본' 세트가 200개를 넘으면 첫 페이지만 읽어 오늘 사본이 빠지던 문제 — 최대 2,500개
      const rs = (await graphGetAll(`${c.account}/adsets`, { fields: "id,name,effective_status,daily_budget,lifetime_budget,campaign_id,created_time,updated_time",
        filtering: JSON.stringify([{ field: "name", operator: "CONTAIN", value: "사본" }]), limit: "500" }, c.token, 5)) as Node[];
      const fresh = rs.filter((r) => !sMap.has(String(r.id)) && (new Date(String(r.created_time ?? "")).getTime() >= since || COPY_EXTRA.has(String(r.id))) && !["DELETED", "ARCHIVED"].includes(String(r.effective_status ?? "")));
      for (const r of fresh) ensureAdset(String(r.id), String(r.campaign_id ?? ""), String(r.name ?? ""), String(r.effective_status ?? ""),
        num(r.daily_budget), num(r.lifetime_budget), String(r.created_time ?? ""), String(r.updated_time ?? ""));
      if (fresh.length) {
        const ra: Node[] = [];
        for (let i = 0; i < fresh.length; i += 100) ra.push(...(await graphGetAll(`${c.account}/ads`, { fields: "id,name,effective_status,adset_id,campaign_id,created_time,updated_time",
          filtering: JSON.stringify([{ field: "adset.id", operator: "IN", value: fresh.slice(i, i + 100).map((r) => String(r.id)) }]), limit: "500" }, c.token, 3)) as Node[]);   // 100개씩 (IN 필터 한도)
        for (const r of ra) { const st = sMap.get(String(r.adset_id ?? "")); if (!st) continue; const ads = st.ads as Map<string, Node>;
          if (!ads.has(String(r.id))) ads.set(String(r.id), { id: String(r.id), name: String(r.name ?? ""), status: String(r.effective_status ?? ""), created: String(r.created_time ?? ""), updated: String(r.updated_time ?? ""), spend: 0, purchases: 0, value: 0, clicks: 0, roas: 0 }); }
      }
      recentCopies = fresh.length;
    } catch (e) { recentErr = String(e).slice(0, 160); }
  }

  // 광고: 활성 전체 + 기간 중 게재분(인사이트) 합집합 — 중간에 꺼진 광고도 지출이 보인다
  const ensureAd = (adId: string, adsetId: string, campId: string, name: string, status: string, created = "", updated = "") => {
    const st = ensureAdset(adsetId, campId);
    const ads = st.ads as Map<string, Node>;
    if (!ads.has(adId)) ads.set(adId, { id: adId, name, status, created, updated, spend: 0, purchases: 0, value: 0, clicks: 0, roas: 0 });
    return ads.get(adId)!;
  };
  for (const r of (adsAct.data ?? []) as Node[]) {
    ensureAd(String(r.id), String(r.adset_id ?? ""), String(r.campaign_id ?? ""), String(r.name ?? ""), String(r.effective_status ?? ""),
      String(r.created_time ?? ""), String(r.updated_time ?? ""));
  }
  for (const r of (ins.data ?? []) as Node[]) {
    const m = mapAdRow(r);
    const campId = String(r.campaign_id ?? "");
    const camp = ensureCamp(campId, String(r.campaign_name ?? ""));
    if (!camp.name) camp.name = String(r.campaign_name ?? "");
    const st = ensureAdset(String(r.adset_id ?? ""), campId, String(r.adset_name ?? ""));
    if (!st.name) st.name = String(r.adset_name ?? "");
    const ad = ensureAd(String(r.ad_id ?? ""), String(r.adset_id ?? ""), campId, m.ad_name, "");
    const clicks = num(r.clicks);
    ad.spend = m.spend; ad.purchases = m.purchases; ad.value = m.purchase_value; ad.roas = m.roas; ad.clicks = clicks; ad.purchases_1d = m.purchases_1d; ad.value_1d = m.value_1d; ad.purchases_1dv = m.purchases_1dv; ad.purchases_7d = m.purchases_7d; ad.value_7d = m.value_7d;
    st.spend = num(st.spend) + m.spend; st.purchases = num(st.purchases) + m.purchases; st.value = num(st.value) + m.purchase_value; st.clicks = num(st.clicks) + clicks;
    st.purchases_1d = num(st.purchases_1d) + m.purchases_1d; st.value_1d = num(st.value_1d) + m.value_1d; st.purchases_1dv = num(st.purchases_1dv) + m.purchases_1dv; st.purchases_7d = num(st.purchases_7d) + m.purchases_7d; st.value_7d = num(st.value_7d) + m.value_7d;
    camp.spend = num(camp.spend) + m.spend; camp.purchases = num(camp.purchases) + m.purchases; camp.value = num(camp.value) + m.purchase_value; camp.clicks = num(camp.clicks) + clicks;
    camp.purchases_1d = num(camp.purchases_1d) + m.purchases_1d; camp.value_1d = num(camp.value_1d) + m.value_1d; camp.purchases_1dv = num(camp.purchases_1dv) + m.purchases_1dv; camp.purchases_7d = num(camp.purchases_7d) + m.purchases_7d; camp.value_7d = num(camp.value_7d) + m.value_7d;
  }

  const campaigns = [...cMap.values()].map((cRow) => ({
    ...cRow,
    adsets: [...(cRow.adsets as Map<string, Node>).values()].map((st) => ({
      ...st, ads: [...(st.ads as Map<string, Node>).values()],
    })),
  }));
  const truncated = [camps, adsets, adsAct, ins].some((r) => ((r.data ?? []) as unknown[]).length >= 500);
  return { preset, range, fetched_at: new Date().toISOString(), truncated, campaigns, recent_copies: recentCopies, ...(recentErr ? { recent_copies_err: recentErr } : {}) };
}

async function fetchBudgetHistory(c: Creds, s: string, e: string) {
  const rows = await graphGetAll(`${c.account}/activities`, {
    fields: "event_type,event_time,object_id,object_name,object_type,extra_data",
    since: String(Math.floor(Date.parse(`${s}T00:00:00+09:00`) / 1000)),          // 날짜 문자열은 UTC 자정으로 잡혀 KST 00~09시 변경이 빠짐 → KST 자정 epoch
    until: String(Math.floor(Date.parse(`${addDays(e, 1)}T00:00:00+09:00`) / 1000)),
    limit: "500",
  }, c.token, 4);
  const events = rows
    .filter((r) => /^update_(ad_set|campaign)_budget$/.test(String(r.event_type ?? "")))
    .map((r) => {
      let extra: Record<string, unknown> = {};
      try {
        const raw = r.extra_data;
        extra = typeof raw === "string" ? JSON.parse(raw) : (raw as Record<string, unknown>) ?? {};
      } catch { /* extra_data 없음/비JSON */ }
      const ov = (extra.old_value ?? {}) as Record<string, unknown>;
      const nv = (extra.new_value ?? {}) as Record<string, unknown>;
      return {
        time: String(r.event_time ?? ""),
        level: String(r.event_type ?? "").startsWith("update_ad_set") ? "adset" : "campaign",
        object_id: String(r.object_id ?? ""),
        object_name: String(r.object_name ?? ""),
        old_value: num(ov.old_value ?? extra.old_value),
        new_value: num(nv.new_value ?? extra.new_value),
        note: String(nv.additional_value ?? ""),
      };
    })
    .filter((ev) => ev.old_value > 0 || ev.new_value > 0);
  // 대시보드가 직접 바꾼 건은 Meta 활동 로그에 몇 분~수십 분 늦게 잡힌다(실측 2026-09-08: 9분 넘게 누락) → 우리 기록(budget_writes)을 합쳐 바로 보이게.
  // 같은 세트·같은 금액이 10분 안에 Meta 로그에도 있으면 그쪽을 쓴다(중복 방지). status 변경(mode=status)은 예산이 아니라 제외.
  const kst = (ymd: string) => encodeURIComponent(`${ymd}T00:00:00+09:00`);
  const ours = await dbRest(`budget_writes?status=eq.applied&mode=in.(now,midnight,reset)&applied_at=gte.${kst(s)}&applied_at=lt.${kst(addDays(e, 1))}&select=object_id,object_name,level,old_budget,new_budget,applied_at&limit=1000`)
    .then((r) => (r.ok ? r.json() : [])).catch(() => []) as Record<string, unknown>[];
  for (const w of ours) {
    const t = new Date(String(w.applied_at)).getTime();
    const id = String(w.object_id), nv = num(w.new_budget);
    if (w.old_budget != null && num(w.old_budget) === nv) continue;   // 같은 금액 재적용(23:45 원복 등) — Meta도 로그를 안 남기니 변경 아님
    if (events.some((ev) => ev.object_id === id && ev.new_value === nv && Math.abs(new Date(ev.time).getTime() - t) < 10 * 60_000)) continue;
    events.push({ time: new Date(t).toISOString().replace(/\.\d{3}Z$/, "+0000"), level: String(w.level), object_id: id, object_name: String(w.object_name ?? ""), old_value: num(w.old_budget), new_value: nv, note: "대시보드" });
  }
  events.sort((a, b) => b.time.localeCompare(a.time));
  return { period: { start: s, end: e }, count: events.length, events };
}

// 5분 주기 서버 수집 상태 — 최근 15분 내 수집이 있으면 sync_at, 아니면 null (cron이 멈추면 자연히 사용자 요청 방식으로 복귀)
async function syncInfo(): Promise<{ sync_at: string | null }> {
  const r = (await cacheGetAny("meta:sync:last")) as { at?: string } | null;
  return { sync_at: r?.at && Date.now() - new Date(r.at).getTime() < 15 * 60_000 ? r.at : null };
}

// 배열을 size개씩 나눈다 — IN 필터 청크 분할, DB 대량 upsert 배치 분할에 공용 사용 (2026-09-17)
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// 청크 배열을 동시 실행 수 제한 걸고 처리 — Meta 호출 폭주·Edge Function 실행시간 방어 (2026-09-17)
async function poolMap<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// test_ad_snap/test_ad_day 대량 upsert — 한 번에 다 보내면 페이로드가 커서 실패할 수 있어 500행씩 나눠 보낸다 (2026-09-17)
async function dbUpsert(table: string, onConflict: string, rows: Record<string, unknown>[]) {
  for (const part of chunk(rows, 500)) {
    await dbRest(`${table}?on_conflict=${onConflict}`, {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(part),
    });
  }
}

// 테스트 소재 수집 본체 — testads 액션(5분 캐시)과 sync(하루 첫 실행)가 같이 쓴다. test_ad_snap(현재값)·test_ad_day(일별 누적)에 보관.
// (2026-09-17) 예전엔 계정 전체 세트를 훑어(graphGetAll 6페이지=3000개 한도) 이름순 상위 200개만 썼다 — 세트가 3000개를 넘어서면서
//   ACTIVE 테스트 세트가 200개 한도에 밀려 누락되는 사고가 실사고로 확인돼, Meta 쪽에서부터 이름에 kw가 들어간 세트만 걸러 받고
//   (계정 전체를 안 훑음), ACTIVE 우선·최신순으로 정렬해 안전 상한에 걸려도 ACTIVE가 가장 늦게 잘리게 한다.
/* 굳은 세트는 Meta에 다시 안 묻는다 (2026-12-15 사용자 확정: 10일): 테스트 세트 1,387개의 2024년부터 누적 성과를 매번 통째로 물어 Meta가 request limit으로 거절했다.
   꺼져 있고 지출이 멈춘 지 10일 넘은 세트의 숫자는 더 안 바뀐다 — 10/27~12/15 기록에서 지출이 멈춘 소재 687개 전부 멈춘 뒤 7일 안에 구매·매출이 굳었다(클릭 후 7일 기여, 5일 안 99.9% · .insight-tmp/off-stable.mjs).
   굳은 세트 = 지금 ACTIVE가 아니고, 최근 10일 안에 손댄 적(updated_time)이 없고, 보관된 소재(test_ad_snap)가 있고, 그 소재 전부의 누적 지출이 10~13일 전 기록(test_ad_day)과 같다. 하나라도 기록이 없거나 다르면 새로 묻는다.
   다시 켜면 ACTIVE라 바로 새로 묻는 쪽으로 돌아온다. 굳은 세트의 소재는 보관된 숫자 그대로 내보내고 일별 기록(주간 리포트 기준선)은 하루 한 번 그 숫자로 이어 적는다.
   ponytail: 꺼진 세트에 소재를 새로 넣기만 하고 안 켜면 그 소재는 안 보인다(켜면 보임). 굳은 세트의 소재 이름을 바꿔도 반영 안 됨 */
const TESTADS_FREEZE_DAYS = 10;
function testadsFrozenSets(sets: { id: string; active: boolean }[], snaps: Record<string, unknown>[], old: Record<string, number>): Set<string> {
  const bySet = new Map<string, Record<string, unknown>[]>();
  for (const r of snaps) { const k = String(r.adset_id ?? ""); (bySet.get(k) ?? bySet.set(k, []).get(k)!).push(r); }
  return new Set(sets.filter((t) => { const a = bySet.get(t.id);
    return !t.active && !!a?.length && a.every((r) => { const o = old[String(r.ad_id)]; return typeof o === "number" && Math.abs(o - Number(r.spend ?? 0)) <= 1; }); }).map((t) => t.id));
}
async function dbAll(q: string, max = 20000): Promise<Record<string, unknown>[]> {   // PostgREST 기본 1,000행 한도 → 페이지로
  const out: Record<string, unknown>[] = [];
  for (let off = 0; off < max; off += 1000) { const r = await dbRest(`${q}&limit=1000&offset=${off}`); if (!r.ok) break; const p = await r.json() as Record<string, unknown>[]; out.push(...p); if (p.length < 1000) break; }
  return out;
}

async function fetchTestads(c: Creds, kw: string, today: string) {
  const kwRe = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  // Meta CONTAIN으로 이름에 kw가 들어간 세트만 미리 걸러 받는다 (대소문자 구분 여부는 불명확 — 최종 판정은 kwRe가 그대로 맡는다)
  const nameFilter = JSON.stringify([{ field: "name", operator: "CONTAIN", value: kw }]);
  const allSets = await graphGetAll(
    `${c.account}/adsets`,
    { fields: "id,name,effective_status,created_time,updated_time", filtering: nameFilter, limit: "500" },   // updated_time: 최근에 손댄 세트는 굳은 것으로 안 본다 (2026-12-15)
    c.token,
    20,   // 500×20=10,000개까지 페이지 — 테스트 이름 세트가 안전 상한보다 많아도 정렬 전에 다 모은다
  );
  const testSets = allSets.filter((r) => kwRe.test(String(r.name ?? "")));
  // ACTIVE 우선, 그다음 최신 생성순 — 안전 상한에 걸려 뒤가 잘려도 ACTIVE가 가장 늦게 잘린다
  testSets.sort((a, b) => {
    const aActive = a.effective_status === "ACTIVE" ? 0 : 1;
    const bActive = b.effective_status === "ACTIVE" ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return String(b.created_time ?? "").localeCompare(String(a.created_time ?? ""));
  });
  if (!testSets.length) {
    return { fetched_at: new Date().toISOString(), until: today, adset_count: 0, truncated: false, ads: [] };
  }
  // 굳은 세트 가르기 — 보관분을 못 읽으면 snaps가 비어 전부 새로 묻는다(예전 동작)
  let snaps: Record<string, unknown>[] = [], frozen = new Set<string>();
  try {
    const cutoff = new Date(Date.now() - 60 * 86400_000).toISOString();
    snaps = await dbAll(`test_ad_snap?last_seen=gte.${encodeURIComponent(cutoff)}&select=*&order=ad_id.asc`);
    const ok = `meta:testads:old:${today}`;   // 소재별 10~13일 전 누적 지출 — 하루 한 번만 만든다
    let old = await cacheGet(ok, 86400_000) as Record<string, number> | null; const firstToday = !old;
    if (!old) {
      old = {};
      for (const r of await dbAll(`test_ad_day?select=ad_id,day,spend&day=gte.${addDays(today, -TESTADS_FREEZE_DAYS - 3)}&day=lte.${addDays(today, -TESTADS_FREEZE_DAYS)}&order=day.asc,ad_id.asc`)) old[String(r.ad_id)] = num(r.spend);
      if (Object.keys(old).length) await cacheSet(ok, old);
    }
    /* 최근 10일 안에 손댄 세트(켜고 끄기·예산 등 → updated_time)도 새로 묻는다 — 잠깐 켰다 끈 사이에 아무도 화면을 안 열었으면 그때 쓴 돈을 놓치기 때문. 시각을 못 읽으면 새로 묻는 쪽 */
    const touched = (r: Record<string, unknown>) => { const t = Date.parse(String(r.updated_time ?? "")); return !(t < Date.now() - TESTADS_FREEZE_DAYS * 86400_000); };
    frozen = testadsFrozenSets(testSets.map((r) => ({ id: String(r.id), active: r.effective_status === "ACTIVE" || touched(r) })), snaps, old);
    if (firstToday && frozen.size) {   // 굳은 소재의 오늘 일별 기록·보관 기한(last_seen)은 하루 한 번 보관된 숫자로 이어 적는다
      const fz = snaps.filter((r) => frozen.has(String(r.adset_id ?? ""))), now = new Date().toISOString();
      await dbUpsert("test_ad_day", "ad_id,day", fz.map((r) => ({ ad_id: String(r.ad_id), day: today, spend: num(r.spend), purchases: num(r.purchases), value: num(r.value),
        status: String(r.status ?? ""), effective_status: String(r.effective_status ?? ""), snap_at: now })));
      await dbUpsert("test_ad_snap", "ad_id", fz.map((r) => ({ ad_id: String(r.ad_id), last_seen: now })));
    }
  } catch { frozen = new Set(); }
  const SAFE_MAX = 1500;   // 폭주 방지용 안전 상한 (정상 운영에서는 안 걸릴 정도로 넉넉히) — 2026-09-17. 새로 묻는 세트에만 건다 (2026-12-15)
  const freshSets = testSets.filter((r) => !frozen.has(String(r.id))), boundedSets = freshSets.slice(0, SAFE_MAX);
  const setName = new Map(testSets.map((r) => [String(r.id), String(r.name ?? "")]));   // 이름은 굳은 세트 것도
  const setIds = boundedSets.map((r) => String(r.id));

  const idChunks = chunk(setIds, 150);   // IN 필터 값 개수·URL 길이 방어 — 청크별로 나눠 호출 (2026-09-17)
  const insParams = {
    time_range: JSON.stringify({ since: "2024-01-01", until: today }),
    level: "ad",
    fields: "ad_id,adset_id,spend,actions,action_values,impressions,reach,frequency,inline_link_clicks,video_thruplay_watched_actions",   // 퍼널 진단(2026-09-12): 노출·도달·빈도·링크 클릭·ThruPlay (+actions 안의 3초 재생·랜딩 도착·장바구니)
    action_attribution_windows: JSON.stringify(["7d_click", "default"]),   // 구매·전환값 = 클릭 후 7일 (2026-10-27 사용자: 테스트 소재는 조회 기여 제외)
    limit: "500",
  };
  // 청크마다 동시 3개까지만 실행 (2026-09-17)
  const none: Record<string, unknown>[] = [];
  const [adRows, insRows] = !setIds.length ? [none, none] : await Promise.all([
    poolMap(idChunks, 3, (ids) =>
      graphGetAll(`${c.account}/ads`, {
        fields: "id,name,status,effective_status,created_time,adset_id",
        filtering: JSON.stringify([{ field: "adset.id", operator: "IN", value: ids }]),
        limit: "500",
      }, c.token)
    ).then((chunks) => chunks.flat()),
    // insights의 adset.id IN 필터가 거부되면 무필터 전체를 받아 서버에서 거른다 (성과 누락 방지) — 폴백은 청크마다가 아니라 전체 한 번만
    // 단, 레이트리밋 에러는 그대로 다시 던져서 바깥 cooldown 처리로 넘긴다 — 필터 거부와 달리 삼키면 안 됨 (2026-09-17)
    poolMap(idChunks, 3, (ids) =>
      graphGetAll(`${c.account}/insights`, { ...insParams, filtering: JSON.stringify([{ field: "adset.id", operator: "IN", value: ids }]) }, c.token)
    ).then((chunks) => chunks.flat())
      .catch((e) => {
        if (isRateLimit(e)) throw e;
        return graphGetAll(`${c.account}/insights`, insParams, c.token, 12);
      }),
  ]);

  const freshIds = new Set(setIds);
  const metric = new Map(insRows
    .filter((r) => freshIds.has(String(r.adset_id ?? "")))
    .map((r) => [String(r.ad_id ?? ""), r]));
  const regDate = (ct: string) => {
    const d = new Date(ct);
    return isNaN(d.getTime()) ? "" : new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(d);
  };
  const ads = adRows.map((a) => {
    const id = String(a.id ?? "");
    const m = metric.get(id);
    return {
      id,
      name: String(a.name ?? ""),
      adset_id: String(a.adset_id ?? ""),
      adset_name: setName.get(String(a.adset_id ?? "")) ?? "",
      status: String(a.status ?? ""),                       // 소재 자체 스위치
      effective_status: String(a.effective_status ?? ""),   // 실제 상태 (상위 꺼짐·검토중·거부 포함)
      created_time: String(a.created_time ?? ""),
      reg_date: regDate(String(a.created_time ?? "")),
      spend: m ? num(m.spend) : 0,
      purchases: m ? pickPurchase(m.actions, "7d_click") : 0,
      value: m ? pickPurchase(m.action_values, "7d_click") : 0,
      // 퍼널: imp 노출 · clicks 링크 클릭 · v3 3초 재생(영상만 값이 있음) · thru ThruPlay(15초 또는 끝) · lpv 랜딩 도착 · atc 장바구니 · freq 빈도
      imp: m ? num(m.impressions) : 0, reach: m ? num(m.reach) : 0, freq: m ? num(m.frequency) : 0,
      clicks: m ? num(m.inline_link_clicks) : 0,
      v3: m ? pickAct(m.actions, ["video_view"]) : 0,
      thru: m ? pickAct(m.video_thruplay_watched_actions, ["video_view"]) : 0,
      lpv: m ? pickAct(m.actions, ["omni_landing_page_view", "landing_page_view"]) : 0,
      atc: m ? pickAct(m.actions, ["omni_add_to_cart", "add_to_cart", "offsite_conversion.fb_pixel_add_to_cart"]) : 0,
    };
  });

  const ofSnap = (s: Record<string, unknown>) => ({
    id: String(s.ad_id), name: String(s.name ?? ""),
    adset_id: String(s.adset_id ?? ""), adset_name: String(s.adset_name ?? ""),
    status: String(s.status ?? ""), effective_status: String(s.effective_status ?? ""),
    created_time: "", reg_date: String(s.reg_date ?? ""),
    spend: num(s.spend), purchases: num(s.purchases), value: num(s.value),
    // 퍼널 — funnel_at 없는 옛 보관분은 필드를 아예 안 넣어 클라이언트가 '퍼널 데이터 없음'으로 구분
    ...(s.funnel_at ? { imp: num(s.imp), reach: num(s.reach), freq: num(s.freq), clicks: num(s.clicks), v3: num(s.v3), thru: num(s.thru), lpv: num(s.lpv), atc: num(s.atc) } : {}),
  });
  const frozenAds = snaps.filter((s) => frozen.has(String(s.adset_id ?? ""))).map((s) => ({ ...ofSnap(s), adset_name: setName.get(String(s.adset_id ?? "")) ?? String(s.adset_name ?? "") }));
  let goneAds: Record<string, unknown>[] = [];
  try {
    if (ads.length) {
      await dbUpsert("test_ad_snap", "ad_id", ads.map((a) => ({
        ad_id: a.id, name: a.name, adset_id: a.adset_id, adset_name: a.adset_name,
        status: a.status, effective_status: a.effective_status, reg_date: a.reg_date,
        spend: a.spend, purchases: a.purchases, value: a.value,
        imp: a.imp, reach: a.reach, freq: a.freq, clicks: a.clicks, v3: a.v3, thru: a.thru, lpv: a.lpv, atc: a.atc, funnel_at: new Date().toISOString(),   // 퍼널도 보관 (2026-09-17)
        last_seen: new Date().toISOString(),   // first_seen은 최초 삽입 때만 (본문에서 제외)
      })));
      // 일별 누적 스냅샷 (주간 리포트) — 같은 날은 덮어쓰기 → 하루 1행
      await dbUpsert("test_ad_day", "ad_id,day", ads.map((a) => ({ ad_id: a.id, day: today, spend: a.spend, purchases: a.purchases, value: a.value,
        status: a.status, effective_status: a.effective_status, snap_at: new Date().toISOString() })));
    }
    const liveIds = new Set([...ads.map((a) => a.id), ...frozenAds.map((a) => a.id)]);
    goneAds = snaps
      .filter((s) => !liveIds.has(String(s.ad_id)))
      .map((s) => ({ ...ofSnap(s), gone: true, gone_since: String(s.last_seen ?? "") }));
  } catch { /* 보관 실패해도 본 목록은 정상 반환 */ }

  const body = {
    fetched_at: new Date().toISOString(),
    until: today,
    adset_count: testSets.length,
    fresh_sets: setIds.length, frozen_sets: frozen.size,   // 새로 물은 세트 · 보관된 숫자를 쓴 세트 (2026-12-15)
    truncated: freshSets.length > boundedSets.length,   // 안전 상한(1500)에 걸렸을 때만 true (2026-09-17)
    ads: [...ads, ...frozenAds, ...goneAds],
  };
  return body;
}

// 내 소재 성과 본문 — mycre 액션과 5분 수집(sync, 하루 두 번)이 같이 쓴다. 지출 금액은 내보낸다(2026-09-22 사용자 결정: 비중 대신 금액). 전환값(매출)·예산·마진은 넣지 말 것
/* 내 소재 성과에 보여줄 캠페인 (2026-09-21 사용자 요청) — 관리자가 고른 캠페인 안의 세트·광고만 마케터에게 보인다. shared_state 'mycre_cfg' { campaigns: [{id,name}] } */
async function mycreCamps(): Promise<{ id: string; name: string }[]> {
  const r = await dbRest("shared_state?key=eq.mycre_cfg&select=data");
  const d = r.ok ? ((await r.json()) as Record<string, unknown>[])[0]?.data as Record<string, unknown> | undefined : undefined;
  return (((d?.campaigns ?? []) as Record<string, unknown>[])).map((x) => ({ id: String(x.id ?? ""), name: String(x.name ?? "") })).filter((x) => /^\d{5,25}$/.test(x.id)).slice(0, 50);
}
/* 주력 소재 기준 (2026-09-21) — 지출 상위 몇 %(top)·ROAS·구매. (처음엔 '지출 비중 6%↑'였는데 살아남은 소재가 142개면 1등도 4%대라 아무도 안 걸림 → 개수에 흔들리지 않게 순위 기준으로) 관리자만 바꾼다 (mycre_cfg.ace). 기준 숫자는 서버에만 있고 화면에는 '주력/효율 애매' 표시만 내려간다 */
type AceRule = { top: number; roas: number; pur: number };
const ACE_DEFAULT: AceRule = { top: 20, roas: 3, pur: 5 };
async function mycreAce(): Promise<AceRule> {
  const r = await dbRest("shared_state?key=eq.mycre_cfg&select=data");
  const a = (r.ok ? ((await r.json()) as Record<string, unknown>[])[0]?.data as Record<string, unknown> | undefined : undefined)?.ace as Record<string, unknown> | undefined;
  const n = (v: unknown, d: number, lo: number, hi: number) => { const x = Number(v); return isFinite(x) && x >= lo && x <= hi ? x : d; };
  return { top: n(a?.top, ACE_DEFAULT.top, 1, 100), roas: n(a?.roas, ACE_DEFAULT.roas, 0, 100), pur: n(a?.pur, ACE_DEFAULT.pur, 0, 100000) };
}
const mycreKey = (today: string, camps: { id: string }[], ace: AceRule = ACE_DEFAULT, range: MyRange | null = null) => { let h = 5381; for (const ch of camps.map((x) => x.id).sort().join(",") + `|${ace.top}|${ace.roas}|${ace.pur}`) h = ((h << 5) + h + ch.charCodeAt(0)) >>> 0; return `meta:mycre:v15:${today}:${camps.length}-${h.toString(36)}:${range ? range.since + "_" + range.until : "all"}`; };
/* 내 소재 성과의 기간 (2026-09-22 사용자 요청: 누적 대신 오늘·어제·최근 7/14/30일·직접 설정) — 최근 N일은 광고관리자·Meta와 같이 오늘을 빼고 센다 */
type MyRange = { since: string; until: string; label: string };
function mycreRange(url: URL, today: string): MyRange {
  const p = url.searchParams.get("preset") ?? "last_7d";
  const ymd = (k: string) => { const v = url.searchParams.get(k) ?? ""; return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : ""; };
  if (p === "today") return { since: today, until: today, label: "오늘" };
  if (p === "upload60") return { since: addDays(today, -59), until: today, label: "최근 60일 업로드" };   // 날짜별 소재 화면 (2026-10-27) — 60일 안에 올린 광고의 업로드 이후 누적. 서버가 60일 넘게 꺼진 광고는 안 주므로 이 한 벌로 모든 업로드 기간을 덮는다
  if (p === "yesterday") { const y = addDays(today, -1); return { since: y, until: y, label: "어제" }; }
  if (p === "custom") { let a = ymd("since"), b = ymd("until"); if (a && b) { if (a > b) [a, b] = [b, a]; if (b > today) b = today; if (a < addDays(b, -400)) a = addDays(b, -400); return { since: a, until: b, label: `${a} ~ ${b}` }; } }
  const n = p === "last_14d" ? 14 : p === "last_30d" ? 30 : 7;
  return { since: addDays(today, -n), until: addDays(today, -1), label: `최근 ${n}일` };
}
// 지정 캠페인 안의 광고 전부 + 그 기간 성과 (range 없으면 등록 이후 누적 — 일별 스냅샷용) (fetchTestads와 같은 모양) — 꺼진 지 오래된 것은 빼고: 켜져 있거나 최근 60일 안에 만든 것
async function fetchCampAds(c: Creds, campIds: string[], today: string, range: MyRange | null = null, all = false) {   // all = 캠페인을 안 가리고 계정 전체 (일본 계정 — 2026-12-08)
  type R = Record<string, unknown>;
  const filt: Record<string, string> = all ? {} : { filtering: JSON.stringify([{ field: "campaign.id", operator: "IN", value: campIds }]) };
  const [adRows, insRows] = await Promise.all([
    graphGetAll(`${c.account}/ads`, { fields: "id,name,status,effective_status,created_time,adset_id,adset{name},campaign{name},creative{id,video_id,image_hash}", ...filt, limit: "500" }, c.token, 20),
    graphGetAll(`${c.account}/insights`, { time_range: JSON.stringify(range ? { since: range.since, until: range.until } : { since: "2024-01-01", until: today }), level: "ad", ...filt, limit: "500", action_attribution_windows: JSON.stringify(["7d_click", "default"]),
      fields: "ad_id,spend,actions,action_values,impressions,reach,frequency,inline_link_clicks,video_thruplay_watched_actions" }, c.token, 20),
  ]);
  const metric = new Map(insRows.map((r) => [String(r.ad_id ?? ""), r]));
  const cutoff = addDays(today, -60);
  const regDate = (ct: string) => { const d = new Date(ct); return isNaN(d.getTime()) ? "" : new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(d); };
  return adRows.map((a) => {
    const m = metric.get(String(a.id ?? ""));
    return {
      id: String(a.id ?? ""), name: String(a.name ?? ""), adset_id: String(a.adset_id ?? ""), adset_name: String(((a.adset ?? {}) as R).name ?? ""), camp: String(((a.campaign ?? {}) as R).name ?? ""),
      // 소재 식별 = 실제 영상·이미지 (광고를 복사하면 creative id는 새로 생기기도 해서 미디어로 묶는다)
      mkey: String(((a.creative ?? {}) as R).video_id ?? "") ? "v:" + String(((a.creative ?? {}) as R).video_id) : String(((a.creative ?? {}) as R).image_hash ?? "") ? "i:" + String(((a.creative ?? {}) as R).image_hash) : "",
      is_video: !!((a.creative ?? {}) as R).video_id,
      status: String(a.status ?? ""), effective_status: String(a.effective_status ?? ""), reg_date: regDate(String(a.created_time ?? "")),
      spend: m ? num(m.spend) : 0, purchases: m ? pickPurchase(m.actions) : 0, value: m ? pickPurchase(m.action_values) : 0,
      purchases_7d: m ? pickPurchase(m.actions, "7d_click") : 0, value_7d: m ? pickPurchase(m.action_values, "7d_click") : 0,   // 클릭 후 7일 — 날짜별 소재·일별 스냅샷 (2026-10-27 사용자: 조회 제외)
      imp: m ? num(m.impressions) : 0, freq: m ? num(m.frequency) : 0, clicks: m ? num(m.inline_link_clicks) : 0,
      v3: m ? pickAct(m.actions, ["video_view"]) : 0, lpv: m ? pickAct(m.actions, ["omni_landing_page_view", "landing_page_view"]) : 0,
      atc: m ? pickAct(m.actions, ["omni_add_to_cart", "add_to_cart", "offsite_conversion.fb_pixel_add_to_cart"]) : 0,
    } as R;
  }).filter((a) => a.effective_status === "ACTIVE" || String(a.reg_date) >= cutoff);
}
// 일별 누적 스냅샷 (추세·'식는 중'용) — 지정 캠페인의 켜져 있는 광고를 등록 이후 누적으로. 5분 수집이 12시간마다 부른다 (화면 요청은 기간 성과라 여기에 적으면 안 된다)
async function snapshotCampAds(c: Creds, campIds: string[], today: string) {
  const onNow = (await fetchCampAds(c, campIds, today, null)).filter((a) => a.effective_status === "ACTIVE");
  if (onNow.length) await dbUpsert("test_ad_day", "ad_id,day", onNow.map((a) => ({ ad_id: String(a.id), day: today, spend: num(a.spend), purchases: num(a.purchases_7d), value: num(a.value_7d),   // 스냅샷은 모두 클릭7일 (2026-10-27)
    status: String(a.status ?? ""), effective_status: "ACTIVE", snap_at: new Date().toISOString() })));
}
/* 꺼진 날짜 (2026-12-04 사용자 요청: 광고 소재 현황에서 꺼진 소재에 꺼진 날짜) — Meta 활동 로그의 켜기/끄기 이벤트(update_ad_set_run_status · update_ad_run_status)를
   조금씩 이어 받아 shared_state 'set_off_dates' { upto, off: { 세트·광고 id: 마지막으로 끈 시각(UTC ISO) } } 에 쌓는다. 다시 켜면 지운다.
   한 번에 최대 steps 구간(구간 = 3일, 활동 로그가 페이지 상한에 걸리면 반으로 줄여 다시)만 나아간다 — 처음엔 62일 전부터 따라잡고, 그 뒤엔 매번 '지난번 이후'만 받는다.
   캠페인을 통째로 끈 경우는 세트 이벤트가 없어 날짜가 안 붙는다. */
const OFF_PAGES = 10;
type Reon = Record<string, { at: string; off: string }>;   // 다시 켠 기록 (2026-12-08 재테스트중 표시) — 꺼져 있던 걸 켠 시각(at)과 그 전에 꺼진 시각(off). 다시 끄면 지운다
async function offDatesAdvance(c: Creds, steps = 2, reset = false): Promise<{ off: Record<string, string>; reon: Reon; upto: string; caught: boolean }> {
  const offKey = acctOf() ? `set_off_dates_${acctOf()}` : "set_off_dates";   // 일본 계정은 따로 — 진행 위치(upto)를 같이 쓰면 국내 기록이 건너뛰어진다
  const r0 = reset ? null : await dbRest(`shared_state?key=eq.${offKey}&select=data`);   // reset: 저장분을 버리고 88일 전부터 다시 (규칙이 바뀌었을 때)
  const st = ((r0 && r0.ok ? (await r0.json())[0]?.data : null) ?? {}) as { upto?: string; off?: Record<string, string>; reon?: Reon };
  const off = { ...(st.off ?? {}) }, reon: Reon = { ...(st.reon ?? {}) }, now = Date.now();
  let upto = st.upto ? Date.parse(st.upto) : now - (reset ? 88 : 62) * 86400_000, moved = false;
  for (let i = 0; i < steps && upto < now - 60_000; i++) {
    const from = upto - 10 * 60_000;   // 10분 겹쳐 받는다 (같은 이벤트를 두 번 얹어도 결과는 같다)
    let to = Math.min(now, from + 3 * 86400_000), rows: Record<string, unknown>[] = [];
    for (let k = 0; k < 4; k++) {
      rows = await graphGetAll(`${c.account}/activities`, { fields: "event_type,event_time,object_id,extra_data", since: String(Math.floor(from / 1000)), until: String(Math.ceil(to / 1000)), limit: "500" }, c.token, OFF_PAGES);
      if (rows.length < OFF_PAGES * 500) break;   // 상한에 걸리면 오래된 쪽이 잘린다(최신순) → 구간을 반으로
      to = from + Math.max(3600_000, Math.floor((to - from) / 2));
    }
    const ev = rows.filter((x) => /^update_(ad_set|ad)_run_status$/.test(String(x.event_type ?? ""))).map((x) => {
      let nv = 0; try { const raw = x.extra_data; const extra = typeof raw === "string" ? JSON.parse(raw) : (raw as Record<string, unknown>) ?? {}; nv = num(((extra.run_status ?? {}) as Record<string, unknown>).new_value); } catch { /* 없음 */ }
      return { t: Date.parse(String(x.event_time ?? "")), id: String(x.object_id ?? ""), on: nv === 1 };
    }).filter((x) => x.id && !isNaN(x.t)).sort((a, b) => a.t - b.t);   // 오래된 것부터 얹어 마지막 상태가 남게
    for (const e of ev) {   // 켬: 꺼진 기록이 있을 때만 '다시 켬'으로 옮긴다(겹쳐 받은 같은 이벤트가 또 와도 그대로) · 끔: 꺼진 시각을 적고 다시 켠 기록은 지움
      if (e.on) { if (off[e.id]) { reon[e.id] = { at: new Date(e.t).toISOString(), off: off[e.id] }; delete off[e.id]; } }
      else { off[e.id] = new Date(e.t).toISOString(); delete reon[e.id]; }
    }
    upto = to; moved = true;
  }
  if (moved) {
    const old = now - 120 * 86400_000; for (const [k, v] of Object.entries(off)) if (Date.parse(v) < old) delete off[k];
    for (const [k, v] of Object.entries(reon)) if (Date.parse(v.at) < old) delete reon[k];
    const ver = new Date().toISOString();
    await dbRest("shared_state?on_conflict=key", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ key: offKey, data: { upto: new Date(upto).toISOString(), off, reon }, ver, updated_by: "meta-ads", updated_at: ver }) });
  }
  return { off, reon, upto: new Date(upto).toISOString(), caught: upto >= now - 60_000 };
}
/* 시즌 상품 관리 (2026-12-17 사용자 요청: 재진행·시즌 상품을 계절별로 보고, 광고 켠 횟수·작년 광고 효율을 한 줄로)
   세트 × 주(월요일 시작) 지출·클릭 7일 구매·전환값을 2024-12-30 주부터 shared_state 'season_ads'에 쌓는다 — { upto: 다음에 굳힐 주 번호, sets: [[id, 이름]], rows: [[주, 세트 순번, 지출, 구매, 전환값]] }.
   끝난 지 8일 넘은 주만 굳혀 저장(클릭 7일 기여가 다 들어온 뒤) · 그 뒤 주는 매번 새로 받아 응답에만 얹는다. 한 번에 steps 구간(4주)씩만 따라잡는다 — 처음엔 여러 번 불러야 끝까지 온다.
   지운·보관한 세트도 포함(작년 세트는 대부분 지워져 있다). */
const SEASON_BASE = "2024-12-30", SEASON_CHUNK = 4;
const SEASON_ST = ["ACTIVE", "PAUSED", "DELETED", "ARCHIVED", "CAMPAIGN_PAUSED", "IN_PROCESS", "WITH_ISSUES"];
const seasonWeekOf = (day: string) => Math.floor((Date.parse(`${day}T12:00:00Z`) - Date.parse(`${SEASON_BASE}T12:00:00Z`)) / (7 * 86400_000));
async function seasonFetch(c: Creds, w0: number, w1: number, today: string): Promise<[number, string, string, number, number, number][]> {   // [주, 세트 id, 이름, 지출, 구매, 전환값]
  const since = addDays(SEASON_BASE, w0 * 7), end = addDays(SEASON_BASE, w1 * 7 + 6), until = end > today ? today : end;
  const rows = await graphGetAll(`${c.account}/insights`, { level: "adset", time_increment: "7", time_range: JSON.stringify({ since, until }),
    filtering: JSON.stringify([{ field: "adset.effective_status", operator: "IN", value: SEASON_ST }]),
    action_attribution_windows: JSON.stringify(["7d_click", "default"]), fields: "adset_id,adset_name,spend,actions,action_values", limit: "500" }, c.token, 40);
  return rows.map((r) => [seasonWeekOf(String(r.date_start ?? since)), String(r.adset_id ?? ""), String(r.adset_name ?? ""), Math.round(num(r.spend)), pickPurchase(r.actions, "7d_click"), Math.round(pickPurchase(r.action_values, "7d_click"))] as [number, string, string, number, number, number])
    .filter((r) => r[1] && r[3] > 0);
}
async function seasonHist(c: Creds, today: string, steps: number) {
  type St = { upto?: number; sets?: [string, string][]; rows?: number[][] };
  const r0 = await dbRest("shared_state?key=eq.season_ads&select=data");
  const st = ((r0.ok ? (await r0.json())[0]?.data : null) ?? {}) as St;
  const sets = [...(st.sets ?? [])], rows = [...(st.rows ?? [])], idx = new Map(sets.map((x, i) => [x[0], i]));
  const put = (list: number[][], f: [number, string, string, number, number, number][]) => { for (const [w, id, name, sp, p, v] of f) {
    let i = idx.get(id); if (i == null) { i = sets.length; sets.push([id, name]); idx.set(id, i); } else if (name) sets[i][1] = name;   // 이름은 가장 최근 것
    list.push([w, i, sp, p, v]); } };
  const last = seasonWeekOf(addDays(today, -14));   // 이 주까지는 끝난 지 8일이 넘었다 (주 끝 = 시작 + 6)
  let upto = st.upto ?? 0, moved = false;
  for (let k = 0; k < steps && upto <= last; k++) {
    const w1 = Math.min(upto + SEASON_CHUNK - 1, last);
    put(rows, await seasonFetch(c, upto, w1, today)); upto = w1 + 1; moved = true;
  }
  if (moved) { const ver = new Date().toISOString();
    const r = await dbRest("shared_state?on_conflict=key", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ key: "season_ads", data: { upto, sets, rows }, ver, updated_by: "meta-ads", updated_at: ver }) });
    if (!r.ok) throw new Error(`시즌 기록 저장 실패 ${r.status}`); }
  const caught = upto > last, all = [...rows];
  let live: [string, string][] = [], off: Record<string, string> = {};
  const born: Record<string, string> = {};   // 세트 id → 만든 날(한국 날짜). 최근 200일 안에 만든, 지우지 않은 세트만
  let partial = "";
  if (caught) try {   // 다 따라잡은 뒤에만: 아직 안 굳힌 최근 주 + 지금 켜진 세트 + 꺼진 날짜. Meta가 못 주면 쌓아 둔 기록만이라도 (partial)
    const since = addDays(today, -200);
    const [tail, on, made, od] = await Promise.all([seasonFetch(c, upto, seasonWeekOf(today), today),
      graphGetAll(`${c.account}/adsets`, { fields: "id,name", limit: "500", filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: ["ACTIVE"] }]) }, c.token, 6),
      graphGetAll(`${c.account}/adsets`, { fields: "id,created_time", limit: "500", filtering: JSON.stringify([{ field: "created_time", operator: "GREATER_THAN", value: Math.floor(Date.parse(`${since}T00:00:00+09:00`) / 1000) }]) }, c.token, 14),   // 만든 날(born, 2026-12-18 '처음 켠 날짜') — 지우지 않은 세트만 온다
      dbRest("shared_state?key=eq.set_off_dates&select=data")]);
    put(all, tail);
    live = on.map((x) => [String(x.id), String(x.name ?? "")] as [string, string]);
    for (const x of made) { const t = Date.parse(String(x.created_time ?? "")), d = isNaN(t) ? "" : new Date(t + 9 * 3600_000).toISOString().slice(0, 10); if (d >= since) born[String(x.id)] = d; }
    const o = ((od.ok ? (await od.json())[0]?.data?.off : null) ?? {}) as Record<string, string>;
    for (const [id] of sets) if (o[id]) off[id] = o[id];
  } catch (e) { if (isRateLimit(e)) throw e; partial = String((e as Error)?.message ?? e).slice(0, 160); }
  return { base: SEASON_BASE, upto, caught, sets, rows: all, live, off, born, ...(partial ? { partial } : {}), fetched_at: new Date().toISOString() };
}
async function buildMycre(c: Creds, today: string, camps: { id: string; name: string }[] = [], ace: AceRule = ACE_DEFAULT, range: MyRange | null = null, all = false) {
  type R = Record<string, unknown>;
  let ads: R[];
  if (camps.length || all) {
    ads = await fetchCampAds(c, camps.map((x) => x.id), today, range, all);
  } else {
  const tk = `meta:testads:test:${today}`;
  let t = (await cacheGet(tk, 15 * 60 * 1000)) as { ads: R[] } | null;
  if (!t) { t = await fetchTestads(c, "test", today) as { ads: R[] }; await cacheSet(tk, t); }
  ads = (t.ads ?? []).map((a) => ({ ...a })) as R[];

  // 테스트가 끝난(세트명에서 test를 뗀) 소재 중 마지막에 켜져 있던 것 — 지금도 도는지와 현재 누적 성과를 Meta에서 다시 받는다. 실패하면 보관분 그대로
  const goneOn = ads.filter((a) => a.gone && a.effective_status === "ACTIVE").map((a) => String(a.id));
  if (goneOn.length) {
    try {
      const live = (await poolMap(chunk(goneOn, 50), 3, (ids) => graphGetAll(`${c.account}/ads`, {
        filtering: JSON.stringify([{ field: "id", operator: "IN", value: ids }]), limit: "100",
        fields: 'id,effective_status,adset{name},insights.date_preset(maximum).action_attribution_windows(["7d_click","default"]){spend,actions,action_values,impressions,frequency,inline_link_clicks}',   // 구매·전환값 = 클릭7일 (테스트 소재와 같은 기준, 2026-10-27)
      }, c.token))).flat();
      const byId = new Map(live.map((r) => [String(r.id), r]));
      for (const a of ads) {
        const l = byId.get(String(a.id)); if (!a.gone) continue;
        if (!l) { a.effective_status = "DELETED"; continue; }   // Meta에 더는 없음
        a.effective_status = String(l.effective_status ?? ""); a.adset_name = String(((l.adset ?? {}) as R).name ?? a.adset_name);
        const m = (((l.insights ?? {}) as R).data as R[] | undefined)?.[0];
        if (m) { a.spend = num(m.spend); a.purchases = a.purchases_7d = pickPurchase(m.actions, "7d_click"); a.value = a.value_7d = pickPurchase(m.action_values, "7d_click"); a.imp = num(m.impressions); a.freq = num(m.frequency); a.clicks = num(m.inline_link_clicks);
          a.v3 = pickAct(m.actions, ["video_view"]); a.lpv = pickAct(m.actions, ["omni_landing_page_view", "landing_page_view"]); a.atc = pickAct(m.actions, ["omni_add_to_cart", "add_to_cart", "offsite_conversion.fb_pixel_add_to_cart"]); }
      }
    } catch (e) { if (isRateLimit(e)) throw e; }
    // 테스트가 끝나면 fetchTestads의 일별 스냅샷이 멈춘다 → 계속 도는 소재는 여기서 이어 적어 '최근 7일 추세·식는 중'이 끊기지 않게
    const onNow = ads.filter((a) => a.gone && a.effective_status === "ACTIVE");
    if (onNow.length) await dbUpsert("test_ad_day", "ad_id,day", onNow.map((a) => ({ ad_id: String(a.id), day: today, spend: num(a.spend), purchases: num(a.purchases), value: num(a.value),
      status: String(a.status ?? ""), effective_status: "ACTIVE", snap_at: new Date().toISOString() }))).catch(() => {});
  }
  if (range) {   // 성과만 그 기간 것으로 (계정 전체를 광고 단위로 한 번 — 기간 안에 돈 광고만 행이 온다)
    const ins = await graphGetAll(`${c.account}/insights`, { time_range: JSON.stringify({ since: range.since, until: range.until }), level: "ad", limit: "500", action_attribution_windows: JSON.stringify(["7d_click", "default"]),
      fields: "ad_id,spend,actions,action_values,impressions,frequency,inline_link_clicks" }, c.token, 20);
    const byAd = new Map(ins.map((r) => [String(r.ad_id ?? ""), r]));
    for (const a of ads) { const m = byAd.get(String(a.id));
      a.spend = m ? num(m.spend) : 0; a.purchases = m ? pickPurchase(m.actions) : 0; a.value = m ? pickPurchase(m.action_values) : 0; a.purchases_7d = m ? pickPurchase(m.actions, "7d_click") : 0; a.value_7d = m ? pickPurchase(m.action_values, "7d_click") : 0; a.imp = m ? num(m.impressions) : 0; a.freq = m ? num(m.frequency) : 0; a.clicks = m ? num(m.inline_link_clicks) : 0;
      a.v3 = m ? pickAct(m.actions, ["video_view"]) : 0; a.lpv = m ? pickAct(m.actions, ["omni_landing_page_view", "landing_page_view"]) : 0; a.atc = m ? pickAct(m.actions, ["omni_add_to_cart", "add_to_cart", "offsite_conversion.fb_pixel_add_to_cart"]) : 0; }
  }
  }   // (지정 캠페인 없음 = 테스트 소재 전체 경로 끝)

  const [stR, crR, mkR, aiR] = await Promise.all([
    dbRest("ad_test_state?select=ad_id,hidden,verdict,verdict_at,asset_req_at,asset_done_at"),
    dbRest("creatives?select=ad_id,adset_id,maker,file_name,kind,product_name&ad_id=not.is.null&limit=5000"),
    dbRest("shared_state?key=eq.makers&select=data"),
    dbRest("shared_state?key=in.(video_tags,test_report_ai)&select=key,data"),
  ]);
  const state = new Map(((stR.ok ? await stR.json() : []) as R[]).map((r) => [String(r.ad_id), r]));
  const cre = (crR.ok ? await crR.json() : []) as R[];
  const creAd = new Map(cre.map((r) => [String(r.ad_id), r])), creSet = new Map(cre.filter((r) => r.adset_id && r.maker).map((r) => [String(r.adset_id), r]));
  const mkRows = (mkR.ok ? await mkR.json() : []) as R[];
  const manual = ((mkRows[0]?.data ?? {}) as R).sets as Record<string, string> | undefined ?? {};
  const KEY = /^[a-z0-9_]{1,30}$/;
  // 만든 사람 — 화면 admgrMakerOf와 같은 순서: 수동 지정 → 등록 기록 → (CBO 복사본: 같은 이름 원본의 기록) → 이름 규칙('다나' = dana, 나머지 dohee)
  const baseName = (n: unknown) => String(n ?? "").normalize("NFC").replace(/\s*-\s*사본(\s*\d+)?\s*$/, "").trim();
  const manualAds = (((mkRows[0]?.data ?? {}) as R).ads ?? {}) as Record<string, string>;   // 광고 단위 지정 (2026-09-22: 내 소재 성과에서 '만든 사람 바꾸기') — 세트 지정보다 먼저
  const known = (a: R) => { const w = manualAds[String(a.id)]; if (w && KEY.test(w)) return w; const v = manual[String(a.adset_id)]; if (v && KEY.test(v)) return v; return String(creAd.get(String(a.id))?.maker ?? creSet.get(String(a.adset_id))?.maker ?? ""); };
  const byName = new Map<string, string>(); for (const a of ads) { const k = known(a); if (k && !byName.has(baseName(a.name))) byName.set(baseName(a.name), k); }
  const makerOf = (a: R) => known(a) || byName.get(baseName(a.name)) || ((String(a.adset_name ?? "") + " " + String(a.name ?? "")).normalize("NFC").includes("다나") ? "dana" : "dohee");

  /* 소재 한 개의 전체 생애로 묶기 (2026-09-22): 같은 영상·이미지를 쓰는 광고는 테스트 세트에 있든 CBO 복사본이든 한 소재.
     성과는 합치고, 상태는 하나라도 켜져 있으면 '도는 중', 대표(제목·미리보기·추세) = 켜져 있는 것 중 지출이 가장 큰 광고. 미디어 식별자가 없으면(캠페인 미지정 경로) 광고 하나가 그대로 한 소재 */
  const aiRows = (aiR.ok ? await aiR.json() : []) as R[];
  const aiOf = (k: string) => (((aiRows.find((x) => x.key === k)?.data ?? {}) as R).tags ?? {}) as Record<string, R>;
  const vtags = aiOf("video_tags"), itags = aiOf("test_report_ai");
  for (const a of ads) a._maker = makerOf(a);
  const groups = new Map<string, R[]>();
  for (const a of ads) { const k = String(a.mkey || "ad:" + String(a.id)); (groups.get(k) ?? groups.set(k, []).get(k)!).push(a); }
  ads = [...groups.entries()].map(([k, M]) => {
    const on = M.filter((m) => m.effective_status === "ACTIVE");
    const lead = (on.length ? on : M).slice().sort((x, y) => num(y.spend) - num(x.spend))[0];
    const g: R = { ...lead, mkey: k, _m: M, effective_status: on.length ? "ACTIVE" : lead.effective_status, gone: M.every((m) => !!m.gone),
      reg_date: M.map((m) => String(m.reg_date ?? "")).filter(Boolean).sort()[0] ?? "" };
    const noFunnel = M.every((m) => m.imp == null);
    for (const f of ["spend", "purchases", "value", "purchases_7d", "value_7d", "imp", "clicks", "v3", "lpv", "atc"]) g[f] = M.reduce((s0, m) => s0 + num(m[f]), 0);
    if (noFunnel) delete g.imp;
    g._maker = (M.find((m) => known(m)) ?? lead)._maker;
    return g;
  });

  // 일별 스냅샷 → 최근 7일 ROAS·일별 ROAS (비율만 내보낸다)
  const since = [addDays(today, -8), "2026-10-27"].sort()[1], dayRows: R[] = [];   // 10/27 전 스냅샷은 기본 창 기준이라 제외
  for (let off = 0; off < 20000; off += 1000) {
    const r = await dbRest(`test_ad_day?select=ad_id,day,spend,value,purchases&day=gte.${since}&order=day.asc&limit=1000&offset=${off}`);
    if (!r.ok) break; const page = await r.json() as R[]; dayRows.push(...page); if (page.length < 1000) break;
  }
  const days = new Map<string, R[]>(); for (const r of dayRows) { const k = String(r.ad_id); (days.get(k) ?? days.set(k, []).get(k)!).push(r); }
  const from = addDays(today, -7);
  const trendOf = (a: R) => {
    const L = days.get(String(a.id)); if (!L || L.length < 3) return null;
    const last = L[L.length - 1], cum = { spend: num(last.spend), value: num(last.value) };   // 누적 = 가장 최근 스냅샷 (a.spend는 고른 기간의 값)
    let base: R | null = null; for (const r of L) if (String(r.day) <= from) base = r;
    const pts = L.filter((r) => String(r.day) > from).map((r) => ({ spend: num(r.spend), value: num(r.value) }));
    let prev = base ? { spend: num(base.spend), value: num(base.value) } : null; const daily: number[] = [];
    for (const pt of pts) { if (prev) { const ds = pt.spend - prev.spend, dv = pt.value - prev.value; daily.push(ds > 0 ? Math.round(dv / ds * 100) / 100 : 0); } prev = pt; }
    const rs = base ? cum.spend - num(base.spend) : 0, rv = base ? cum.value - num(base.value) : 0;
    const cumRoas = cum.spend > 0 ? cum.value / cum.spend : 0, recentRoas = rs > 0 ? rv / rs : 0;
    return { daily: daily.slice(-7), recentRoas: Math.round(recentRoas * 100) / 100, tired: !!base && rs >= 30000 && num(last.purchases) >= 5 && cumRoas > 0 && recentRoas < cumRoas * 0.5 };
  };

  // 퍼널 진단 — 화면 admgrFunnelDiag의 돈 없는 판 (기준 = 노출 1,000↑ 소재들의 중앙값)
  const rates = (a: R) => { const imp = num(a.imp); if (!(imp > 0)) return null; const cl = num(a.clicks), lpv = num(a.lpv), atc = num(a.atc), pu = num(a.purchases), v3 = num(a.v3);
    return { ctr: cl / imp, ts: v3 > 0 ? v3 / imp : null, lpvR: cl > 0 ? lpv / cl : null, cvr: lpv > 0 ? pu / lpv : cl > 0 ? pu / cl : null, cartR: atc >= 3 ? pu / atc : null }; };
  const med = (arr: (number | null)[]) => { const L = arr.filter((x): x is number => x != null && isFinite(x)).sort((x, y) => x - y); return L.length ? (L.length % 2 ? L[(L.length - 1) / 2] : (L[L.length / 2 - 1] + L[L.length / 2]) / 2) : null; };
  const RR = ads.filter((a) => num(a.imp) >= 1000).map(rates).filter(Boolean) as NonNullable<ReturnType<typeof rates>>[];
  const base = { ctr: med(RR.map((r) => r.ctr)), ts: med(RR.map((r) => r.ts)), cvr: med(RR.map((r) => r.cvr)), cartR: med(RR.map((r) => r.cartR)) };
  const pct = (v: number, d = 0) => (v * 100).toFixed(d) + "%";
  const diagOf = (a: R) => {
    const r = rates(a);
    if (a.imp == null) return { k: "nodata", label: "기록 없음", fix: "예전에 끝난 소재라 노출·클릭 기록이 남아 있지 않아요" };
    if (!r || num(a.imp) < 1000) return { k: "nodata", label: "아직 판단하기 일러요", fix: "노출이 1,000회가 되기 전이에요 — 조금 더 돌린 뒤에 보여요" };
    if (r.ts != null && base.ts && r.ts < base.ts * 0.7) return { k: "hook", label: "3초 안에 넘김", fix: `3초 재생 ${pct(r.ts)} (평균 ${pct(base.ts)}) — 첫 1초 장면·자막이 약해요` };
    if (base.ctr && r.ctr < base.ctr * 0.7) return { k: "click", label: "클릭률이 낮음", fix: `클릭률 ${pct(r.ctr, 2)} (평균 ${pct(base.ctr, 2)}) — 썸네일·첫 장면·문구 첫 줄에서 멈추지 않았어요` };
    if (r.lpvR != null && num(a.clicks) >= 30 && r.lpvR < 0.6) return { k: "landing", label: "들어오다 나감", fix: `클릭한 사람 중 ${pct(r.lpvR)}만 상세페이지에 도착 — 소재보다 페이지 로딩·링크 쪽 문제` };
    if (num(a.atc) >= 5 && base.cartR != null && r.cartR != null && r.cartR < base.cartR * 0.5) return { k: "cart", label: "장바구니에서 멈춤", fix: `장바구니 ${num(a.atc)} → 구매 ${num(a.purchases)} — 소재보다 옵션·배송비·결제 쪽 문제` };
    if (num(a.purchases) === 0 && num(a.spend) >= 30000) return { k: "detail", label: "클릭은 좋은데 구매가 없음", fix: `클릭률 ${pct(r.ctr, 2)}로 클릭은 나왔어요 — 소재보다 상품·가격·상세페이지 쪽 문제일 가능성` };
    if (base.ctr && base.cvr != null && r.ctr >= base.ctr && r.cvr != null && r.cvr >= base.cvr) return { k: "good", label: "클릭·구매 모두 평균 이상", fix: "클릭률과 구매 전환 모두 평균보다 좋아요 — 같은 컷·소구점으로 추가 소재 추천" };
    return { k: "ok", label: "평균 근처", fix: "각 단계가 평균 근처예요" };
  };
  const stOf = (a: R, v: string) => {
    const es = String(a.effective_status ?? "");
    if (a.gone) return es === "ACTIVE" ? (v === "good" ? "good" : v === "meh" ? "meh" : "passed") : (v === "good" ? "good" : v === "meh" ? "meh" : "ended");
    if (["PENDING_REVIEW", "IN_PROCESS", "PENDING_BILLING_INFO"].includes(es)) return "review";
    if (["DISAPPROVED", "WITH_ISSUES"].includes(es)) return "rejected";
    if (es !== "ACTIVE") return "off";
    return v === "good" ? "good" : v === "meh" ? "meh" : /test/i.test(String(a.adset_name ?? "")) ? "eval" : "passed";   // 테스트 세트가 아닌데 켜져 있음 = 통과해서 계속 도는 중 (CBO 등)
  };
  const liveAds = ads.filter((a) => String(a.effective_status ?? "") === "ACTIVE"), liveSpend = liveAds.reduce((s0, a) => s0 + num(a.spend), 0);
  const ranked = liveAds.map((a) => num(a.spend)).filter((v) => v > 0).sort((x, y) => y - x);
  const cut = ranked.length ? ranked[Math.max(0, Math.ceil(ranked.length * ace.top / 100) - 1)] : Infinity;   // 지출 상위 top% 안에 드는 최소 지출
  const out = ads.map((a) => {
    const M = ((a._m ?? [a]) as R[]), sts = M.map((m) => state.get(String(m.id))).filter(Boolean) as R[];
    const verdict = sts.some((x) => x.verdict === "good") ? "good" : sts.some((x) => x.verdict === "meh") ? "meh" : "";
    const cr = M.map((m) => creAd.get(String(m.id))).find(Boolean), r = rates(a), sp = num(a.spend);
    const on = String(a.effective_status ?? "") === "ACTIVE", share = liveSpend > 0 ? Math.round(sp / liveSpend * 1000) / 10 : 0, ro = sp > 0 ? num(a.value) / sp : 0;
    const tag = String(cr?.file_name ?? a.name ?? "").match(/_(?:R|P)\d+_([^_]+)_\d+_\d{6}/);
    const vt = M.map((m) => vtags[String(m.id)]).find(Boolean), it = M.map((m) => itags[String(m.id)]).find(Boolean);
    return {
      id: String(a.id), key: String(a.mkey ?? a.id), n: M.length, name: String(a.name ?? ""), adset_id: String(a.adset_id ?? ""), adset_name: String(a.adset_name ?? ""), reg_date: String(a.reg_date ?? ""),
      maker: String(a._maker ?? makerOf(a)), tag: tag ? tag[1] : "", kind: String(cr?.kind ?? (a.is_video ? "video" : String(a.mkey ?? "").startsWith("i:") ? "image" : "")),
      hidden: sts.length > 0 && M.every((m) => !!state.get(String(m.id))?.hidden), camp: String(a.camp ?? ""),
      st: stOf(a, verdict), active: on, gone: !!a.gone, status: String(a.status ?? ""), effective_status: String(a.effective_status ?? ""),
      promoted: /\[→[^\]]+\]/.test(M.map((m) => String(m.adset_name ?? "")).join(" ")) || new Set(M.map((m) => String(m.camp ?? ""))).size > 1,
      roas: sp > 0 ? Math.round(num(a.value) / sp * 100) / 100 : null, purchases: num(a.purchases),
      spend: Math.round(sp), share, ace: on && sp >= cut && ro >= ace.roas && num(a.purchases) >= ace.pur, heavy: on && sp >= cut && ro < ace.roas,   // 주력 = 돈도 실리고 효율도 남 · heavy = 돈은 실리는데 효율이 애매
      ctr: r ? r.ctr : null, ts: r ? r.ts : null, lpvR: r ? r.lpvR : null, cvr: r ? r.cvr : null, atc: a.imp == null ? null : num(a.atc), freq: num(a.freq) || null,
      diag: diagOf(a), trend: trendOf(a),
      ai: vt || it ? { hook: vt ? String(vt.hook ?? "") : "", cuts: vt ? num(vt.cuts) : null, cut: it ? String(it.cut ?? "") : "", text: it ? !!it.text : null, size: it ? !!it.size : null } : null,
      // 이 소재가 들어가 있는 곳 (테스트 세트 → CBO …) — 비중·ROAS만, 금액 없음
      sets: M.map((m) => { const ms = num(m.spend); return { id: String(m.id), adset_id: String(m.adset_id ?? ""), adset_name: String(m.adset_name ?? ""), camp: String(m.camp ?? ""), active: m.effective_status === "ACTIVE", status: String(m.status ?? ""), effective_status: String(m.effective_status ?? ""),   // 소재 자체 상태·실제 상태 — 광고 소재 현황 [켜기]가 소재를 켤지 세트를 켤지 정한다 (2026-11-19)
        reg_date: String(m.reg_date ?? ""), spend: Math.round(ms),
        share: liveSpend > 0 ? Math.round(ms / liveSpend * 1000) / 10 : 0, roas: ms > 0 ? Math.round(num(m.value) / ms * 100) / 100 : null, purchases: num(m.purchases), clicks: num(m.clicks),
        purchases_7d: num(m.purchases_7d ?? m.purchases), roas_7d: ms > 0 ? Math.round(num(m.value_7d ?? m.value) / ms * 100) / 100 : null }; }).sort((x, y) => String(x.reg_date).localeCompare(String(y.reg_date))),
      verdict_at: sts.find((x) => x.verdict_at)?.verdict_at ?? null, asset_req_at: sts.find((x) => x.asset_req_at)?.asset_req_at ?? null, asset_done_at: sts.find((x) => x.asset_done_at)?.asset_done_at ?? null,
    };
  });   // hidden(테스트 소재 탭에서 '목록에서 제거')도 그대로 보낸다 — 관리자의 목록 정리일 뿐, 만든 사람에게는 결과 기록이다
  try {   // 꺼진 날짜 — 소재만 끈 건 광고 id, 세트가 꺼진 건 세트 id로 찾는다. 실패해도 화면은 날짜 없이 그대로
    const od = await offDatesAdvance(c);
    const put = (s: Record<string, unknown>) => { const es = String(s.effective_status ?? ""); const at = es === "PAUSED" ? od.off[String(s.id)] : es === "ADSET_PAUSED" ? od.off[String(s.adset_id)] : ""; if (at) s.off_at = at;
      if (es === "ACTIVE") { const r = [od.reon[String(s.id)], od.reon[String(s.adset_id)]].filter(Boolean).sort((a, b) => b.at.localeCompare(a.at))[0]; if (r) { s.reon_at = r.at; s.reon_off = r.off; } }   // 켜진 것: 소재·세트 중 더 나중에 다시 켠 쪽
    };
    for (const a of out as Record<string, unknown>[]) { put(a); for (const s of (a.sets ?? []) as Record<string, unknown>[]) put(s); }
  } catch (e) { if (isRateLimit(e)) throw e; }
  return { fetched_at: new Date().toISOString(), scope: camps.map((x) => x.name || x.id), range: range ? { since: range.since, until: range.until, label: range.label } : null, ...(Date.now() - noReachAt < 10 * 60_000 ? { no_freq: true } : {}), ads: out };
}

Deno.serve((req) => {
  const acct = new URL(req.url).searchParams.get("acct") === "jp" ? "jp" : "";
  return reqCtx.run({ key: "", acct }, async () => {
    const r = await handle(req);
    if (!acct || req.method === "OPTIONS") return r;
    // 일본 요청의 모든 응답에 acct를 찍는다 — 화면은 이 표시가 없으면(= 이 코드가 배포되기 전 서버) 국내 숫자를 일본이라고 보여주지 않고 '연결 전'으로 처리
    const b = await r.clone().json().catch(() => null);
    return b && typeof b === "object" && !Array.isArray(b) ? json({ ...b, acct }, r.status) : r;
  });
});
async function handle(req: Request): Promise<Response> {
  const opt = handleOptions(req);
  if (opt) return opt;

  const url = new URL(req.url);
  const action = url.searchParams.get("action") ?? "hierarchy";
  // sync는 pg_cron이 부르는 경로 — 접근키 대신 cron 비밀 헤더 (meta-budget의 run/snapshot과 동일 방식)
  if (acctOf() && !JP_ACTIONS.includes(action)) return json({ error: "일본 계정은 아직 보기 전용이에요 (이 기능은 국내 계정만)" }, 400);
  if (action === "sync") {
    const secret = Deno.env.get("CRON_SECRET") ?? "";
    if (!secret || req.headers.get("x-cron-secret") !== secret) return json({ error: "권한 없음" }, 403);
  } else {
    let me;
    try { me = await getAuth(req); } catch (e) { return json({ error: String((e as Error).message ?? e) }, 503); }   // 워크스페이스 인증 서버 일시 장애 — 401이 아니라 503 (브라우저가 로그인 세션을 지우지 않게)
    if (!me) return json({ error: "로그인이 필요합니다" }, 401);
    /* 돈이 보이는 액션 잠금 (2026-09-21 — '내 소재 성과' 탭을 컨텐츠마케터에게 열면서): 지금까지는 로그인만 하면 어떤 액션이든 부를 수 있어
       화면에 메뉴가 없어도 브라우저 개발자 도구로 지출·매출을 볼 수 있었다. 메뉴 권한이 없는 계정은 서버에서 막는다.
       · 계층·예산 계열 = 관리자 또는 SSO 메뉴 admgr/upload  · 테스트·베스트 계열 = 관리자 또는 SSO 메뉴 admgr/atest/abest (SSO가 아닌 옛 마케터 계정은 그 두 메뉴가 원래 열려 있어 그대로 허용)
       · mycre(돈 없는 요약)·preview·creatives(썸네일)·usage = 로그인한 누구나 */
    const menus = me.perms ? (me.perms.menus ?? []) : null;
    const has = (...ks: string[]) => me.role === "admin" || (!!menus && ks.some((k) => menus.includes(k)));
    const ADMGR_ONLY = ["hierarchy", "adsets", "hourlystats", "budgethistory", "offsets", "adcopy", "adpages", "targeting", "attrcheck", "statusevents", "offdates", "adsetdaily"];   // adstats(광고 하나의 기간별 지출·ROAS)는 소재 미리보기가 쓴다 — 내 소재 성과에서 지출을 보여주기로 했으므로 로그인한 누구나 (2026-09-22)
    const TEST_LEVEL = ["testads", "daystats", "state_list", "state_save", "best_list", "best_add", "best_del", "best_rename"];
    if (ADMGR_ONLY.includes(action) && !has("admgr", "upload")) return json({ error: "이 화면을 볼 권한이 없습니다 (광고관리자)" }, 403);
    if (TEST_LEVEL.includes(action) && menus && !has("admgr", "atest", "abest")) return json({ error: "이 화면을 볼 권한이 없습니다 (테스트·베스트 소재)" }, 403);
  }

  // Meta 사용량·쿨다운 상태 (우리 서버만 조회 — Meta 호출 없음)
  if (action === "usage") {
    if (!U.v) U.v = (await cacheGetAny("meta:usage")) as Usage | null;
    const cd = await cooldownInfo();
    return json({ usage_pct: U.v?.pct ?? null, usage_at: U.v?.at ?? null, cooldown_until: cd.until, cooldown_error: cd.error, cooldown_at: cd.at, cooldown_key: cd.key });
  }

  const c = creds();
  if (!c) {
    return json({ error: "not_connected", message: acctOf() ? "일본 광고 계정이 아직 연결 전이에요 (서버에 META_AD_ACCOUNT_ID_JP를 넣어 주세요)" : "Meta 연동이 설정되지 않았습니다 (META_ACCESS_TOKEN / META_AD_ACCOUNT_ID)" }, 200);
  }

  try {
    // ═══ 2단계(2026-09-07): 서버 주기 수집 — pg_cron이 5분마다 호출. 오늘 계층 + 오늘 예산 이력만 (하루 ≈ 1,440 호출)
    // 사용자가 화면을 아무리 새로고침해도 Meta 호출은 늘지 않는다. 쿨다운 중이면 건너뛴다.
    // ponytail: 고정 2종만 수집. 어제/7일/30일 칩은 여전히 사용자 요청 시 5분 캐시 — 필요해지면 최근 요청 키를 기록해 같이 수집
    if (action === "sync") {
      // 시각 예약(주말 모드 금 17시·일 15시) 반영 — 새 cron 없이 이 5분 cron에 얹는다. 읽기 쿨다운과 무관하게 먼저 (2026-10-29)
      const timed = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/meta-budget?action=run_timed`, { method: "POST", headers: { "x-cron-secret": Deno.env.get("CRON_SECRET") ?? "" } })
        .then((r) => r.json()).catch((e) => ({ error: String(e) }));
      if (timed?.due) await cacheSet("meta:timed:last", { at: new Date().toISOString(), ...timed });
      const until = await cooldownUntil();
      if (until) return json({ skipped: "cooldown", cooldown_until: until, timed });
      const t = seoulToday();
      setCurKey(`meta:hierarchy:today:${t}`);
      const h = await fetchHierarchy(c, "today");
      await cacheSet(curKey(), h);
      setCurKey(`meta:budgethist:${t}:${t}`);
      const b = await fetchBudgetHistory(c, t, t);
      await cacheSet(curKey(), b);
      // 핵심 2종이 들어간 시점에 수집 시각을 먼저 기록 — 아래 부가 수집이 실패해도 화면이 '직접 Meta 호출' 모드로 떨어지지 않게 (2026-10-26 점검)
      await cacheSet("meta:sync:last", { at: new Date().toISOString(), campaigns: h.campaigns.length, budget_events: b.count });
      try {
      const tk = `meta:testads:test:${t}`;   // 오늘 아직 아무도 테스트 소재를 안 봤으면 한 번 수집 → test_ad_day에 그날 행 보장 (주간 리포트 기준선)
      if (!(await cacheGet(tk, 86400_000))) { setCurKey(tk); await testadsGuarded(c, "test", t); }   // 거절되면 이 조회만 30분 쉼 (2026-12-15)
      /* 내 소재 성과 미리 만들기 (2026-09-22): 최근 7·14·30일·어제는 오늘을 빼고 세서 하루 종일 숫자가 거의 같다 → 화면 요청은 3시간 보관본을 쓰고,
         여기서 2시간 반이 지난 것을 한 번에 하나씩 다시 만들어 늘 데워 둔다 (하루 ≈ 4기간 × 10번 × Meta 2~3호출). 하루 첫 회에는 일별 누적 스냅샷도 같이 */
      {
        const mcamps = await mycreCamps(), mace = await mycreAce();
        for (const preset of ["upload60", "last_7d", "last_14d", "last_30d", "yesterday"]) {   // upload60 = 날짜별 소재 (오늘 업로드도 보여야 해서 25분마다, 2026-10-27 — 처음 열 때 26초 걸리던 것)
          const mrange = mycreRange(new URL("http://x/?preset=" + preset), t), mk = mycreKey(t, mcamps, mace, mrange);
          if (await cacheGet(mk, preset === "upload60" ? 25 * 60_000 : 150 * 60_000)) continue;
          setCurKey(mk);
          if (preset === "last_7d" && mcamps.length && !(await cacheGet(`meta:mycre:snapday:${t}`, 86400_000))) { await snapshotCampAds(c, mcamps.map((x) => x.id), t); await cacheSet(`meta:mycre:snapday:${t}`, { at: new Date().toISOString() }); }
          await cacheSet(mk, await buildMycre(c, t, mcamps, mace, mrange));
          break;   // 한 번(5분)에 하나만 — 수집 함수가 길어지지 않게
        }
      }
      } catch (e) { if (isRateLimit(e)) throw e; console.error("sync 부가 수집 실패(핵심 수집은 완료):", String(e).slice(0, 300)); }
      return json({ ok: true, at: new Date().toISOString(), campaigns: h.campaigns.length, budget_events: b.count, usage_pct: U.v?.pct ?? null });
    }

    // ── 캠페인/광고세트/광고 계층 현황 (하향식 4호출 조립 — 수집분 우선, 없으면 5분 캐시) ──
    if (action === "hierarchy") {
      const custom = url.searchParams.get("preset") === "custom" ? customRange(url) : null;
      const preset = custom ? "custom"
        : ["today", "yesterday", "last_7d", "last_30d"].includes(url.searchParams.get("preset") ?? "") ? url.searchParams.get("preset")! : "today";
      const t = seoulToday();
      const cacheKey = custom ? `meta:hierarchy:custom:${custom.since}:${custom.until}:${t}` : `meta:hierarchy:${preset}:${t}`;   // 오늘 날짜 포함 — 자정 넘김 대비
      // 서버 수집이 돌고 있으면(15분 내 sync) 오늘 데이터는 수집분만 읽는다 → 사용자가 몇 번 눌러도 Meta 호출 0. 수집이 멈추면 5분 캐시로 자동 복귀
      const sync = await syncInfo();
      const pre = await metaPre(cacheKey, sync.sync_at && preset === "today" ? 12 * 60 * 1000 : 5 * 60 * 1000);
      if (pre) return pre;
      const body = await fetchHierarchy(c, preset, custom) as Record<string, unknown>;
      // 일본 계정은 통화를 같이 — 화면이 ¥·원을 계정에서 읽어 표시 (국내는 호출을 늘리지 않음). ponytail: 원·엔은 소수 단위가 없어 예산 숫자 그대로. 달러 같은 통화면 예산이 센트 단위라 ÷100 필요
      if (acctOf()) body.currency = String((await graphGet(c.account, { fields: "currency" }, c.token).catch(() => ({} as Record<string, unknown>))).currency ?? "");
      await cacheSet(cacheKey, body);
      return withMeta(body, sync);
    }

    // ── 한 캠페인의 광고세트 목록 (광고 복사 대상 고르기용 — 꺼진 캠페인·세트도 포함. 2026-09-16) ──
    if (action === "adsets") {
      const campId = url.searchParams.get("campaign_id") ?? "";
      if (!/^\d{5,25}$/.test(campId)) return json({ error: "campaign_id 필요" }, 400);
      const cacheKey = `meta:adsets:${campId}`;
      const pre = await metaPre(cacheKey, 5 * 60 * 1000);
      if (pre) return pre;
      // 페이지 넘김 (2026-10-27): 테스트2 캠페인이 세트 300개를 넘어 첫 페이지에서 잘리던 문제 — 최대 2,000개
      const all = await graphGetAll(`${campId}/adsets`, { fields: "id,name,effective_status,daily_budget,created_time", limit: "500" }, c.token, 4);
      const rows = all.map((a) => ({
        id: String(a.id), name: String(a.name ?? ""), status: String(a.effective_status ?? ""), budget: num(a.daily_budget), created: String(a.created_time ?? ""),
      }));
      const body = { rows, count: rows.length };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // ── 소재 기간 7종 성과 (미리보기 모달용) ──
    if (action === "adstats") {
      const adId = url.searchParams.get("ad_id");
      if (!adId || !/^\d{5,25}$/.test(adId)) return json({ error: "ad_id 필수" }, 400);   // 숫자 id만 — Graph 경로에 그대로 들어가므로 (2026-10-26 보안 점검)
      const cacheKey = `meta:adstats:${adId}:${seoulToday()}`;   // 미리보기 1회 = 7호출 → 10분 캐시
      const pre = await metaPre(cacheKey, 10 * 60 * 1000);
      if (pre) return pre;
      const FIELDS = "spend,purchase_roas,action_values,date_start,date_stop";
      const presets = ["today", "yesterday", "last_3d", "last_7d", "last_14d", "last_30d"];
      const results = await Promise.all(presets.map((p) =>
        graphGet(`${adId}/insights`, { date_preset: p, fields: FIELDS }, c.token)
          .catch(() => ({ data: [] }))));
      const rowOf = (r: unknown) =>
        ((((r ?? {}) as Record<string, unknown>).data ?? []) as Record<string, unknown>[])[0] ?? {};

      // '이전 7일'은 Meta에 프리셋이 없어 time_range로 직접 — 기준일은 last_7d 응답에서 역산 (가이드 §7-9)
      const last7Start = String(rowOf(results[presets.indexOf("last_7d")]).date_start ?? "") ||
        addDays(seoulToday(), -7);
      const prevRange = { since: addDays(last7Start, -7), until: addDays(last7Start, -1) };
      const prevBody = await graphGet(`${adId}/insights`, {
        time_range: JSON.stringify(prevRange),
        fields: FIELDS,
      }, c.token).catch(() => ({ data: [] }));

      const toStat = (preset: string, r: Record<string, unknown>) => {
        const spend = num(r.spend);
        const roasArr = (r.purchase_roas ?? []) as { value?: unknown }[];
        const pv = pickPurchase(r.action_values);
        return {
          preset, spend,
          roas: roasArr.length ? num(roasArr[0].value) : (spend > 0 ? pv / spend : 0),
          start: String(r.date_start ?? ""),
          end: String(r.date_stop ?? ""),
        };
      };
      const byPreset: Record<string, ReturnType<typeof toStat>> = {};
      presets.forEach((p, i) => { byPreset[p] = toStat(p, rowOf(results[i])); });
      const prevStat = { ...toStat("prev_7d", rowOf(prevBody)), start: prevRange.since, end: prevRange.until };

      const stats = [
        byPreset.today, byPreset.yesterday, byPreset.last_3d, byPreset.last_7d,
        prevStat, byPreset.last_14d, byPreset.last_30d,
      ];
      const out = { ad_id: adId, stats };
      await cacheSet(cacheKey, out);
      return json(out);
    }

    // ── 소재 미리보기 — 실제 게재 형태의 iframe + 썸네일 ──
    // INSTAGRAM_STANDARD가 안정적 (REELS는 모달에서 잘리고 재생 안 되는 실사례 — 가이드 §7-7)
    if (action === "preview") {
      const adId = url.searchParams.get("ad_id");
      if (!adId || !/^\d{5,25}$/.test(adId)) return json({ error: "ad_id 필수" }, 400);   // 숫자 id만 — Graph 경로에 그대로 들어가므로 (2026-10-26 보안 점검)
      // fmt: feed(기본) / reels / story — 모달의 형식 전환 버튼. 거부되면 표준 → 데스크톱 피드 순으로 폴백
      const fmtParam = url.searchParams.get("fmt") ?? "feed";
      const fmt = fmtParam === "reels" ? "INSTAGRAM_REELS" : fmtParam === "story" ? "INSTAGRAM_STORY" : "INSTAGRAM_STANDARD";
      const cacheKey = `meta:preview:${adId}:${fmt}`;   // 소재는 잘 안 바뀜 → 30분 캐시
      const pre = await metaPre(cacheKey, 30 * 60 * 1000);
      if (pre) return pre;
      const [prev, meta] = await Promise.all([
        graphGet(`${adId}/previews`, { ad_format: fmt }, c.token)
          .catch(() => graphGet(`${adId}/previews`, { ad_format: "INSTAGRAM_STANDARD" }, c.token))
          .catch(() => graphGet(`${adId}/previews`, { ad_format: "DESKTOP_FEED_STANDARD" }, c.token)),
        graphGet(`${adId}`, { fields: "name,creative{thumbnail_url}", thumbnail_width: "512", thumbnail_height: "512" }, c.token)
          .catch(() => ({})),
      ]);
      const iframe = String(((prev.data ?? []) as { body?: string }[])[0]?.body ?? "");
      const creative = (meta as Record<string, Record<string, unknown>>).creative ?? {};
      const out = {
        ad_id: adId,
        name: String((meta as Record<string, unknown>).name ?? ""),
        iframe,
        thumbnail: String(creative.thumbnail_url ?? ""),
      };
      await cacheSet(cacheKey, out);
      return json(out);
    }

    // ═══ 이식 2단계 — 테스트 소재 (원본 testads 그대로) ═══
    // 광고세트명에 kw(기본 'test')가 들어간 세트의 광고 전부(꺼진 것 포함) + 등록 이후 누적 성과.
    // 본 소재는 test_ad_snap에 스냅샷으로 남겨, 세트명에서 test를 지워 목록에서 사라져도 60일간 '테스트 종료'(gone)로 함께 돌려준다.
    /* ═══ 내 소재 성과 (2026-09-21) — 컨텐츠마케터용. 지출·전환값·예산은 계산에만 쓰고 응답에는 절대 넣지 않는다 (ROAS·구매·퍼널 비율·판정만).
       재료: 테스트 소재 목록(공유 캐시) + 테스트가 끝났지만 계속 도는 소재의 현재 성과(추가 1~수 호출) + 판정·요청 기록 + 등록 기록(만든 사람) + 일별 스냅샷(추세) */
    if (action === "mycre") {
      const today = seoulToday();
      const jp = !!acctOf();   // 일본 계정: 캠페인을 안 가리고 계정 전체 (국내의 '보여줄 캠페인' 설정은 국내 캠페인 id라 안 맞음)
      const camps = jp ? [] : await mycreCamps(), ace = await mycreAce(), range = mycreRange(url, today);
      const cacheKey = mycreKey(today, camps, ace, range);   // 캠페인 지정·주력 기준·기간이 바뀌면 키가 달라져 바로 새로 만든다
      const fresh = url.searchParams.get("fresh") === "1";   // 새로고침 버튼 — 그래도 2분 안에 만든 것이 있으면 그걸 준다 (연타 방어)
      const pre = await metaPre(cacheKey, fresh ? 2 * 60_000 : url.searchParams.get("preset") === "upload60" ? (jp ? 10 : 30) * 60_000 : range.until === today ? 10 * 60_000 : 180 * 60_000);   // 일본은 5분 수집이 없어 10분   // 날짜별 소재는 5분 수집이 25분마다 데워 두므로 30분   // 오늘이 낀 기간은 10분, 지난 기간은 3시간 (그 사이 5분 수집이 다시 데워 둔다)
      if (pre) return pre;
      let body;
      try { body = await buildMycre(c, today, camps, ace, range, jp); }
      catch (e) { const y = addDays(today, -1); return await staleOr(e, [cacheKey, mycreKey(y, camps, ace, mycreRange(url, y))]); }
      await cacheSet(cacheKey, body);
      return json(body);
    }

    if (action === "testads") {
      const today = seoulToday();
      const kw = (url.searchParams.get("kw") ?? "test").slice(0, 30);
      const cacheKey = `meta:testads:${kw.toLowerCase()}:${today}`;
      const pre = await metaPre(cacheKey, 5 * 60 * 1000);   // 60초 → 5분 (한도 방어), 사용량 80%↑면 15분
      if (pre) return pre;
      let r;
      try { r = await testadsGuarded(c, kw, today); }
      catch (e) { return await staleOr(e, [cacheKey, `meta:testads:${kw.toLowerCase()}:${addDays(today, -1)}`]); }
      return r.stale != null ? withMeta(r.body, { stale: true, stale_error: r.stale }) : json(r.body);
    }
    // 일별 누적 스냅샷 조회 (주간 리포트) — 기간 시작일(d1)과 이전 기간 시작일(d0) 각각 앞 3일까지 → 클라이언트가 날짜 이하 최신 행을 기준선으로 쓴다
    if (action === "daystats") {
      const day = (k: string) => { const v = url.searchParams.get(k) ?? ""; return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; };
      const d1 = day("d1"), d0 = day("d0"), since = day("since");   // since=YYYY-MM-DD → 그날 이후 전부 (추세·피로도용, 최근 8일 정도)
      if (!since && (!d1 || !d0)) return json({ error: "d0·d1 또는 since 날짜 필요" }, 400);
      const back = (d: string) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() - 3); return x.toISOString().slice(0, 10); };
      const where = (since ? `day=gte.${since}` : `or=(and(day.gte.${back(d1!)},day.lte.${d1}),and(day.gte.${back(d0!)},day.lte.${d0}))`)
        + `&day=gte.2026-10-27`;   // 그 전 스냅샷은 기본 창(클릭7일+조회1일) 기준이라 클릭7일 누적과 빼면 틀린다 → 없는 셈 치고 새로 쌓음
      const rows: unknown[] = [];
      for (let off = 0; off < 20000; off += 1000) {   // 소재 300개 × 8일 > PostgREST 기본 1,000행 한도 → 페이지로
        const r = await dbRest(`test_ad_day?select=ad_id,day,spend,purchases,value&${where}&order=day.asc,ad_id.asc&limit=1000&offset=${off}`);
        if (!r.ok) break;
        const page = await r.json() as unknown[]; rows.push(...page);
        if (page.length < 1000) break;
      }
      return json({ rows });
    }

    // ═══ 이식 3단계 — 베스트소재 썸네일 (원본 creatives) ═══
    // creative의 thumbnail_url은 기본 64px라 field 수정자로 600px 요청, 거부되면 기본 필드 폴백. 10분 캐시.
    if (action === "creatives") {
      const ids = (url.searchParams.get("set_ids") ?? "").split(",").map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).slice(0, 100);
      if (!ids.length) return json({ ads: [] });
      const cacheKey = `meta:creatives:v2:${[...ids].sort().join(",")}`;   // v2: creative_id·video_id·image_hash 추가 (2026-10-14 같은 소재 추적용)
      const pre = await metaPre(cacheKey, 10 * 60 * 1000);
      if (pre) return pre;
      const setFilter = JSON.stringify([{ field: "adset.id", operator: "IN", value: ids }]);
      const baseParams = { filtering: setFilter, limit: "500" };
      let rows: Record<string, unknown>[];
      try {
        rows = await graphGetAll(`${c.account}/ads`, {
          ...baseParams,
          fields: "id,name,adset_id,adset{name},status,effective_status,creative.thumbnail_width(600).thumbnail_height(600){id,thumbnail_url,image_url,object_type,video_id,image_hash}",
        }, c.token);
      } catch {
        rows = await graphGetAll(`${c.account}/ads`, {
          ...baseParams,
          fields: "id,name,adset_id,adset{name},status,effective_status,creative{id,thumbnail_url,image_url,object_type,video_id,image_hash}",
        }, c.token);
      }
      const body = {
        fetched_at: new Date().toISOString(),
        ads: rows.map((a) => {
          const cr = (a.creative ?? {}) as Record<string, unknown>;
          return {
            id: String(a.id ?? ""),
            name: String(a.name ?? ""),
            adset_id: String(a.adset_id ?? ""),
            adset_name: String(((a.adset ?? {}) as Record<string, unknown>).name ?? ""),   // 지금 Meta의 세트명 — 베스트 탭이 담을 때 이름 대신 이걸 따라간다 (2026-09-20)
            status: String(a.status ?? ""),
            effective_status: String(a.effective_status ?? ""),
            thumb: String(cr.thumbnail_url ?? ""),
            image: String(cr.image_url ?? ""),
            is_video: !!cr.video_id || String(cr.object_type ?? "") === "VIDEO",
            creative_id: String(cr.id ?? ""), video_id: String(cr.video_id ?? ""), image_hash: String(cr.image_hash ?? ""),   // 같은 소재가 다른 캠페인에도 살아 있는지 비교용
          };
        }),
      };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // 광고별 게재 페이지(2026-09-23) — 켜진 캠페인·세트 안의 켜진 광고가 어느 페이스북 페이지·인스타 계정으로 나가는지 (페이지 바뀐 광고 찾기용)
    if (action === "adpages") {
      const cacheKey = "meta:adpages";
      const pre = await metaPre(cacheKey, 10 * 60 * 1000);
      if (pre) return pre;
      const rows = await graphGetAll(`${c.account}/ads`, {
        filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: ["ACTIVE"] }]), limit: "500",
        fields: "id,name,adset{id,name,effective_status},campaign{id,name,effective_status},creative{actor_id,effective_object_story_id,object_story_spec{page_id,instagram_actor_id},instagram_user_id}",
      }, c.token, 10);
      const g = (o: unknown, k: string) => ((o ?? {}) as Record<string, unknown>)[k];
      const ads = rows.filter((a) => g(a.adset, "effective_status") === "ACTIVE" && g(a.campaign, "effective_status") === "ACTIVE").map((a) => {
        const cr = (a.creative ?? {}) as Record<string, unknown>, spec = (cr.object_story_spec ?? {}) as Record<string, unknown>;
        const page = String(spec.page_id ?? cr.actor_id ?? String(cr.effective_object_story_id ?? "").split("_")[0] ?? "");
        return { id: String(a.id), name: String(a.name ?? ""), campaign: String(g(a.campaign, "name") ?? ""), adset: String(g(a.adset, "name") ?? ""), page_id: page, ig_id: String(spec.instagram_actor_id ?? cr.instagram_user_id ?? "") };
      });
      const names: Record<string, string> = {};
      const ids = [...new Set(ads.flatMap((a) => [a.page_id, a.ig_id]).filter(Boolean))];
      for (let i = 0; i < ids.length; i += 50) {
        try {
          const r = await graphGet("", { ids: ids.slice(i, i + 50).join(","), fields: "name,username" }, c.token);
          for (const [k, v] of Object.entries(r)) names[k] = String(g(v, "name") ?? g(v, "username") ?? "");
        } catch (e) { /* 페이지 권한 없으면 id만 */ }
      }
      const body = { fetched_at: new Date().toISOString(), ads: ads.map((a) => ({ ...a, page: names[a.page_id] ?? "", ig: names[a.ig_id] ?? "" })) };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // 광고 문구 점검(2026-09-18) — 세트 IN 필터로 광고의 본문·제목 텍스트만 뽑는다. 계절 문구(봄/가을)가 철 지나 나가는지 확인용.
    // 세트 타겟 요약 (2026-10-18) — 연령·성별·어드밴티지 오디언스 확인용. 세트 IN 필터, 5분 캐시
    if (action === "targeting") {
      const ids = (url.searchParams.get("set_ids") ?? "").split(",").map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).slice(0, 100);
      if (!ids.length) return json({ rows: [] });
      const cacheKey = `meta:targeting:${[...ids].sort().join(",")}`;
      const pre = await metaPre(cacheKey, 5 * 60 * 1000);
      if (pre) return pre;
      const rows = await graphGetAll(`${c.account}/adsets`, { filtering: JSON.stringify([{ field: "id", operator: "IN", value: ids }]), limit: "200", fields: "id,name,created_time,updated_time,targeting{age_min,age_max,genders,targeting_automation}" }, c.token);
      const body = { rows: rows.map((a) => { const t = (a.targeting ?? {}) as Record<string, unknown>; return { id: String(a.id), name: String(a.name ?? ""), created: String(a.created_time ?? ""), updated: String(a.updated_time ?? ""), age_min: t.age_min ?? null, age_max: t.age_max ?? null, genders: t.genders ?? null, auto: t.targeting_automation ?? null }; }) };
      await cacheSet(cacheKey, body);
      return json(body);
    }
    // 기여 창 비교 (2026-10-22) — 계정 기본(지금 화면) vs 클릭 후 1일만. 캠페인 단위, preset=today|yesterday|last_7d. 5분 캐시
    // 광고세트 일별 성과 (2026-10-28, 운영 방식 검증용 — 관리자만): 기간(최대 31일) × 세트 × 하루. 클릭7일·조회1일·기본 창 구매·전환값. 캐시 6시간(지난 기간은 안 변함)
    if (action === "adsetdaily") {
      const day = (k: string) => { const v = url.searchParams.get(k) ?? ""; return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; };   // 관리자 확인은 위 ADMGR_ONLY 목록이 함
      const since = day("since"), until = day("until");
      if (!since || !until || until < since || (Date.parse(until) - Date.parse(since)) > 31 * 86400e3) return json({ error: "since·until (31일 이내) 필요" }, 400);
      const adLv = url.searchParams.get("level") === "ad";   // level=ad: CBO 캠페인(예산이 캠페인에 있음)만 광고 단위 — 상품명이 광고명에 있어서 (2026-10-28)
      const cacheKey = `meta:adsetdaily:${adLv ? "ad:" : ""}${since}:${until}`;
      const pre = await metaPre(cacheKey, 6 * 3600 * 1000);
      if (pre) return pre;
      let cbo: string[] = [];
      if (adLv) {
        const cs = await graphGetAll(`${c.account}/campaigns`, { fields: "id,daily_budget,lifetime_budget", limit: "500",
          filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: ["ACTIVE", "PAUSED", "DELETED", "ARCHIVED", "IN_PROCESS", "WITH_ISSUES"] }]) }, c.token, 10);
        cbo = cs.filter((x) => num(x.daily_budget) > 0 || num(x.lifetime_budget) > 0).map((x) => String(x.id));
      }
      const rows = adLv && !cbo.length ? [] : await graphGetAll(`${c.account}/insights`, { level: adLv ? "ad" : "adset", time_increment: "1", time_range: JSON.stringify({ since, until }),
        fields: (adLv ? "ad_id,ad_name," : "") + "adset_id,adset_name,campaign_id,campaign_name,spend,actions,action_values", action_attribution_windows: JSON.stringify(["7d_click", "1d_view", "default"]), limit: "500",
        ...(adLv ? { filtering: JSON.stringify([{ field: "campaign.id", operator: "IN", value: cbo }]) } : {}) }, c.token, 60);
      const camp: Record<string, string> = {}, name: Record<string, string> = {}, ads: Record<string, string> = {};
      const out = rows.map((r) => { const sid = String(r.adset_id ?? ""), cid = String(r.campaign_id ?? ""); camp[cid] = String(r.campaign_name ?? ""); name[sid] = String(r.adset_name ?? "");
        const row = [String(r.date_start ?? ""), sid, cid, Math.round(num(r.spend)), pickPurchase(r.actions, "7d_click"), Math.round(pickPurchase(r.action_values, "7d_click")), pickPurchase(r.actions, "value"), pickPurchase(r.actions, "1d_view")];
        if (adLv) { const aid = String(r.ad_id ?? ""); ads[aid] = String(r.ad_name ?? ""); row.push(aid); }
        return row; });
      const body = { since, until, cols: ["day", "adset", "camp", "spend", "p7c", "v7c", "pdef", "p1v", ...(adLv ? ["ad"] : [])], rows: out, camps: camp, names: name, ...(adLv ? { ads, cbo } : {}) };
      await cacheSet(cacheKey, body);
      return json(body);
    }
    if (action === "attrcheck") {
      const preset = url.searchParams.get("preset") ?? "yesterday";
      const level = url.searchParams.get("level") === "adset" ? "adset" : "campaign";
      const cacheKey = `meta:attrcheck:${level}:${preset}:${new Date().toISOString().slice(0, 13)}`;
      const pre = await metaPre(cacheKey, 5 * 60 * 1000);
      if (pre) return pre;
      const r = await graphGet(`${c.account}/insights`, { date_preset: preset, level, fields: "campaign_name,adset_id,adset_name,spend,actions,action_values", limit: "500",
        action_attribution_windows: JSON.stringify(["1d_click", "7d_click", "1d_view", "default"]) }, c.token);
      const pick = (arr: unknown, key: string) => { const list = (arr ?? []) as Record<string, unknown>[]; for (const t of ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase"]) { const hit = list.find((a) => a.action_type === t); if (hit) return num(hit[key]); } return 0; };
      const rows = ((r.data ?? []) as Record<string, unknown>[]).map((x) => ({ name: String(level === "adset" ? x.adset_name : x.campaign_name ?? ""), camp: String(x.campaign_name ?? ""), id: String(x.adset_id ?? ""), spend: num(x.spend),
        def: { pur: pick(x.actions, "value"), val: pick(x.action_values, "value") }, c1: { pur: pick(x.actions, "1d_click"), val: pick(x.action_values, "1d_click") },
        c7: { pur: pick(x.actions, "7d_click"), val: pick(x.action_values, "7d_click") }, v1: { pur: pick(x.actions, "1d_view"), val: pick(x.action_values, "1d_view") } }));
      const body = { preset, rows };
      await cacheSet(cacheKey, body);
      return json(body);
    }
    if (action === "adcopy") {
      const ids = (url.searchParams.get("set_ids") ?? "").split(",").map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).slice(0, 100);
      if (!ids.length) return json({ ads: [] });
      const cacheKey = `meta:adcopy:${[...ids].sort().join(",")}`;
      const pre = await metaPre(cacheKey, 10 * 60 * 1000);
      if (pre) return pre;
      const rows = await graphGetAll(`${c.account}/ads`, {
        filtering: JSON.stringify([{ field: "adset.id", operator: "IN", value: ids }]),
        limit: "500",
        fields: "id,name,adset_id,status,effective_status,creative{body,title,object_story_spec,asset_feed_spec}",
      }, c.token);
      const body = {
        fetched_at: new Date().toISOString(),
        ads: rows.map((a) => {
          const cr = (a.creative ?? {}) as Record<string, unknown>;
          const oss = (cr.object_story_spec ?? {}) as Record<string, unknown>;
          const afs = (cr.asset_feed_spec ?? {}) as Record<string, unknown>;
          const texts: string[] = [];
          const push = (v: unknown) => { const t = String(v ?? "").trim(); if (t && !texts.includes(t)) texts.push(t); };
          push(cr.body); push(cr.title);
          for (const k of ["link_data", "video_data", "photo_data", "template_data"]) {
            const d = (oss[k] ?? {}) as Record<string, unknown>;
            push(d.message); push(d.name); push(d.description); push(d.caption);
          }
          for (const k of ["bodies", "titles", "descriptions"]) {
            for (const t of ((afs[k] ?? []) as Record<string, unknown>[])) push(t?.text);
          }
          return { id: String(a.id ?? ""), name: String(a.name ?? ""), adset_id: String(a.adset_id ?? ""), status: String(a.status ?? ""), texts };
        }),
      };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // ═══ 이식 3단계 — 기존광고 중 OFF (원본 offsets) ═══
    // Meta 활동 로그(약 90일)의 update_ad_set_run_status 이벤트: new_value 1=활성, 그 외=비활성.
    // activities는 최신순이라 세트별 첫 이벤트 = 기간 내 마지막 상태. 마지막이 비활성인 세트만(껐다 켠 세트 제외), 테스트 세트 제외.
    // 한계: 세트 스위치를 직접 끈 것 기준 — 캠페인을 통째로 끈 경우는 세트 이벤트가 없어 안 잡힌다 (가이드 §7-4).
    // 세트 켜짐/꺼짐 변경 이력 (2026-10-24) — 기간 안의 update_ad_set_run_status 전부 (테스트 세트 포함), 세트 이름 붙여서. 5분 캐시
    if (action === "offdates") {   // 꺼진 날짜 저장분 따라잡기·확인 (관리자) — 처음 62일치를 채울 때 여러 번 부른다
      const od = await offDatesAdvance(c, Math.min(8, Math.max(1, Math.round(num(url.searchParams.get("steps") ?? "4")))), url.searchParams.get("reset") === "1");
      return json({ upto: od.upto, caught: od.caught, n: Object.keys(od.off).length, reon: Object.keys(od.reon).length });
    }
    if (action === "statusevents") {
      const s = url.searchParams.get("start_date") ?? seoulToday();
      const e = url.searchParams.get("end_date") ?? s;
      const cacheKey = `meta:statusevents:v2:${s}:${e}`;
      const pre = await metaPre(cacheKey, 5 * 60 * 1000);
      if (pre) return pre;
      const acts = await graphGetAll(`${c.account}/activities`, { fields: "event_type,event_time,object_id,object_name,extra_data",
        since: String(Math.floor(Date.parse(`${s}T00:00:00+09:00`) / 1000)), until: String(Math.floor(Date.parse(`${addDays(e, 1)}T00:00:00+09:00`) / 1000)), limit: "500" }, c.token, 8);
      const events = acts.filter((r) => /^update_(ad_set|campaign)_run_status$/.test(String(r.event_type ?? ""))).map((r) => {
        let nv = 0; try { const raw = r.extra_data; const extra = typeof raw === "string" ? JSON.parse(raw) : (raw as Record<string, unknown>) ?? {}; nv = num(((extra.run_status ?? {}) as Record<string, unknown>).new_value); } catch { /* 없음 */ }
        return { time: String(r.event_time ?? ""), id: String(r.object_id ?? ""), name: String(r.object_name ?? ""), on: nv === 1, level: String(r.event_type).includes("campaign") ? "campaign" : "adset" };
      }).filter((x) => x.id);
      const body = { events };
      await cacheSet(cacheKey, body);
      return json(body);
    }
    if (action === "offsets") {
      const s = url.searchParams.get("start_date") ?? addDays(seoulToday(), -7);
      const e = url.searchParams.get("end_date") ?? seoulToday();
      const cacheKey = `meta:offsets:${s}:${e}`;
      const pre = await metaPre(cacheKey, 5 * 60 * 1000);   // 60초 → 5분 (한도 방어), 사용량 80%↑면 15분
      if (pre) return pre;

      const [acts, allSets] = await Promise.all([
        graphGetAll(`${c.account}/activities`, {
          fields: "event_type,event_time,object_id,extra_data",
          since: s,
          until: addDays(e, 1),   // until은 그 날 0시 기준 → 하루 더해 종료일 포함
          limit: "500",
        }, c.token, 8),
        // ids 배치 조회는 삭제 세트가 섞이면 통째로 실패 → 전체 목록 (삭제분은 목록에 없어 자연히 걸러짐)
        graphGetAll(`${c.account}/adsets`, { fields: "id,name,status,effective_status,created_time", limit: "500" }, c.token),
      ]);

      const last = new Map<string, { off: boolean; time: string }>();
      for (const r of acts) {
        if (String(r.event_type ?? "") !== "update_ad_set_run_status") continue;
        const id = String(r.object_id ?? "");
        if (last.has(id)) continue;
        let nv = 0;
        try {
          const raw = r.extra_data;
          const extra = typeof raw === "string" ? JSON.parse(raw) : (raw as Record<string, unknown>) ?? {};
          nv = num(((extra.run_status ?? {}) as Record<string, unknown>).new_value);
        } catch { /* extra_data 없음/비JSON — 건너뜀 */ }
        if (!nv) continue;
        last.set(id, { off: nv !== 1, time: String(r.event_time ?? "") });
      }

      const info = new Map(allSets.map((r) => [String(r.id), r]));
      const offAll = [...last.entries()]
        .filter(([id, v]) => v.off && info.has(id) && !/test/i.test(String(info.get(id)?.name ?? "")))
        .map(([id]) => id);
      const offIds = offAll.slice(0, 200);

      const kstDate = (iso: string) => {
        const d = new Date(iso);
        return isNaN(d.getTime()) ? "" : new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(d);
      };

      let metric = new Map<string, Record<string, unknown>>();
      if (offIds.length) {
        const setFilter = JSON.stringify([{ field: "adset.id", operator: "IN", value: offIds }]);
        const insParams = {
          time_range: JSON.stringify({ since: "2024-01-01", until: seoulToday() }),   // 등록 이후 누적 (테스트 소재와 같은 기준)
          level: "adset",
          fields: "adset_id,spend,actions,action_values",
          limit: "500",
        };
        const insRows = await graphGetAll(`${c.account}/insights`, { ...insParams, filtering: setFilter }, c.token)
          .catch(() => [] as Record<string, unknown>[]);
        metric = new Map(insRows.map((r) => [String(r.adset_id ?? ""), r]));
      }

      const sets = offIds.map((id) => {
        const d0 = info.get(id) ?? {};
        const ev = last.get(id)!;
        const m = metric.get(id);
        return {
          id,
          name: String(d0.name ?? ""),
          created_time: String(d0.created_time ?? ""),
          reg_date: kstDate(String(d0.created_time ?? "")),
          off_time: ev.time,
          off_date: kstDate(ev.time),
          reactivated: String(d0.effective_status ?? "") === "ACTIVE",   // 기간 내 마지막은 OFF였지만 이후 다시 켜진 세트
          spend: m ? num(m.spend) : 0,
          purchases: m ? pickPurchase(m.actions) : 0,
          value: m ? pickPurchase(m.action_values) : 0,
        };
      });

      const body = {
        fetched_at: new Date().toISOString(),
        period: { start: s, end: e },
        count: sets.length,
        truncated: offAll.length > offIds.length,
        sets,
      };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // ═══ 시간대별 성과 (원본 hourlystats) — 예산 변경 '영향 분석'용: 어제~오늘 시간별 지출·구매 ═══
    // breakdowns=hourly_stats_aggregated_by_advertiser_time_zone = 광고계정 시간대(한국) 기준 시간 버킷. time_increment=1로 날짜 분리 → 최대 48행. 5분 캐시.
    // ── 상품 일별 이력 (2026-10-26, 읽기 전용): 광고 이름에 q가 들어간 광고의 일별 지출·구매 + 캠페인 예산 방식(CBO/ABO) — CBO vs ABO 이력 분석용. 지난 기간은 24시간 캐시
    /* 시즌 상품 관리 — 세트 × 주 광고 기록 (seasonHist 주석 참고). 로그인한 누구나(상품팀·컨텐츠마케터가 같이 본다 — 지출·ROAS는 내 소재 성과에서 이미 보임). 3시간 캐시, 따라잡는 중엔 캐시 안 함 */
    if (action === "seasonhist") {
      const today = seoulToday(), cacheKey = `meta:seasonhist:v3:${today}`;
      const steps = Math.min(4, Math.max(1, Number(url.searchParams.get("steps")) || 2));
      const pre = await metaPre(cacheKey, 3 * 3600_000);
      if (pre) return pre;
      let body;
      try { body = await seasonHist(c, today, steps); }
      catch (e) { return await staleOr(e, [cacheKey, `meta:seasonhist:v3:${addDays(today, -1)}`]); }
      if (body.caught && !body.partial) await cacheSet(cacheKey, body);
      return json(body);
    }
    if (action === "proddaily") {
      const q = (url.searchParams.get("q") ?? "").normalize("NFC").trim();
      const since = url.searchParams.get("since") ?? "", until = url.searchParams.get("until") ?? "";
      if (!q || q.length > 40 || !DAY_RE.test(since) || !DAY_RE.test(until) || since > until) return json({ error: "q·since·until 형식 오류" }, 400);
      const t = seoulToday();
      const cacheKey = `meta:proddaily:${q}:${since}:${until}`;
      const pre = await metaPre(cacheKey, until < t ? 24 * 3600_000 : 10 * 60_000);
      if (pre) return pre;
      const [ins, camps] = await Promise.all([
        graphGetAll(`${c.account}/insights`, { level: "ad", time_range: JSON.stringify({ since, until }), time_increment: "1",
          filtering: JSON.stringify([{ field: "ad.name", operator: "CONTAIN", value: q }]),
          fields: "ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,spend,actions,action_values", limit: "500" }, c.token, 40),
        graphGetAll(`${c.account}/campaigns`, { fields: "id,name,daily_budget,lifetime_budget,created_time", limit: "500" }, c.token, 4),
      ]);
      const rows = ins.map((r) => ({ d: String(r.date_start ?? ""), ad_id: String(r.ad_id ?? ""), ad: String(r.ad_name ?? ""), set_id: String(r.adset_id ?? ""), set: String(r.adset_name ?? ""),
        camp_id: String(r.campaign_id ?? ""), camp: String(r.campaign_name ?? ""), sp: num(r.spend), p: pickPurchase(r.actions), v: pickPurchase(r.action_values) })).filter((r) => r.sp > 0 || r.p > 0);
      const cmap = Object.fromEntries(camps.map((x) => [String(x.id), { name: String(x.name ?? ""), cbo: num(x.daily_budget) > 0 || num(x.lifetime_budget) > 0, budget: num(x.daily_budget), created: String(x.created_time ?? "") }]));
      const body = { q, since, until, rows, camps: cmap, pages_capped: ins.length >= 20000 };
      await cacheSet(cacheKey, body);
      return json(body);
    }
    /* 지난 소재 찾기 (2026-10-27 사용자 요청) — 끌올할 상품명으로 작년 1월부터 돌았던 광고를 모아 같은 소재(영상 id·이미지 해시·인스타 게시물)끼리 묶는다.
       성과는 클릭 7일 구매. 꺼지거나 지운 광고까지 (ad.effective_status 전부). 지난 기간은 6시간 캐시 */
    if (action === "pastcre") {
      const q = (url.searchParams.get("q") ?? "").normalize("NFC").trim();
      const since = url.searchParams.get("since") ?? "", until = url.searchParams.get("until") ?? "";
      if (!q || q.length > 40 || !DAY_RE.test(since) || !DAY_RE.test(until) || since > until) return json({ error: "q·since·until 형식 오류" }, 400);
      const cacheKey = `meta:pastcre:v3:${q}:${since}:${until}`;
      const pre = await metaPre(cacheKey, 6 * 3600_000);
      if (pre) return pre;
      const ALL_ST = ["ACTIVE", "PAUSED", "DELETED", "ARCHIVED", "CAMPAIGN_PAUSED", "ADSET_PAUSED", "DISAPPROVED", "WITH_ISSUES", "IN_PROCESS", "PENDING_REVIEW", "PREAPPROVED"];
      // 넓은 검색어('니트')는 한 번에 요청하면 Meta가 400 Invalid parameter (2026-10-27 실측) → 6개월씩, 그래도 실패하면 그 구간을 한 달씩
      const insQ = (a: string, b: string) => graphGetAll(`${c.account}/insights`, { level: "ad", time_range: JSON.stringify({ since: a, until: b }), time_increment: "monthly",
        filtering: JSON.stringify([{ field: "ad.name", operator: "CONTAIN", value: q }, { field: "ad.effective_status", operator: "IN", value: ALL_ST }]),
        action_attribution_windows: JSON.stringify(["7d_click", "default"]),
        fields: "ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,spend,actions,action_values", limit: "500" }, c.token, 10);
      const monthEnd = (d: string) => { const x = new Date(d.slice(0, 7) + "-01T00:00:00Z"); x.setUTCMonth(x.getUTCMonth() + 1); x.setUTCDate(0); return x.toISOString().slice(0, 10); };
      const ins: Record<string, unknown>[] = [];
      for (let a = since; a <= until;) {
        let b = monthEnd(a); for (let k = 0; k < 5; k++) b = monthEnd(addDays(b, 1)); if (b > until) b = until;
        try { ins.push(...await insQ(a, b)); }
        catch { for (let m = a; m <= b; m = addDays(monthEnd(m), 1)) ins.push(...await insQ(m, monthEnd(m) > b ? b : monthEnd(m))); }
        a = addDays(b, 1);
      }
      type Ad = { ad_id: string; ad: string; set_id: string; set: string; camp_id: string; camp: string; sp: number; p: number; v: number; first: string; last: string };
      const byAd = new Map<string, Ad>();
      for (const r of ins) {
        const id = String(r.ad_id ?? ""); if (!id) continue;
        const d = String(r.date_start ?? ""), e = String(r.date_stop ?? d), sp = num(r.spend), p = pickPurchase(r.actions, "7d_click"), v = pickPurchase(r.action_values, "7d_click");
        const a = byAd.get(id) ?? { ad_id: id, ad: String(r.ad_name ?? ""), set_id: String(r.adset_id ?? ""), set: String(r.adset_name ?? ""), camp_id: String(r.campaign_id ?? ""), camp: String(r.campaign_name ?? ""), sp: 0, p: 0, v: 0, first: d, last: e };
        a.sp += sp; a.p += p; a.v += v; if (d < a.first) a.first = d; if (e > a.last) a.last = e; byAd.set(id, a);
      }
      const ads = [...byAd.values()].filter((a) => a.sp > 0).sort((x, y) => y.sp - x.sp).slice(0, 400);
      // 소재 키 — 계정 광고 목록을 id로 걸러 50개씩 (?ids=는 v26부터 막힘, 2026-10-27 실측). 인스타 게시물 광고는 영상·이미지 값이 비어 effective_instagram_media_id로 묶는다
      const meta = new Map<string, Record<string, unknown>>(); let metaErr = "";
      const F1 = "id,created_time,effective_status,adset{effective_status},creative.thumbnail_width(200).thumbnail_height(200){id,thumbnail_url,object_type,video_id,image_hash,effective_instagram_media_id}";
      const F2 = "id,created_time,effective_status,adset{effective_status},creative{id,thumbnail_url,object_type,video_id,image_hash}";
      for (let i = 0; i < ads.length; i += 50) {
        const filtering = JSON.stringify([{ field: "id", operator: "IN", value: ads.slice(i, i + 50).map((a) => a.ad_id) }, { field: "effective_status", operator: "IN", value: ALL_ST }]);
        let r: Record<string, unknown>[] = [];
        try { r = await graphGetAll(`${c.account}/ads`, { filtering, fields: F1, limit: "50" }, c.token, 2); } catch (e1) { metaErr = String(e1).slice(0, 200); try { r = await graphGetAll(`${c.account}/ads`, { filtering, fields: F2, limit: "50" }, c.token, 2); metaErr = ""; } catch (e2) { metaErr += " | " + String(e2).slice(0, 200); } }
        for (const x of r) meta.set(String(x.id), x);
      }
      const camps = await graphGetAll(`${c.account}/campaigns`, { fields: "id,daily_budget,lifetime_budget", limit: "500" }, c.token, 4).catch(() => []);
      const cbo = new Set(camps.filter((x) => num(x.daily_budget) > 0 || num(x.lifetime_budget) > 0).map((x) => String(x.id)));
      type G = { key: string; thumb: string; is_video: boolean; sp: number; p: number; v: number; first: string; last: string; live: boolean; up: string; ads: (Ad & { st: string; set_st: string; cbo: boolean; creative_id: string })[] };
      const groups = new Map<string, G>();
      for (const a of ads) {
        const m = meta.get(a.ad_id) ?? {}, cr = (m.creative ?? {}) as Record<string, unknown>, st = String(m.effective_status ?? "DELETED"), setSt = String(((m.adset ?? {}) as Record<string, unknown>).effective_status ?? "");
        const key = cr.video_id ? "v:" + cr.video_id : cr.image_hash ? "i:" + cr.image_hash : cr.effective_instagram_media_id ? "g:" + cr.effective_instagram_media_id : cr.id ? "c:" + cr.id : "a:" + a.ad_id;
        const g = groups.get(key) ?? { key, thumb: String(cr.thumbnail_url ?? ""), is_video: !!cr.video_id || String(cr.object_type ?? "") === "VIDEO", sp: 0, p: 0, v: 0, first: a.first, last: a.last, live: false, up: "", ads: [] };
        const ct = String(m.created_time ?? "").slice(0, 10); if (ct && (!g.up || ct < g.up)) g.up = ct;   // 업로드 = 그 소재로 만든 가장 이른 광고 (2026-10-27 기본 정렬)
        g.sp += a.sp; g.p += a.p; g.v += a.v; if (a.first < g.first) g.first = a.first; if (a.last > g.last) g.last = a.last;
        if (st === "ACTIVE" && setSt === "ACTIVE") g.live = true;
        if (!g.thumb && cr.thumbnail_url) g.thumb = String(cr.thumbnail_url);
        g.ads.push({ ...a, st, set_st: setSt, cbo: cbo.has(a.camp_id), creative_id: String(cr.id ?? "") });
        groups.set(key, g);
      }
      const body = { q, since, until, groups: [...groups.values()].sort((x, y) => y.p - x.p), ads_capped: byAd.size > 400, pages_capped: ins.length >= 10000, ...(metaErr ? { meta_err: maskTok(metaErr) } : {}) };
      if (!metaErr) await cacheSet(cacheKey, body);
      return json(body);
    }
    if (action === "hourlystats") {
      const objId = url.searchParams.get("object_id") ?? "";
      if (objId !== "account" && !/^\d{5,25}$/.test(objId)) return json({ error: "object_id 필수 (광고세트/캠페인 id 또는 account)" }, 400);   // account = 계정 전체 (2026-10-29 주말 모드 분석)
      const dayP = url.searchParams.get("day") ?? "";   // 특정 날 하루만 (2026-10-26: 지난 날 감액 시각 전후 분석용) — 없으면 어제+오늘
      const t = DAY_RE.test(dayP) ? dayP : seoulToday(), y = DAY_RE.test(dayP) ? dayP : addDays(t, -1);
      const cacheKey = `meta:hourly:${objId}:${y}:${t}`;
      const pre = await metaPre(cacheKey, DAY_RE.test(dayP) && dayP < seoulToday() ? 24 * 60 * 60 * 1000 : 5 * 60 * 1000);   // 지난 날은 안 바뀌니 하루 캐시
      if (pre) return pre;
      const body = await graphGet(`${objId === "account" ? c.account : objId}/insights`, {
        time_range: JSON.stringify({ since: y, until: t }),
        time_increment: "1",
        breakdowns: "hourly_stats_aggregated_by_advertiser_time_zone",
        fields: "spend,actions,action_values",
        limit: "100",
      }, c.token);
      const rows = ((body.data ?? []) as Record<string, unknown>[]).map((r) => ({
        date: String(r.date_start ?? ""),
        hour: parseInt(String(r.hourly_stats_aggregated_by_advertiser_time_zone ?? "0").slice(0, 2), 10) || 0,
        spend: num(r.spend),
        purchases: pickPurchase(r.actions),
        value: pickPurchase(r.action_values),
      }));
      const out = { today: t, yesterday: y, rows };
      await cacheSet(cacheKey, out);
      return json(out);
    }

    // ═══ 예산 변경 이력 (원본 budgethistory) — Meta 활동 로그에서 예산 이벤트만 추출, 60초 캐시 ═══
    // 이벤트 타입 실측: update_ad_set_budget / update_campaign_budget 두 가지가 금액 변경.
    // extra_data는 중첩 JSON: {old_value:{old_value:30000}, new_value:{new_value:50000, additional_value:"(일일 기준)"}}
    // ⚠ object_type은 Meta 옛 명칭(CAMPAIGN=광고세트!) — 층 판정은 event_type으로 (가이드 §7-4). event_time은 UTC.
    if (action === "budgethistory") {
      const s = url.searchParams.get("start_date") ?? seoulToday();
      const e = url.searchParams.get("end_date") ?? seoulToday();
      const cacheKey = `meta:budgethist:${s}:${e}`;
      const sync = await syncInfo();
      const pre = url.searchParams.get("nocache") === "1" ? null : await metaPre(cacheKey, sync.sync_at && s === seoulToday() && e === s ? 12 * 60 * 1000 : 5 * 60 * 1000);   // nocache: 시각 기준 원복이 방금 바꾼 예산까지 봐야 할 때
      if (pre) return pre;
      const body = await fetchBudgetHistory(c, s, e);
      await cacheSet(cacheKey, body);
      return withMeta(body, sync);
    }

    // ═══ 대시보드 상태 저장소 (ad_test_state · best_ads) ═══
    // 원본은 별도 db 프록시 함수를 썼지만(가이드 §5-2 어댑터 지점) 이 프로젝트는 함수 하나로 — DASH_KEY 인증 뒤에서만 접근.
    // ⚠ DASH_KEY를 안 설정하면 anon key만으로 판정 기록을 바꿀 수 있으니 반드시 설정할 것.
    if (action === "state_list") {
      const rows: unknown[] = [];
      for (let off = 0; off < 20000; off += 1000) {   // 2026-09-21 기준 500행 — PostgREST 1,000행 한도를 넘으면 판정·숨김이 조용히 빠지므로 페이지로
        const r = await dbRest(`ad_test_state?select=*&order=ad_id.asc&limit=1000&offset=${off}`);
        if (!r.ok) break;
        const page = await r.json() as unknown[]; rows.push(...page);
        if (page.length < 1000) break;
      }
      return json(rows);
    }
    if (action === "state_save" && req.method === "POST") {
      const raw = await req.json();
      const list = (Array.isArray(raw) ? raw : [raw]).map((x) => sanitizeState(x as Record<string, unknown>)).filter(Boolean).slice(0, 200);
      if (!list.length) return json({ error: "저장할 행이 없습니다" }, 400);
      const r = await dbRest("ad_test_state?on_conflict=ad_id", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=representation" },
        body: JSON.stringify(list),
      });
      if (!r.ok) return json({ error: "DB 저장 실패: " + (await r.text()).slice(0, 200) }, 500);
      return json({ ok: true, rows: await r.json() });
    }
    if (action === "best_list") {
      const r = await dbRest("best_ads?select=*&order=created_at.desc");
      return json(r.ok ? await r.json() : []);
    }
    if (action === "best_add" && req.method === "POST") {
      const raw = await req.json();
      const rows = (Array.isArray(raw) ? raw : [raw])
        .map((x) => x as Record<string, unknown>)
        .filter((x) => /^\d{5,25}$/.test(String(x.adset_id ?? "")))
        .map((x) => ({ adset_id: String(x.adset_id), adset_name: String(x.adset_name ?? "").slice(0, 300), added_by: String(x.added_by ?? "dashboard").slice(0, 60), created_at: new Date().toISOString() }))
        .slice(0, 100);
      if (!rows.length) return json({ error: "adset_id가 없습니다" }, 400);
      const r = await dbRest("best_ads?on_conflict=adset_id", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(rows),
      });
      if (!r.ok) return json({ error: "DB 저장 실패: " + (await r.text()).slice(0, 200) }, 500);
      return json({ ok: true, count: rows.length });
    }
    /* 베스트에 담은 뒤 Meta에서 세트명을 바꾼 경우 — 저장된 이름만 고친다 (best_add는 담은 날짜·사람까지 덮어써 순서가 바뀌므로 따로 둠) */
    if (action === "best_rename" && req.method === "POST") {
      const raw = await req.json();
      const rows = (Array.isArray(raw) ? raw : [raw]).map((x) => x as Record<string, unknown>)
        .filter((x) => /^\d{5,25}$/.test(String(x.adset_id ?? "")) && String(x.adset_name ?? "").trim()).slice(0, 100);
      for (const x of rows) await dbRest(`best_ads?adset_id=eq.${String(x.adset_id)}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ adset_name: String(x.adset_name).normalize("NFC").slice(0, 300) }) });
      return json({ ok: true, count: rows.length });
    }
    if (action === "best_del" && req.method === "POST") {
      const { adset_id } = await req.json() as { adset_id?: unknown };
      if (!/^\d{5,25}$/.test(String(adset_id ?? ""))) return json({ error: "adset_id 형식 오류" }, 400);
      const r = await dbRest(`best_ads?adset_id=eq.${adset_id}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
      if (!r.ok) return json({ error: "DB 삭제 실패: " + (await r.text()).slice(0, 200) }, 500);
      return json({ ok: true });
    }

    return json({ error: "unknown action" }, 400);
  } catch (e) {
    if (isRateLimit(e)) {
      const until = await setCooldown(e);
      const stale = curKey() ? await cacheGetAny(curKey()) : null;
      if (stale) return withMeta(stale, { stale: true, cooldown_until: until, error: String((e as Error).message).slice(0, 200) });
      return json({ error: "Meta 조회 한도 초과 — 잠시 후 자동 재시도", rate_limited: true, cooldown_until: until }, 429);
    }
    return json({ error: maskTok(String(e)).slice(0, 400) }, 500);
  }
}
