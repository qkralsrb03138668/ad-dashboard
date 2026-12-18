// ═══════════════════════════════════════════════════════════════
// cafe24-perf — 판매 성과 이식용 Edge Function (danarobe/dnrb-dashboard 에서 발췌, 2026-09-04)
//   GET ?action=performance&start_date=YYYY-MM-DD&end_date=YYYY-MM-DD
//     → { period, product_count, rows:[{product_no, product_name, paid_qty, order_amount, cancel_qty, price, supply_price}] }
//   GET ?action=netreturns&start_date&end_date
//     → { period, basis:"item_delivered_date", totals:{total_qty, return_qty, net_return_rate}, rows:[{..., options:[...]}] }
//   GET ?action=returnreasons&start_date&end_date
//     → { period, items:[{product_no, product_name, option, qty, date, request, accept, claim}] }
//
// 데이터 출처
//   판매수량·주문금액 — 카페24 애널리틱스 API /products/sales (scope mall.read_analytics)
//   취소·반품 수량·사유 — Admin API /admin/orders (embed=items, scope mall.read_order)
//   판매가·공급가     — Admin API /admin/products (scope mall.read_product)
//
// 필요 secrets: CAFE24_MALL_ID, CAFE24_CLIENT_ID, CAFE24_CLIENT_SECRET (+ 기존 DASH_KEY로 인증)
// 필요 테이블: api_tokens, api_cache (sql/schema.sql)
// 최초 1회 카페24 OAuth 인증: cafe24-oauth?action=start
//
// 인증은 meta-ads와 같은 DASH_KEY(x-dash-key). 저장 기록(perf_archive)도 이 함수의 archive_* 액션으로만 접근한다.
// 카페24 판매 데이터(매출 금액 포함)가 나가므로 DASH_KEY 없이 운영하지 말 것.
// ═══════════════════════════════════════════════════════════════
import { cacheGet, cacheSet, getAuth, canMenu, dbRest, handleOptions, json, getToken, saveToken } from "../_shared/util.ts";
import Anthropic from "npm:@anthropic-ai/sdk";
import { badCopy, COPY_EXAMPLES_HUMAN, COPY_EXAMPLE_LONG, COPY_LONG_RULES, COPY_PROMPT_ORIGINAL, stripLeadNotes, stripNotes, tidyCopy } from "./ad-copy-prompt.ts";

// ── 상품별 광고 문구 (product_copy) — 소재 등록에서 상품이 정해지면 저장본 재사용, 없으면 [AI 문구 생성] 버튼으로 생성·고정 ──
const SHOP_URL = Deno.env.get("SHOP_URL") ?? "https://danarobe.com";
const COPY_MODEL = "claude-opus-5";
const stripHtml = (h: unknown) => String(h ?? "").replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&amp;|&lt;|&gt;|&quot;/g, (m) => ({ "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"' }[m] ?? " ")).replace(/\s+/g, " ").trim();

async function productFacts(no: number, token: string): Promise<string> {
  const p = ((await apiGet(`${API_BASE}/admin/products/${no}?fields=product_no,product_name,price,summary_description,simple_description,description,product_material,product_tag`, token)).product ?? {}) as Record<string, unknown>;
  let options = "";
  try {
    const o = (await apiGet(`${API_BASE}/admin/products/${no}/options`, token)).options as Record<string, unknown> | undefined;
    const list = (o?.options ?? []) as Record<string, unknown>[];
    options = list.map((x) => `${x.option_name}: ${((x.option_value ?? []) as Record<string, unknown>[]).map((v) => v.option_text).join(", ")}`).join(" / ");
  } catch { /* 옵션 없음 */ }
  const desc = stripHtml(p.description).slice(0, 3000);
  return [
    `상품명: ${p.product_name ?? ""}`, `판매가: ${p.price ?? ""}원`,
    options ? `옵션: ${options}` : "", p.product_material ? `소재: ${p.product_material}` : "",
    p.summary_description ? `요약: ${stripHtml(p.summary_description)}` : "", p.simple_description ? `간략설명: ${stripHtml(p.simple_description)}` : "",
    p.product_tag ? `태그: ${p.product_tag}` : "", desc ? `상세설명 텍스트(이미지는 제외): ${desc}` : "상세설명은 이미지뿐이라 텍스트 없음",
  ].filter(Boolean).join("\n");
}

async function generateCopy(no: number, token: string): Promise<{ message: string; usage: unknown }> {
  const key = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
  if (!key) throw new Error("ANTHROPIC_API_KEY 미설정 — AI키-등록.command 로 등록하세요");
  const facts = await productFacts(no, token);
  const url = `${SHOP_URL}/product/detail.html?product_no=${no}`;
  const client = new Anthropic({ apiKey: key });
  const system = [
    { type: "text" as const, text: `${COPY_PROMPT_ORIGINAL}\n\n${COPY_LONG_RULES}\n\n${COPY_EXAMPLES_HUMAN}\n\n${COPY_EXAMPLE_LONG}`, cache_control: { type: "ephemeral" as const } },
  ];
  // deno-lint-ignore no-explicit-any
  const res: any = await client.beta.messages.create({
    model: COPY_MODEL, max_tokens: 16000,   // 생각 토큰이 max_tokens에 포함돼 4000이면 문구가 잘릴 수 있다
    betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
    output_config: { effort: "high" },   // 2026-09-17 사용자 지정: 문구는 Opus 5 · 높음 (최대는 상품당 3~6분이라 변경)
    system,
    tools: [{ type: "web_fetch_20260209", name: "web_fetch", allowed_domains: [SHOP_URL.replace(/^https?:\/\//, "")], max_uses: 2 }],
    messages: [{ role: "user", content: `아래 상품의 광고 문구를 운영자 후기형(기본)으로 써줘. 상품 페이지(${url})를 열어 컬러·옵션·후기·상세 이미지 속 텍스트를 확인하고, 카페24에서 받은 상품 정보도 근거로 써. 완성 카피만 출력.\n\n[카페24 상품 정보]\n${facts}` }],
  } as any);
  if (res.stop_reason === "refusal") throw new Error("문구 생성이 거부되었습니다 (안전 분류)");
  const message = (res.content ?? []).filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join("\n");
  const tidy = tidyCopy(stripNotes(message));   // 안내문 제거 → 빈 줄 하나·한 줄 18자 이내
  const why = badCopy(tidy); if (why) throw new Error(`문구 생성 실패 — ${why}. 다시 시도해 주세요`);
  return { message: tidy, usage: res.usage };
}

const MALL_ID = Deno.env.get("CAFE24_MALL_ID")!;
const CLIENT_ID = Deno.env.get("CAFE24_CLIENT_ID")!;
const CLIENT_SECRET = Deno.env.get("CAFE24_CLIENT_SECRET")!;
const API_BASE = `https://${MALL_ID}.cafe24api.com/api/v2`;
const DATA_BASE = "https://ca-api.cafe24data.com";
const API_VERSION = "2026-09-01";   // 앱 등록 시 배정된 버전 (2026-03-01은 이 앱에서 거부됨 — 카페24가 폐기하면 올릴 것)

// ── 액세스 토큰 확보 (만료 임박 시 refresh) — cafe24-claims와 동일 로직 ──
// force=true: 저장된 만료시각과 무관하게 강제 재발급 (401 복구용 — 동시 갱신 경쟁으로
// 다른 인스턴스가 새 토큰을 발급하면 기존 토큰이 무효화되어 만료시각만으론 판단 불가)
async function getAccessToken(force = false): Promise<string> {
  const t = await getToken("cafe24");
  if (!t?.refresh_token) throw new Error("카페24 미연동: 먼저 cafe24-oauth?action=start 로 인증하세요.");

  const expiresAt = t.expires_at ? new Date(t.expires_at).getTime() : 0;
  const stillValid = expiresAt - Date.now() > 5 * 60 * 1000;
  if (!force && stillValid && t.access_token) return t.access_token;

  const basic = btoa(`${CLIENT_ID}:${CLIENT_SECRET}`);
  const res = await fetch(`${API_BASE}/oauth/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token }),
  });
  const body = await res.json();
  if (!res.ok) {
    // 다른 인스턴스가 먼저 갱신했을 수 있음 → 잠시 후 DB의 최신 토큰 재사용
    await new Promise((r) => setTimeout(r, 1500));
    const latest = await getToken("cafe24");
    if (latest?.access_token && latest.access_token !== t.access_token) return latest.access_token;
    throw new Error(`토큰 갱신 실패 ${res.status}: ${JSON.stringify(body)} — 재인증이 필요할 수 있습니다.`);
  }

  const now = Date.now();
  await saveToken({
    provider: "cafe24",
    access_token: String(body.access_token ?? ""),
    refresh_token: String(body.refresh_token ?? t.refresh_token),
    expires_at: body.expires_at
      ? new Date(String(body.expires_at)).toISOString()
      : new Date(now + 2 * 3600 * 1000).toISOString(),
    refresh_expires_at: body.refresh_token_expires_at
      ? new Date(String(body.refresh_token_expires_at)).toISOString()
      : new Date(now + 14 * 24 * 3600 * 1000).toISOString(),
  });
  return String(body.access_token);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 카페24 요청 한도(429 "Too much requests occur. (40/40)") — 홈처럼 여러 조회가 겹치면 쉽게 걸린다.
// 버킷이 다시 차기를 기다렸다가 재시도한다. Retry-After가 오면 그 값을 우선 따른다.
const RATE_LIMIT_RETRIES = 6;

async function apiGet(url: string, token: string): Promise<Record<string, unknown>> {
  const doFetch = (tk: string) => fetch(url, {
    headers: {
      Authorization: `Bearer ${tk}`,
      "Content-Type": "application/json",
      "X-Cafe24-Api-Version": API_VERSION,
    },
  });
  let res = await doFetch(token);
  if (res.status === 401) {
    // 동시 갱신 경쟁으로 토큰이 무효화된 경우 → 강제 재발급 후 1회 재시도
    res = await doFetch(await getAccessToken(true));
  }
  for (let i = 0; res.status === 429 && i < RATE_LIMIT_RETRIES; i++) {
    const ra = Number(res.headers.get("Retry-After"));
    await res.body?.cancel();
    await sleep(isFinite(ra) && ra > 0 ? ra * 1000 : Math.min(1000 * 2 ** i, 8000));
    res = await doFetch(token);
  }
  const body = await res.json();
  if (!res.ok) throw new Error(`GET ${url.replace(/\?.*$/, "")} → ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

// 애널리틱스 API 페이지네이션 수집 (limit 최대 1000)
async function collectData(
  path: string, listKey: string, params: URLSearchParams, token: string,
): Promise<Record<string, unknown>[]> {
  const LIMIT = 1000;
  const all: Record<string, unknown>[] = [];
  for (let offset = 0; offset <= 20000; offset += LIMIT) {
    const p = new URLSearchParams(params);
    p.set("limit", String(LIMIT));
    p.set("offset", String(offset));
    const body = await apiGet(`${DATA_BASE}${path}?${p}`, token);
    const items = (body[listKey] ?? []) as Record<string, unknown>[];
    all.push(...items);
    if (items.length < LIMIT) break;
  }
  return all;
}

const num = (v: unknown) => {
  const n = parseFloat(String(v ?? "0"));
  return isFinite(n) ? n : 0;
};

// ── 주문 페이지네이션 (카페24 offset 상한 회피) ────────────────────────────
// 카페24는 offset이 15,000 이상이면 422를 준다:
//   "[Start location of list] must be less than 15000. (parameter.offset)"
// 분석 기간이 한 달만 돼도 패딩 포함 주문이 16,000건을 넘어(실측 7/1~7/31 → 16,321건)
// 조회 도중 422 → 500으로 죽었다. 그래서 **기간을 조각내어 조각마다 offset을 0부터 다시 센다.**
// 조각 크기는 /count로 실측해 정하고(상한을 넘으면 반으로 쪼갬), 조각들은 동시에 처리해 시간을 줄인다.
const CAFE24_MAX_OFFSET = 15000;
// 카페24는 조회 기간도 3개월 이내로 제한한다("...should be within 3 months days..." 422).
// 패딩(e+30일)까지 더하면 두 달짜리 분석도 넘길 수 있으므로 처음부터 80일 이하로 잘라 시작한다.
const MAX_RANGE_DAYS = 80;
const ORDER_PAGE = 500;
// 홈은 취소반품·판매성과·재고대조를 한꺼번에 부르므로, 조회 하나가 쓰는 동시 요청 수를 낮게 잡는다
// (전에 3으로 뒀다가 홈에서 3개월을 고르면 카페24 429가 났다)
const CHUNK_CONCURRENCY = 2;

const dayMs = 24 * 3600 * 1000;
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);

// /count에는 **embed·fields를 넘기면 안 된다** — 그러면 카페24가 {count:N} 대신 []를 돌려줘서
// 건수가 0으로 읽히고 조회 범위가 통째로 버려진다(실측). 집계 대상에 영향을 주는 것만 남긴다.
const COUNT_PARAMS = new Set(["date_type", "order_status"]);
const countFilter = (filter: string) =>
  filter.split("&").filter((kv) => COUNT_PARAMS.has(kv.split("=")[0])).join("&");

// 반환값 -1 = 개수를 읽지 못함 (형식이 예상과 다름) → 쪼개지 말고 통째로 읽게 한다
async function countOrders(token: string, qs: string): Promise<number> {
  const body = await apiGet(`${API_BASE}/admin/orders/count?${qs}`, token);
  const c = (body as Record<string, unknown>).count;
  return c === undefined || c === null ? -1 : num(c);
}

// [s,e]를 offset 상한 안에 들어오는 날짜 조각들로 나눈다 (하루까지 쪼개도 넘치면 그대로 두고 상한까지만 읽음)
async function splitOrderRanges(token: string, filter: string, s: string, e: string): Promise<[string, string][]> {
  const cf = countFilter(filter);
  const out: [string, string][] = [];
  // 3개월 제한부터 피하고 시작 — 80일 이하 조각으로 미리 나눈다
  const stack: [string, string][] = [];
  for (let t = new Date(s).getTime(), end = new Date(e).getTime(); t <= end;) {
    const chunkEnd = Math.min(t + (MAX_RANGE_DAYS - 1) * dayMs, end);
    stack.push([ymd(t), ymd(chunkEnd)]);
    t = chunkEnd + dayMs;
  }
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const c = await countOrders(token, `start_date=${a}&end_date=${b}&${cf}`);
    if (c === 0) continue;
    // 개수를 못 읽으면 예전처럼 통째로 읽는다 (데이터가 빈 채로 반환되는 사고 방지)
    if (c < 0 || c < CAFE24_MAX_OFFSET || a === b) { out.push([a, b]); continue; }
    const midMs = new Date(a).getTime() + Math.floor((new Date(b).getTime() - new Date(a).getTime()) / dayMs / 2) * dayMs;
    stack.push([a, ymd(midMs)], [ymd(midMs + dayMs), b]);
  }
  return out.sort((x, y) => (x[0] < y[0] ? -1 : 1));
}

/** 기간 내 주문을 조각·페이지 단위로 모두 훑어 onOrders에 넘긴다.
 *  filter는 date_type·order_status·embed·fields 등 start_date/end_date를 뺀 나머지 쿼리스트링. */
async function eachOrder(
  token: string, filter: string, s: string, e: string,
  onOrders: (orders: Record<string, unknown>[]) => void,
): Promise<void> {
  const ranges = await splitOrderRanges(token, filter, s, e);
  // **부분배송 주문은 배송종료일이 여러 개라 두 조각 모두에 잡힌다**(실측: 조각 합계가 전체보다 176건 많음).
  // 조각을 나눈 뒤로 생긴 문제라 주문번호로 걸러 같은 주문을 두 번 세지 않는다.
  const seen = new Set<string>();
  let idx = 0;
  const worker = async () => {
    while (idx < ranges.length) {
      const [a, b] = ranges[idx++];
      for (let offset = 0; offset < CAFE24_MAX_OFFSET; offset += ORDER_PAGE) {
        const body = await apiGet(
          `${API_BASE}/admin/orders?start_date=${a}&end_date=${b}&${filter}&limit=${ORDER_PAGE}&offset=${offset}`, token);
        const orders = (body.orders ?? []) as Record<string, unknown>[];
        const fresh = orders.filter((o) => {
          const id = String(o.order_id ?? "");
          if (!id || seen.has(id)) return false;
          seen.add(id);
          return true;
        });
        if (fresh.length) onOrders(fresh);
        if (orders.length < ORDER_PAGE) break;    // 페이지 끝 판정은 걸러내기 전 길이로
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CHUNK_CONCURRENCY, ranges.length) }, worker));
}

// 카페24 claim_reason은 '신청 사유 (구매자|판매자 주문취소 : 접수 사유)' 형태로 두 사유가 합쳐져 온다.
// 실측 예: "사이즈작음 (구매자 주문취소 : 구매 의사 취소)" / "(판매자 주문취소 : )" (신청 사유 없음)
const CLAIM_ACCEPT_SUFFIX = /\((?:구매자|판매자)\s*주문취소\s*:\s*([^)]*)\)\s*$/;
function splitClaimReason(raw: unknown): { request: string; accept: string } {
  const s = String(raw ?? "").trim();
  const m = s.match(CLAIM_ACCEPT_SUFFIX);
  if (!m) return { request: s, accept: "" };
  return { request: s.slice(0, m.index).trim(), accept: (m[1] ?? "").trim() };
}

Deno.serve(async (req) => {
  const opt = handleOptions(req);
  if (opt) return opt;

  const url = new URL(req.url);
  const action = url.searchParams.get("action") ?? "performance";

  try {
    // ── 인증: meta-ads와 동일한 DASH_KEY(x-dash-key) — 이식 패키지의 x-api-key 어댑터를 이걸로 교체 ──
    // 상품 목록은 마케터도(소재 등록 매칭용), 매출 데이터는 관리자만
    const me = await getAuth(req); if (!me) return json({ error: "로그인이 필요합니다" }, 401);
    if (!["products", "stock", "copy_get", "copy_generate", "copy_save", "copy_facts", "weeksales", "prodcats"].includes(action) && me.role !== "admin" && !canMenu(me, "perf")) return json({ error: "권한이 없습니다 (판매 성과 메뉴 허용 필요)" }, 403);

    // ── 저장 기록(perf_archive) CRUD — 카페24 토큰이 없어도 되므로 토큰 확보보다 먼저 처리 ──
    if (action === "archive_list") {
      const r = await dbRest("perf_archive?select=*&order=created_at.desc&limit=50");
      if (!r.ok) return json({ error: `archive list ${r.status}: ${await r.text()}` }, 500);
      return json({ rows: await r.json() });
    }
    if (action === "archive_add") {
      if (req.method !== "POST") return json({ error: "POST 필요" }, 405);
      const b = await req.json();
      const row = {
        label: String(b.label ?? "").slice(0, 100),
        period_start: String(b.period_start ?? ""), period_end: String(b.period_end ?? ""),
        overall_rr: b.overall_rr ?? null, avg_margin: b.avg_margin ?? null, avg_cost_rate: b.avg_cost_rate ?? null,
        total_paid_qty: Number(b.total_paid_qty ?? 0), total_cancel_qty: Number(b.total_cancel_qty ?? 0),
        product_count: Number(b.product_count ?? 0), mapped_count: Number(b.mapped_count ?? 0),
        memo: String(b.memo ?? "").slice(0, 500),
      };
      if (!row.label) return json({ error: "label 필수" }, 400);
      const r = await dbRest("perf_archive", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(row) });
      if (!r.ok) return json({ error: `archive add ${r.status}: ${await r.text()}` }, 500);
      return json({ ok: true });
    }
    if (action === "archive_del") {
      const id = url.searchParams.get("id") ?? "";
      if (!/^[0-9a-f-]{36}$/.test(id)) return json({ error: "id(uuid) 필요" }, 400);
      const r = await dbRest(`perf_archive?id=eq.${id}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
      if (!r.ok) return json({ error: `archive del ${r.status}: ${await r.text()}` }, 500);
      return json({ ok: true });
    }

    // ── 결과 캐시 (10분) — 무거운 주문 스캔을 같은 조건으로 다시 돌리지 않는다.
    //    ⚠ 반드시 인증 검사 뒤에 fromCache()를 부를 것 (캐시가 인증 우회 통로가 되면 안 됨).
    //    역할별로 응답이 달라지게 만들면 캐시 키에 역할을 넣어야 한다 (원본은 performance에 role 포함).
    const qsKey = new URLSearchParams(url.search);
    qsKey.delete("nocache"); qsKey.sort();
    const cacheKey = `perf:${qsKey.toString()}`;
    const noCache = url.searchParams.get("nocache") === "1";
    const fromCache = async () => noCache ? null : await cacheGet(cacheKey, 10 * 60 * 1000);
    const respond = async (body: unknown) => { await cacheSet(cacheKey, body); return json(body); };

    const token = await getAccessToken();

    // ── 상품 목록: 진열·판매 중 상품(번호·이름·대표이미지) — 광고소재 체크보드 '카페24에서 불러오기'용 ──
    if (action === "products") {
      const cached = await fromCache(); if (cached) return json(cached);
      const rows: { product_no: number; name: string; image: string; price: number; supply_price: number; created: string }[] = [];
      // ponytail: 최대 20페이지(2,000개) 상한 — 몰 상품이 그보다 많아지면 offset 이어받기 파라미터 추가
      for (let offset = 0; offset < 2000; offset += 100) {
        const body = await apiGet(
          `${API_BASE}/admin/products?display=T&selling=T&fields=product_no,product_name,list_image,price,supply_price,created_date` +
          `&limit=100&offset=${offset}`, token);
        const page = (body.products ?? []) as Record<string, unknown>[];
        for (const pr of page) rows.push({
          product_no: Number(pr.product_no), name: String(pr.product_name ?? "").trim(), image: String(pr.list_image ?? ""),
          price: Number(pr.price ?? 0) || 0, supply_price: Number(pr.supply_price ?? 0) || 0,   // 광고관리자 마진(판매가−공급가×1.1) 계산용
          created: String(pr.created_date ?? "").slice(0, 10),   // 카페24 상품 등록일 — 체크보드 '등록일' 열
        });
        if (page.length < 100) break;
      }
      // 최근 60일 등록 상품은 진열·판매 전이어도 포함 — 소재는 상품 오픈 전에 먼저 올리니까 (신상품 검색 안 되던 실사례 2026-10-30)
      const day = (d: number) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);
      const since = `${day(-60)}&created_end_date=${day(1)}`, seen = new Set(rows.map((r) => r.product_no));
      const recent = ((await apiGet(
        `${API_BASE}/admin/products?created_start_date=${since}&fields=product_no,product_name,list_image,price,supply_price,created_date&limit=100`, token)).products ?? []) as Record<string, unknown>[];
      for (const pr of recent) if (!seen.has(Number(pr.product_no))) rows.push({
        product_no: Number(pr.product_no), name: String(pr.product_name ?? "").trim(), image: String(pr.list_image ?? ""),
        price: Number(pr.price ?? 0) || 0, supply_price: Number(pr.supply_price ?? 0) || 0, created: String(pr.created_date ?? "").slice(0, 10),
      });
      return respond({ product_count: rows.length, rows });
    }

    // ── 품절 확인 (2026-10-30): 소재 업로드·광고 업로드·광고관리자 알림판 ──
    //   옵션 품절 = 판매 안 함 또는 (품절 표시 켬 & 재고 ≤ 0). 이 몰은 품절 표시를 끈 옵션은 재고가 음수여도 계속 팔아서 수량만으론 판단 못 함.
    //   state: off(진열·판매 안 함) · all(전체 품절) · part(일부 옵션 품절, sold=옵션명) · ok · gone(카페24에 없음)
    if (action === "stock") {
      const nos = [...new Set((url.searchParams.get("product_nos") ?? "").split(",").map(Number).filter((n) => n > 0))].slice(0, 200);
      if (!nos.length) return json({ rows: [] });
      const cached = await fromCache(); if (cached) return json(cached);
      const prods: Record<string, unknown>[] = [];
      for (let i = 0; i < nos.length; i += 100) prods.push(...((await apiGet(
        `${API_BASE}/admin/products?product_no=${nos.slice(i, i + 100).join(",")}&fields=product_no,product_name,display,selling,sold_out&limit=100`, token)).products ?? []) as Record<string, unknown>[]);
      const byNo = new Map(prods.map((p) => [Number(p.product_no), p]));
      const rows = nos.map((no) => {
        const p = byNo.get(no);
        return { product_no: no, name: String(p?.product_name ?? ""), state: !p ? "gone" : p.display !== "T" || p.selling !== "T" ? "off" : "ok", sold: [] as string[], flag: p?.sold_out === "T" };
      });
      // 판매 중인 상품은 전부 옵션으로 판정 (상품 sold_out 표시는 옵션이 없을 때만 씀) — 상품 페이지 '[품절]'과 같은 기준. 상품당 1회 호출이라 4개씩 동시에
      const queue = rows.filter((r) => r.state === "ok");
      await Promise.all(Array.from({ length: 4 }, async () => {
        for (let r = queue.shift(); r; r = queue.shift()) {
          const vkey = `stockv:${r.product_no}`;   // 상품별 10분 기억 — 카페24는 초당 2회 정도라 200개면 100초 걸림, 겹치는 조회는 바로
          let v = await cacheGet(vkey, 10 * 60 * 1000) as { sold: string[]; n: number } | null;
          if (!v) {
            const vs = ((await apiGet(`${API_BASE}/admin/products/${r.product_no}/variants`, token)).variants ?? []) as Record<string, unknown>[];
            v = { n: vs.length, sold: vs.filter((x) => x.selling !== "T" || (x.use_inventory === "T" && x.display_soldout === "T" && Number(x.quantity ?? 0) <= 0))
              .map((x) => ((x.options ?? []) as Record<string, unknown>[]).map((o) => o.value).join("/") || "기본") };
            await cacheSet(vkey, v);
          }
          r.sold = v.sold;
          if (!v.n) { if (r.flag) r.state = "all"; }
          else if (r.sold.length) r.state = r.sold.length >= v.n ? "all" : "part";
        }
      }));
      return respond({ rows: rows.map(({ flag: _f, ...r }) => r) });
    }

    // ── 상품별 광고 문구: 저장본 조회 / AI 생성·고정 / 직접 기입 고정 ──
    if (action === "copy_facts") {   // 로컬 문구생성.command 용: 상품 정보 텍스트 + URL (생성은 사용자 맥의 Claude Code가)
      const no = Number(url.searchParams.get("product_no") ?? 0); if (!no) return json({ error: "product_no 필요" }, 400);
      return json({ product_no: no, url: `${SHOP_URL}/product/detail.html?product_no=${no}`, facts: await productFacts(no, token) });
    }
    if (action === "copy_get") {
      const nos = (url.searchParams.get("product_nos") ?? "").split(",").map((x) => Number(x)).filter((n) => n > 0).slice(0, 200);
      if (!nos.length) return json({ rows: [] });
      const r = await dbRest(`product_copy?product_no=in.(${nos.join(",")})&select=product_no,product_name,text,source,updated_at,updated_by,updated_by_name`);
      return json({ rows: r.ok ? await r.json() : [] });
    }
    if (action === "copy_generate" || action === "copy_save") {
      if (req.method !== "POST") return json({ error: "POST 필요" }, 405);
      const b = await req.json();
      const no = Number(b.product_no ?? 0); if (!no) return json({ error: "product_no 필요" }, 400);
      let text: Record<string, unknown>, source: string, usage: unknown = null;
      if (action === "copy_generate") {
        const g = await generateCopy(no, token); usage = g.usage;
        text = { message: g.message, title: "", description: "", cta: "LEARN_MORE" }; source = "ai";
      } else {
        text = (b.text ?? {}) as Record<string, unknown>;
        if (!String(text.message ?? "").trim()) return json({ error: "본문 필요" }, 400);
        text = { ...text, message: stripLeadNotes(String(text.message)) };   // AI 안내 문단이 앞에 붙은 채 저장되지 않게
        source = "manual";
      }
      const row = { product_no: no, product_name: b.product_name ? String(b.product_name).slice(0, 300) : null, text, source, updated_at: new Date().toISOString(), updated_by: me.email, updated_by_name: me.name || null };
      const r = await dbRest("product_copy?on_conflict=product_no", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=representation" }, body: JSON.stringify(row) });
      if (!r.ok) return json({ error: `저장 실패: ${await r.text()}` }, 500);
      return json({ row: (await r.json())[0], usage });
    }

    // ── 시간대별 결제·방문 (2026-10-29 주말 모드 기준 분석용) — 애널리틱스 /sales/times(결제완료 기준, 기간 합계라 하루씩) + /visitors/view(format_type=hour)
    //    GET ?action=hourly&start_date&end_date (최대 31일) → { rows:[[date, hour, orders, amount, buyers, visits]] }
    if (action === "hourly") {
      const s = url.searchParams.get("start_date"), e = url.searchParams.get("end_date");
      if (!s || !e) return json({ error: "start_date, end_date 필수 (YYYY-MM-DD)" }, 400);
      const days: string[] = [];
      for (let t = new Date(s).getTime(); t <= new Date(e).getTime(); t += dayMs) days.push(ymd(t));
      if (!days.length || days.length > 31) return json({ error: "기간은 1~31일" }, 400);
      const hit = await fromCache(); if (hit) return json(hit);
      const list = (b: Record<string, unknown>) => (Object.values(b).find(Array.isArray) ?? []) as Record<string, unknown>[];   // 목록 키 이름이 문서에 없음
      const get = (path: string, q: Record<string, string>) => apiGet(`${DATA_BASE}${path}?${new URLSearchParams({ mall_id: MALL_ID, device_type: "total", limit: "1000", ...q })}`, token);
      const R = new Map<string, number[]>();
      const row = (d: string, h: number) => { const k = `${d}|${h}`; let r = R.get(k); if (!r) R.set(k, r = [0, 0, 0, 0]); return r; };
      for (const d of days) {
        for (const x of list(await get("/sales/times", { start_date: d, end_date: d }))) {
          const r = row(d, num(x.hour)); r[0] += num(x.order_count); r[1] += num(x.order_amount); r[2] += num(x.buyers_count);
        }
        // 방문자도 hour로 받으면 기간 합계(date 없음, 실측) → 하루씩
        for (const v of list(await get("/visitors/view", { start_date: d, end_date: d, format_type: "hour" }))) row(d, num(v.hour))[3] += num(v.visit_count);
      }
      return respond({ period: { start: s, end: e }, rows: [...R].map(([k, r]) => { const [d, h] = k.split("|"); return [d, Number(h), ...r]; }) });
    }

    /* ── 시즌 상품 관리 (2026-12-17): 상품 × 주(월요일 시작) 판매 수량 — 금액 없음, 로그인한 누구나(상품팀·컨텐츠마케터) ──
       2024-12-30 주부터 shared_state 'season_sales' { upto: 다음에 굳힐 주 번호, names: { 상품번호: 이름 }, rows: [[주, 상품번호, 수량]] } 에 쌓는다.
       끝난 지 8일 넘은 주만 굳혀 저장 · 그 뒤 주는 매번 새로 받아 응답에만 얹는다. 한 번에 steps 주씩만 따라잡는다 (meta-ads seasonhist와 같은 주 번호) */
    if (action === "weeksales") {
      const BASE = Date.parse("2024-12-30T00:00:00Z"), wkDay = (w: number, d = 0) => ymd(BASE + (w * 7 + d) * dayMs);
      const today = ymd(Date.now() + 9 * 3600_000), weekOf = (day: string) => Math.floor((Date.parse(`${day}T00:00:00Z`) - BASE) / (7 * dayMs));
      const steps = Math.min(12, Math.max(1, Number(url.searchParams.get("steps")) || 6));
      const hit = await fromCache(); if (hit) return json(hit);
      const r0 = await dbRest("shared_state?key=eq.season_sales&select=data");
      const st = ((r0.ok ? (await r0.json())[0]?.data : null) ?? {}) as { upto?: number; names?: Record<string, string>; rows?: number[][] };
      const names = { ...(st.names ?? {}) }, rows = [...(st.rows ?? [])];
      const week = async (w: number, into: number[][]) => {
        const end = wkDay(w, 6), q = new Map<number, number>();
        for (const r of await collectData("/products/sales", "sales", new URLSearchParams({ mall_id: MALL_ID, start_date: wkDay(w), end_date: end > today ? today : end }), token)) {
          const no = Number(r.product_no); if (!no) continue;
          q.set(no, (q.get(no) ?? 0) + num(r.order_product_count)); if (r.product_name) names[no] = String(r.product_name);
        }
        for (const [no, n] of q) if (n > 0) into.push([w, no, n]);
      };
      const last = weekOf(ymd(Date.parse(`${today}T00:00:00Z`) - 14 * dayMs));
      let upto = st.upto ?? 0, moved = false;
      for (let k = 0; k < steps && upto <= last; k++) { await week(upto, rows); upto++; moved = true; }
      if (moved) { const ver = new Date().toISOString();
        const r = await dbRest("shared_state?on_conflict=key", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify({ key: "season_sales", data: { upto, names, rows }, ver, updated_by: "cafe24-perf", updated_at: ver }) });
        if (!r.ok) return json({ error: `시즌 판매 기록 저장 실패 ${r.status}` }, 500); }
      const caught = upto > last, all = [...rows];
      let partial = "";
      if (caught) try { for (let w = upto; w <= weekOf(today); w++) await week(w, all); }
        catch (e) { partial = String((e as Error)?.message ?? e).slice(0, 160); }   // 최근 주를 못 받아도 쌓아 둔 기록은 준다
      const body = { base: "2024-12-30", upto, caught, names, rows: all, ...(partial ? { partial } : {}), fetched_at: new Date().toISOString() };
      return caught && !partial ? respond(body) : json(body);   // 따라잡는 중·일부만 받은 때는 캐시하지 않는다 (다음 호출이 이어서 받게)
    }

    /* ── 상품의 옷 분류 (2026-12-18, 시즌 상품 관리): 쇼핑몰 메뉴의 대분류 5개(OUTER·ONE-PIECE·TOP·BOTTOM·ACC)와 그 중분류, 분류별 상품번호 ──
       → { cats: [{ no, name, parent }](대분류는 parent 0, 메뉴 순서), map: { 상품번호: [분류번호…] } }. 판매 안 하는 상품도 포함. 6시간 캐시 */
    if (action === "prodcats") {
      const hit = noCache ? null : await cacheGet(cacheKey, 6 * 3600 * 1000); if (hit) return json(hit);
      const MAJOR = ["OUTER", "ONE-PIECE", "TOP", "BOTTOM", "ACC"], nm = (c: Record<string, unknown>) => String(c.category_name ?? "").trim();
      const all: Record<string, unknown>[] = [];
      for (let off = 0; off < 1000; off += 100) { const page = ((await apiGet(`${API_BASE}/admin/categories?limit=100&offset=${off}`, token)).categories ?? []) as Record<string, unknown>[]; all.push(...page); if (page.length < 100) break; }
      const cats: { no: number; name: string; parent: number }[] = [];
      for (const m of MAJOR) { const c = all.find((x) => Number(x.category_depth) === 1 && nm(x).toUpperCase() === m); if (!c) continue;
        cats.push({ no: Number(c.category_no), name: nm(c), parent: 0 });
        for (const k of all.filter((x) => Number(x.parent_category_no) === Number(c.category_no)).sort((x, y) => num(x.display_order) - num(y.display_order))) cats.push({ no: Number(k.category_no), name: nm(k), parent: Number(c.category_no) }); }
      const map: Record<string, number[]> = {};
      for (const c of cats) for (let off = 0; off < 5000; off += 100) {
        const page = ((await apiGet(`${API_BASE}/admin/products?category=${c.no}&fields=product_no&limit=100&offset=${off}`, token)).products ?? []) as Record<string, unknown>[];
        for (const p of page) (map[String(p.product_no)] ??= []).push(c.no);
        if (page.length < 100) break; }
      return respond({ cats, map, fetched_at: new Date().toISOString() });
    }

    if (action === "performance") {
      const s = url.searchParams.get("start_date");
      const e = url.searchParams.get("end_date");
      if (!s || !e) return json({ error: "start_date, end_date 필수 (YYYY-MM-DD)" }, 400);
      const hit = await fromCache(); if (hit) return json(hit);

      // ① 기간 판매(주문) 수량·금액 — 애널리틱스
      const base = new URLSearchParams({ mall_id: MALL_ID, start_date: s, end_date: e });
      const sales = await collectData("/products/sales", "sales", base, token);

      type Perf = {
        product_no: number; product_name: string;
        paid_qty: number; order_amount: number; cancel_qty: number;
        price: number; supply_price: number;
      };
      const map = new Map<number, Perf>();
      for (const r of sales) {
        const no = Number(r.product_no);
        const cur = map.get(no) ?? {
          product_no: no, product_name: String(r.product_name ?? ""),
          paid_qty: 0, order_amount: 0, cancel_qty: 0, price: 0, supply_price: 0,
        };
        cur.paid_qty += num(r.order_product_count);
        cur.order_amount += num(r.order_amount);
        map.set(no, cur);
      }

      // ② 취소·반품 완료 수량 — 주문 품목(C40/R40) 집계 (주문일 기준, 전 채널)
      await eachOrder(token,
        "date_type=order_date&order_status=C40,R40&embed=items&fields=order_id,items", s, e, (orders) => {
        for (const o of orders) {
          for (const it of (o.items ?? []) as Record<string, unknown>[]) {
            const st = String(it.order_status ?? "");
            if (st !== "C40" && st !== "R40") continue;
            const row = map.get(Number(it.product_no));
            if (row) row.cancel_qty += num(it.quantity);
          }
        }
      });

      // ③ 판매가·공급가 — 상품 정보 (100개씩 배치)
      const nos = [...map.keys()];
      for (let i = 0; i < nos.length; i += 100) {
        const chunk = nos.slice(i, i + 100).join(",");
        const body = await apiGet(
          `${API_BASE}/admin/products?product_no=${chunk}` +
          `&fields=product_no,product_name,price,supply_price&limit=100`, token);
        for (const p of (body.products ?? []) as Record<string, unknown>[]) {
          const row = map.get(Number(p.product_no));
          if (!row) continue;
          row.price = num(p.price);
          row.supply_price = num(p.supply_price);
          if (!row.product_name) row.product_name = String(p.product_name ?? "");
        }
      }

      const rows = [...map.values()].sort((a, b) => b.paid_qty - a.paid_qty);
      // [이식 메모] 원본은 관리자가 아니면 여기서 order_amount를 0으로 지웠다(역할별 금액 비공개). 필요하면 인증 어댑터의 역할로 같은 처리를 추가할 것.
      return respond({ period: { start: s, end: e }, product_count: rows.length, rows });
    }

    // ── 순반품률: 배송완료일 기준 상품별 전체수량 · 반품수량 ──
    // 기존 '순반품률 분석 대시보드 v6'와 동일 정책:
    //   모수  = 기간(배송완료일 date_type=shipend_date) 내 모든 주문 품목 수량 합
    //   반품 = 품목 상태 R40(반품완료-환불완료)·R30(처리중-수거전)·R34(처리중-환불전)만
    //   순반품률 = 반품수량 ÷ 전체수량 × 100
    if (action === "netreturns") {
      const s = url.searchParams.get("start_date");
      const e = url.searchParams.get("end_date");
      if (!s || !e) return json({ error: "start_date, end_date 필수 (YYYY-MM-DD)" }, 400);
      const hit = await fromCache(); if (hit) return json(hit);

      // 2026-08-08 사용자 결정: 반품신청(R00)·접수(R10)도 포함 — 반품 관리 메뉴와 기준 통일.
      // 상태는 품목당 하나뿐이라 중복 집계 불가, 철회·반려는 실측 0건(신청 이력 2,730건 기준).
      const NET_RETURN_STATUSES = new Set(["R00", "R10", "R30", "R34", "R40"]);
      type Opt = { option: string; total_qty: number; return_qty: number };
      type Row = {
        product_no: number; product_name: string; total_qty: number; return_qty: number;
        opts: Map<string, Opt>;
      };
      const map = new Map<number, Row>();
      let totalQty = 0, returnQty = 0;
      // 주문 단위 shipend_date는 부분배송 시 기간 밖 품목까지 포함하므로,
      // 주문은 여유 범위로 수집한 뒤 '품목별 배송완료일(delivered_date)'로 정확히 필터
      // (관리자 전체주문조회의 배송완료일 검색과 동일 기준 — 실측 검증 완료)
      const day = 24 * 3600 * 1000;
      const pad = (d: Date) => d.toISOString().slice(0, 10);
      const fetchStart = pad(new Date(new Date(s).getTime() - 7 * day));
      const fetchEnd = pad(new Date(Math.min(new Date(e).getTime() + 30 * day, Date.now())));
      await eachOrder(token, "date_type=shipend_date&embed=items&fields=order_id,items", fetchStart, fetchEnd, (orders) => {
        for (const o of orders) {
          for (const it of (o.items ?? []) as Record<string, unknown>[]) {
            const dd = String(it.delivered_date ?? "").slice(0, 10);
            if (!dd || dd < s || dd > e) continue;
            const no = Number(it.product_no);
            if (!no) continue;
            let row = map.get(no);
            if (!row) {
              row = {
                product_no: no, product_name: String(it.product_name ?? ""),
                total_qty: 0, return_qty: 0, opts: new Map(),
              };
              map.set(no, row);
            }
            const qty = num(it.quantity);
            const isReturn = NET_RETURN_STATUSES.has(String(it.order_status ?? ""));
            row.total_qty += qty; totalQty += qty;
            if (isReturn) { row.return_qty += qty; returnQty += qty; }
            // 옵션별 집계 (option_value 예: "컬러=아이보리, 사이즈=1사이즈")
            const optKey = String(it.option_value ?? "").trim() || "(단일 옵션)";
            let opt = row.opts.get(optKey);
            if (!opt) { opt = { option: optKey, total_qty: 0, return_qty: 0 }; row.opts.set(optKey, opt); }
            opt.total_qty += qty;
            if (isReturn) opt.return_qty += qty;
          }
        }
      });
      const rows = [...map.values()].map((r) => ({
        product_no: r.product_no, product_name: r.product_name,
        total_qty: r.total_qty, return_qty: r.return_qty,
        net_return_rate: r.total_qty > 0 ? +(r.return_qty / r.total_qty * 100).toFixed(2) : 0,
        options: [...r.opts.values()].map((o) => ({
          ...o,
          net_return_rate: o.total_qty > 0 ? +(o.return_qty / o.total_qty * 100).toFixed(2) : 0,
        })).sort((a, b) => b.total_qty - a.total_qty),
      })).sort((a, b) => b.return_qty - a.return_qty);
      return respond({
        period: { start: s, end: e },
        basis: "item_delivered_date",
        totals: {
          total_qty: totalQty, return_qty: returnQty,
          net_return_rate: totalQty > 0 ? +(returnQty / totalQty * 100).toFixed(2) : 0,
        },
        rows,
      });
    }

    // 카페24는 '반품 신청 사유'와 '반품 접수 사유'를 claim_reason 한 필드에 합쳐서 준다:
    //     "사이즈작음 (구매자 주문취소 : 구매 의사 취소)"
    //      └ 신청 사유 ┘ └────── 접수 사유 ──────┘
    // 사용자 규칙: 둘 다 있으면 중복으로 보고 **신청 사유만** 집계, 신청이 비면 접수 사유를 쓴다.
    if (action === "returnreasons") {
      const s = url.searchParams.get("start_date");
      const e = url.searchParams.get("end_date");
      if (!s || !e) return json({ error: "start_date, end_date 필수 (YYYY-MM-DD)" }, 400);
      const hit = await fromCache(); if (hit) return json(hit);

      const NET_RETURN_STATUSES = ["R00", "R10", "R30", "R34", "R40"];
      const statusSet = new Set(NET_RETURN_STATUSES);
      const day = 24 * 3600 * 1000;
      const pad = (d: Date) => d.toISOString().slice(0, 10);
      const fetchStart = pad(new Date(new Date(s).getTime() - 7 * day));
      const fetchEnd = pad(new Date(Math.min(new Date(e).getTime() + 30 * day, Date.now())));

      type Out = {
        product_no: number; product_name: string; option: string;
        qty: number; date: string; request: string; accept: string;
        claim: string;   // 클레임 번호 — 여러 상품 동반 반품 시 사유가 공유되므로 클라이언트가 이걸로 구분
      };
      const items: Out[] = [];
      const filter = `date_type=shipend_date&order_status=${NET_RETURN_STATUSES.join(",")}` +
        `&embed=items&fields=order_id,items`;
      await eachOrder(token, filter, fetchStart, fetchEnd, (orders) => {
        for (const o of orders) {
          for (const it of (o.items ?? []) as Record<string, unknown>[]) {
            if (!statusSet.has(String(it.order_status ?? ""))) continue;
            const dd = String(it.delivered_date ?? "").slice(0, 10);
            if (!dd || dd < s || dd > e) continue;      // netreturns와 동일한 기간 판정
            const no = Number(it.product_no);
            if (!no) continue;
            const { request, accept } = splitClaimReason(it.claim_reason);
            items.push({
              product_no: no,
              product_name: String(it.product_name ?? ""),
              option: String(it.option_value ?? "").trim(),
              qty: num(it.quantity),
              date: dd,
              request, accept,
              claim: String(it.claim_code ?? o.order_id ?? ""),
            });
          }
        }
      });
      return respond({ period: { start: s, end: e }, basis: "item_delivered_date", items });
    }

    return json({ error: "unknown action (performance | netreturns | returnreasons)" }, 400);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
