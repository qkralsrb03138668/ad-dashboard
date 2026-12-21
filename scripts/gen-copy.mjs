// 문구 없는 등록 대기 소재의 상품 문구를 이 맥의 Claude Code(구독)로 생성해 상품에 고정 — API 결제 없이.
//   node scripts/gen-copy.mjs            → 대기 소재 중 문구·저장본 없는 상품만 생성 → product_copy 고정 + 해당 소재 문구 채움
//   node scripts/gen-copy.mjs --dry 2450 → 상품 2450 문구를 화면에만 출력 (저장 안 함)
//   node scripts/gen-copy.mjs --flagged  → 대시보드에서 '문구 생성/다시 생성' 요청(regen)한 소재만. 이 맥의 launchd가 1분마다 부른다 (2026-11-11).
//                                          실패하면 요청을 풀어 무한 재시도를 막는다 — 화면은 '요청 풀림 + 문구 없음'을 실패로 알린다
//   일본몰(2026-12-08): 상품번호 없이 돌리면 국내 → 일본 순서로 둘 다 본다. 일본 대기 소재는 국내 방식 문구(저장본이 있으면 그것, 없으면 새로 만들어 상품에 고정)를
//                                          일본어로 옮겨 그 소재에만 넣는다. 같은 상품을 이미 옮겨 둔 일본 소재가 있으면 그 문구를 다시 쓴다
//   node scripts/gen-copy.mjs --dry --jp 1811 → 상품 1811의 국내 문구와 일본어 번역을 화면에만 출력
// 인증: 이 폴더의 config.js(SUPABASE_URL·anon key·DASH_KEY). 지시문: supabase/functions/cafe24-perf/ad-copy-prompt.ts (서버와 동일)
import fs from 'node:fs';
import path from 'node:path';
import { runCopy, claudeModel, COPY_MODELS } from './claude.mjs';   // Opus 5 · 높음 → 한도 시 Fable 5.1 · 높음 자동 전환, 실패 이유 한국어
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { TEST_RULES, shopReviews } from './copy-test-prompt.mjs';   // '테스트' 문구 (2026-11-26)

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cfgSrc = fs.readFileSync(path.join(root, 'config.js'), 'utf8');
const cfg = Object.fromEntries(['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'DASH_KEY'].map(k => [k, (cfgSrc.match(new RegExp(k + '\\s*:\\s*"([^"]*)"')) || [])[1] || '']));
if (!cfg.SUPABASE_URL || !cfg.DASH_KEY) { console.error('❌ config.js에 SUPABASE_URL·DASH_KEY가 필요합니다 (로컬 폴더에서만 실행)'); process.exit(1); }
const P = await import(path.join(root, 'supabase/functions/cafe24-perf/ad-copy-prompt.ts'));

const headers = { apikey: cfg.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + cfg.SUPABASE_ANON_KEY, 'x-dash-key': cfg.DASH_KEY, 'Content-Type': 'application/json' };
async function api(fn, params, body) {
  const res = await fetch(`${cfg.SUPABASE_URL}/functions/v1/${fn}?` + new URLSearchParams(params), body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error(j.error || ('HTTP ' + res.status));
  return j;
}
const SYSTEM = `${P.COPY_PROMPT_ORIGINAL}\n\n${P.COPY_LONG_RULES}\n\n${P.COPY_EXAMPLES_HUMAN}\n\n${P.COPY_EXAMPLE_LONG}`;

/* 출력 검증 — 영어 서술·과정 설명·도구 언급이 섞이면 실패 처리 (2026-09-13 실사례: WebFetch 외 도구가 거부되자 "the browser and curl tools were declined, so I'm writing from…" 영어 설명을 카피에 넣었다) */
const { stripNotes, badCopy } = P;   // 공용 (ad-copy-prompt.ts) — 서버와 같은 규칙
async function generate(facts, url, ui, test = false) {   // ui = { onTick, note } — 경과 시간 표시·재시도 표시 · test = '테스트' 구성(다섯 단계)
  const ask = async (extra) => {
    const prompt = `아래 상품의 광고 문구를 ${test ? "'5. 테스트 구성'(부르기 → 공감 → 해결 → 증거·걸리는 점 → 권유)" : '운영자 후기형(기본)'}으로 써줘. 상품 페이지(${url})를 WebFetch로 열어 컬러·옵션·후기·상세 이미지 속 텍스트를 확인하고, 카페24에서 받은 상품 정보도 근거로 써.
쓸 수 있는 도구는 WebFetch 하나뿐이다. 페이지가 이미지 위주라 정보가 적어도 다른 도구를 찾지 말고, 있는 정보(상품명·옵션·가격·후기)만으로 쓴다.
출력은 한국어 카피 본문만. 영어·과정 설명·도구 언급·"정보가 부족해서" 같은 사족은 단 한 줄도 넣지 마.${extra}

[카페24 상품 정보]
${facts}`;
    // --restricted --tools WebFetch: Bash·브라우저 MCP 등이 아예 없어서 모델이 시도하거나 거부당할 일이 없다. --strict-mcp-config: 이 맥의 MCP 서버 제외
    const out = await runCopy(prompt, ['--restricted', '--tools', 'WebFetch', '--allowedTools', 'WebFetch', '--strict-mcp-config', '--append-system-prompt', test ? `${SYSTEM}\n\n${TEST_RULES}` : SYSTEM], { onTick: ui && ui.onTick });   // 모델: 사용자 지정 Opus 5 · 높음 (한도면 Fable 5.1 · 높음)
    return P.tidyCopy(stripNotes(out));   // 사족 제거 → 빈 줄 하나 · 한 줄 18자 이내 (서버와 같은 규칙)
  };
  let text = await ask('');
  let why = badCopy(text);
  if (why) {   // 한 번만 다시 — 그래도 안 되면 저장하지 않고 실패로 보고
    if (ui) ui.note = ` (재시도: ${why})`; else process.stdout.write(` (재시도: ${why})`);
    text = await ask('\n\n[주의] 직전 출력이 규칙을 어겼다(' + why + '). 규칙대로 한국어 카피 본문만 다시 써라.');
    why = badCopy(text);
    if (why) throw new Error('문구 검증 실패 — ' + why + '\n' + text.slice(0, 200));
  }
  return text;
}

/* 상세 이미지 속 글 (2026-11-26 사용자 요청: 신상품은 후기가 없어 근거가 얇다) — 다나로브 상세는 거의 이미지라 글이 안 잡힌다.
   상품 페이지 상세 영역(prdDetail~prdInfo)의 이미지를 받아 맥 내장 Vision(scripts/ocr.swift)으로 읽는다 — 구독 사용량 없음, 상품당 10초 안팎.
   운영자 코멘트·소재 혼용률·사이즈표·모델 키·후기 캡처가 들어 있다. 실패하면 빈 문자열 (기존처럼 생성) */
const OCR_BIN = path.join(root, 'scripts/.bin/ocr'), OCR_SRC = path.join(root, 'scripts/ocr.swift');
async function detailText(pageUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gencopy-'));
  try {
    if (!(fs.existsSync(OCR_BIN) && fs.statSync(OCR_BIN).mtimeMs >= fs.statSync(OCR_SRC).mtimeMs)) {
      fs.mkdirSync(path.dirname(OCR_BIN), { recursive: true });
      execFileSync('xcrun', ['swiftc', '-O', '-o', OCR_BIN, OCR_SRC], { stdio: 'ignore' });
    }
    const html = await (await fetch(pageUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } })).text();
    const a = html.indexOf('id="prdDetail"'), b = html.indexOf('id="prdInfo"', a);
    if (a < 0) return '';
    const srcs = [...html.slice(a, b > a ? b : undefined).matchAll(/<img[^>]*?\b(?:ec-data-src|src)="([^"]+)"/g)].map(m => m[1])
      .filter(u => !/\/_idio\/|echosting|\/web\/upload\/test\/|\/icon/.test(u));   // 공통 배너(VIP·TOP)·아이콘 제외
    const files = [];
    for (const [i, u] of [...new Set(srcs)].slice(0, 25).entries()) {
      try {
        const r = await fetch(new URL(u, pageUrl), { headers: { 'User-Agent': 'Mozilla/5.0' } });   // URL()이 띄어쓰기·한글 경로를 알아서 인코딩
        if (!r.ok) continue;
        const f = path.join(dir, String(i).padStart(2, '0') + path.extname(new URL(u, pageUrl).pathname).slice(0, 6));
        fs.writeFileSync(f, Buffer.from(await r.arrayBuffer())); files.push(f);
      } catch { /* 한 장 실패는 건너뜀 */ }
    }
    if (!files.length) return '';
    return execFileSync(OCR_BIN, files, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 120000 })
      .split('\n').map(l => l.trim()).filter(l => [...l].length >= 2).join('\n').slice(0, 6000);
  } catch { return ''; }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
/* 일본어 문구 (2026-12-08 사용자 지정: 국내 방식으로 만든 뒤 일본어로 넣는다).
   2026-12-21 규칙 v2 — 일본어 검수에서 지적: 한국 사이즈 숫자(55·77·77半)·쉼표로 끝난 문장·:) 표시, 과거형 직역(ベストセラーだった)·패션 용어 대신 풀어 쓴 말.
   원인은 v1이 "형식 그대로 옮기기"였던 것 → "일본 고객용으로 다시 쓰기"로 바꾸고 사이즈 환산표를 고정, 지적받은 문장을 예시로 넣음. 새 지적이 오면 아래 [고쳐 쓰기 예시]에 한 줄씩 더한다 */
const JA_VER = 2;   // 이 규칙으로 쓴 문구 표시(text.ja) — 같은 상품에 다시 쓸 때 옛 규칙 문구는 건너뛴다
const jpUrl = no => `https://jp.danarobe.com/product/detail.html?product_no=${no}`;
const JA_SYSTEM = `너는 일본 여성 의류 쇼핑몰의 SNS 광고 문구를 쓰는 일본인 카피라이터다. 한국 쇼핑몰(다나로브)의 한국어 광고 문구를 받아, 같은 내용을 일본 30~40대 여성 고객용 일본어 문구로 "다시 쓴다". 번역문처럼 읽히면 실패다.

[내용]
- 원문에 있는 사실(소재·핏·기장·컬러 수·판매 수량·사이즈 범위)과 말하는 순서만 가져온다. 원문에 없는 효능·수치·후기를 지어내지 않는다.
- 원화 가격, 한국 안에서만 해당하는 배송·당일 출발·무료배송·적립금·쿠폰 이야기는 그 줄만 뺀다.

[말투·문장]
- 쇼핑몰 스태프가 고객에게 권하는 말투(です・ます체, 부드럽고 친근하게). 상품을 가리킬 때는 「こちらは」로 통일한다 (「これは」 금지).
- 현재형으로 쓴다. 한국어의 경험 과거형(~더라구요, ~였던, 좋았어요, 맘에 들었어요)을 과거형으로 옮기지 않는다 (× 「気に入りました」「楽でした」 → ○ 「心地いいんです」「楽に履けます」). 「ベストセラーだった」는 "지금은 안 팔린다"로 읽힌다 → 「大人気の」. 「うれしいところでした」 → 「うれしいポイント」.
- 모든 문장은 끝을 맺는다 (서술어 또는 체언 종결 + 「。」「♡」). 문단이나 문구가 「、」로 끝나면 안 된다. 원문이 쉼표로 끝나도 일본어에서는 문장으로 완성한다.
- 같은 뜻을 두 번 말하지 않는다 (「裏起毛ver.で内側が起毛になっていて」 금지 — 裏起毛가 이미 그 뜻).
- 줄 나눔은 원문을 따르지 말고 일본어 의미 단위로 다시 나눈다. 줄은 「、」 뒤나 절(節)이 끝나는 곳에서만 바꾸고, 구 중간에서 끊지 않는다 (× 「頑張りすぎに／見えそうで、つい手が／止まって」 → ○ 「可愛くても頑張りすぎに見えそうで、／つい手が止まってしまいますよね。」). 한 줄 12~26자, 한 문단 1~3줄, 문단 사이 빈 줄. 문단 수와 전체 길이는 원문과 비슷하게.
- 「:)」「^^」 같은 서양식·한국식 웃음 표시는 쓰지 않는다 (빼거나, 꼭 필요하면 ☺ 한 번). ♡는 원문에 있는 자리에만. 느낌표·이모지를 더 넣지 않는다.

[패션 용어] 풀어 쓰지 말고 일본 어패럴 쇼핑몰이 실제로 쓰는 말을 쓴다.
- 단정하게 → きれいめに / 편하게·꾸안꾸 → カジュアルに・抜け感 / 따로 맞춰 입을 고민 없이 → コーデに迷わない
- 안에 입어도 두껍지 않게 → もたつきません・すっきり収まります / 너무 꾸민 느낌 → 頑張りすぎに見える
- 밑단 2단 → 2段ティアード / 착용컷 → 着用写真 / 군살 커버 → 体型カバー / N컬러 → 全N色

[사이즈 — 반드시 환산. 한국 사이즈 숫자(44·55·66·77·88, 77半, 韓国サイズ)는 일본 고객이 모르므로 문구에 절대 쓰지 않는다]
- 의류: 44 → 7号 / 55 → 9号 / 66 → 11号 / 77 → 13号 / 77반 → 13〜15号 / 88 → 15号. "77반 이상" → 「13号以上」. 이 표에 없는 값은 지어내지 말고 그 줄을 「ゆったりサイズもあります」처럼 숫자 없이 쓴다.
- 상품의 옵션 이름(S·M·L·FREE)은 그대로 두고 호로 설명한다: 「Sサイズは9〜13号、Mサイズは13号以上の方に」「13号サイズの着用写真もあるので」.
- 호 옆에 알파벳 사이즈를 덧붙이지 않는다 (× 「13号（L）」 — 일본에서 13号는 LL이라 한 치수 작게 읽힌다. 12/21 2차 검수). 호만 쓴다.
- 신발: mm를 cm로 (225~255 → 22.5〜25.5cm).
- 키·몸무게·기장 등 cm·kg 숫자는 그대로 둔다.

[상품명·컬러명] 컬러 수·컬러명이 원문과 일본몰 페이지(상품명의 「N colors」·컬러 옵션)가 다르면 일본몰을 따른다 (광고를 누르면 일본몰로 가므로. 실사례: 원문 3컬러·일본몰 2 colors). 일본몰 상품 페이지의 표기를 따른다 (페이지 상품명에 한국 사이즈 숫자가 있어도 문구에는 넣지 않는다). 페이지가 열리지 않으면 자연스럽게 쓴다.

[고쳐 쓰기 예시 — 일본어 검수에서 실제로 지적받은 것]
× ベストセラーだったクレールブラウスの裏起毛ver.で内側が起毛になっていて → ○ 大人気のクレールブラウスに裏起毛ver.が登場！一枚で着てもしっかり暖かい
× 裾が2段になっているので → ○ 2段ティアードなので
× ぐっときちんと見えます → ○ ぐっときれいめに
× すっきり落ちてくれます / すっと入ります → ○ もたつきません / すっきり収まります
× 着飾りすぎた感じが出ると → ○ 頑張りすぎに見えそうで
× 合わせを考えなくていいのもうれしいところでした → ○ コーデに迷わなくていいのもうれしいポイント
× デニムに合わせればラフに、スカートに合わせればきちんと見えに、 → ○ デニムならカジュアルに、スカートならきれいめに着こなせます。
× Sは55〜77、Mは77半以上 → ○ Sサイズは9〜13号、Mサイズは13号以上の方に
× 77サイズの着用カットもあるので → ○ 13号サイズの着用写真もあるので
× つい手が伸びませんよね (「つい」는 부정문과 안 맞음) → ○ なかなか手が伸びませんよね / つい手が止まってしまいますよね
× Mサイズは13号以上の方に。13号以上の方もゆったり (같은 사이즈 말 반복) → ○ Mサイズは13号以上の方に。ゆったりお召しいただけます。

[출력] 일본어 문구 본문만. 설명·머리말·따옴표·한국어·원문은 한 줄도 넣지 않는다.`;
/* 기계 검사 — '꼭 고칠 것' 세 가지(한국 사이즈 숫자·쉼표로 끝난 문장·:))는 여기서 잡아 한 번 다시 쓰게 한다. 표현의 자연스러움은 못 잡는다(사람 검수 몫) */
const badJa = (t, ko) => !/[\u3040-\u30ff]/.test(t) ? '일본어가 아님' : /[\uac00-\ud7a3]/.test(t) ? '한글이 남아 있음'
  : /韓国サイズ|(?<![\d.])(44|55|66|77|88)(?![\d.]|\s*(cm|kg|㎝|％|%|歳|代|枚|色|点|円))/.test(t) ? '한국 사이즈 숫자가 남아 있음(호로 환산)'
  : /号\s*[（(]\s*(?:S|M|L|LL|XL|[2-4]L)\s*[）)]/.test(t) ? '호 옆에 알파벳 사이즈가 붙음(호만)'
  : /(?<![\d.])2[2-8][05](?![\d.])/.test(t) ? '신발 사이즈가 mm로 남아 있음(cm로)'
  : /:\)|\^\^/.test(t) ? ':) 표시가 남아 있음'
  : /[、,]\s*(\n\s*\n|$)/.test(t) ? '문장이 쉼표로 끝남'
  : t.length < ko.length * 0.4 ? '원문보다 너무 짧음' : t.length > ko.length * 3 ? '원문보다 너무 김' : '';
if (process.argv.includes('--selftest')) {   // node scripts/gen-copy.mjs --selftest — 검사식이 지적받은 문장을 잡고 고친 문장은 통과시키는지
  const { default: assert } = await import('node:assert/strict');
  const ko = '가'.repeat(40), pad = 'こちらは大人気のブラウスです。'.repeat(2);
  assert.match(badJa(pad + 'Sは55〜77、Mは77半以上のサイズ展開です。', ko), /사이즈 숫자/);
  assert.match(badJa(pad + '77サイズの着用カットもあります。', ko), /사이즈 숫자/);
  assert.match(badJa(pad + '225〜255のサイズ展開です。', ko), /mm/);
  assert.match(badJa(pad + '13号（L）サイズの着用写真もあります。', ko), /알파벳/);
  assert.match(badJa(pad + '結べばOKです :)', ko), /:\)/);
  assert.match(badJa(pad + 'スカートに合わせればきちんと見えに、\n\n13号の着用写真もあります。', ko), /쉼표/);
  assert.equal(badJa(pad + 'Sサイズは9〜13号、Mサイズは13号以上の方に。\n\n身長155cm・55kgのスタッフも着ています。\n22.5〜25.5cmの展開です♡', ko), '');
  console.log('✓ 일본어 문구 검사식 7개 통과'); process.exit(0);
}
async function translateJa(ko, url, ui) {
  const ask = async (extra) => (await runCopy(`아래 한국어 광고 문구를 일본 고객용 일본어 문구로 다시 써줘 (직역 금지, 사이즈는 환산표대로). 상품명·컬러명 표기는 일본몰 상품 페이지(${url})를 WebFetch로 열어 확인해. 쓸 수 있는 도구는 WebFetch 하나뿐이고, 열리지 않으면 그냥 써.${extra}\n\n[한국어 문구]\n${ko}`,
    ['--restricted', '--tools', 'WebFetch', '--allowedTools', 'WebFetch', '--strict-mcp-config', '--append-system-prompt', JA_SYSTEM], { onTick: ui && ui.onTick })).replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  let text = await ask(''), why = badJa(text, ko);
  if (why) {   // 한 번만 다시 — 그래도 안 되면 저장하지 않고 실패로 보고
    if (ui) ui.note = ` (번역 재시도: ${why})`;
    text = await ask(`\n\n[주의] 직전 출력이 규칙을 어겼다(${why}). 일본어 문구 본문만 다시 써라.`);
    why = badJa(text, ko);
    if (why) throw new Error('일본어 번역 검증 실패 — ' + why + '\n' + text.slice(0, 200));
  }
  return text;
}
const dry = process.argv.includes('--dry'), flagged = process.argv.includes('--flagged'), testArg = process.argv.includes('--test');
/* '테스트' 요청 — 화면이 공유 상태 gencopy_style {ids:{소재id:'test'}}에 적고 regen을 켠다. 테스트 문구는 그 소재에만 넣고 상품 고정 문구는 건드리지 않는다 */
async function styleClear(ids) {
  for (let i = 0; i < 2 && ids.length; i++) {
    try {
      const g = await api('client-log', { action: 'state_get', key: 'gencopy_style' }); const m = { ...((g.data || {}).ids || {}) };
      for (const id of ids) delete m[id];
      const r = await api('client-log', { action: 'state_set' }, { key: 'gencopy_style', base: g.ver ?? null, data: { ids: m } });
      if (!r.conflict) return;
    } catch { return; }
  }
}
const only = process.argv.filter(a => /^\d+$/.test(a)).map(Number);
async function main(mall) {   // mall: '' = 국내 · 'jp' = 일본 (등록 목록·진행 상황 키가 몰별)
const jp = mall === 'jp', tag = jp ? '[일본] ' : '';
const up = (params, body) => api('meta-upload', mall ? { ...params, acct: mall } : params, body);
let targets;   // [{product_no, product_name, creatives:[...]}]
if (only.length) {   // 지정 상품은 저장본이 있어도 다시 생성(덮어씀) + 그 상품의 대기 소재 문구도 갱신
  const { rows } = await up({ action: 'creatives_list', status: 'registered', limit: 500 });
  targets = only.map(no => ({ product_no: no, product_name: (rows.find(r => r.product_no === no) || {}).product_name || '', creatives: rows.filter(r => r.product_no === no), style: testArg ? 'test' : '' }));   // --dry --test 2549 = 테스트 문구 미리보기
}
else {
  const { rows } = await up({ action: 'creatives_list', status: 'registered', limit: 500 });
  const styleIds = ((await api('client-log', { action: 'state_get', key: 'gencopy_style' }).catch(() => ({}))).data || {}).ids || {};
  const testRows = jp ? [] : rows.filter(r => r.product_no && r.regen && styleIds[r.id] === 'test');   // 테스트 문구는 국내만
  const regen = rows.filter(r => r.product_no && r.regen && (jp || styleIds[r.id] !== 'test'));   // 대시보드에서 '문구 다시 생성' 표시한 소재 → 저장본 있어도 새로
  const need = flagged ? [] : rows.filter(r => r.product_no && !r.regen && !(r.text && r.text.message));
  const byNo = new Map();
  const put = (r, force) => { if (!byNo.has(r.product_no)) byNo.set(r.product_no, { product_no: r.product_no, product_name: r.product_name, creatives: [], force: false }); const t = byNo.get(r.product_no); t.creatives.push(r); if (force) t.force = true; };
  for (const r of regen) put(r, true);
  for (const r of need) put(r, false);
  if (!jp) for (const t of byNo.values()) if (t.force) {   // 다시 생성하는 상품은 그 상품의 대기 소재 전부에 새 문구를 넣는다 (소재끼리 다른 문구가 되지 않게)
    for (const r of rows) if (r.product_no === t.product_no && !t.creatives.some(x => x.id === r.id) && !(r.text && r.text.style === 'test') && styleIds[r.id] !== 'test') t.creatives.push(r);   // 테스트 문구 소재는 그대로
  }
  if (regen.length) console.log(`↻ 다시 생성 표시된 소재 ${regen.length}개 (상품 ${new Set(regen.map(r => r.product_no)).size}개)`);
  const plain = jp ? [] : [...byNo.values()].filter(t => !t.force);   // 일본은 저장본(한국어)을 그대로 채우지 않는다 — 아래에서 번역
  if (jp && byNo.size) {   // 같은 상품을 이미 옮겨 둔 일본 소재가 있으면 그 문구를 다시 쓴다 (소재끼리 문구가 갈리지 않게)
    const all = (await up({ action: 'creatives_list', status: 'all', limit: 500 })).rows;
    for (const t of byNo.values()) { const prev = all.find(r => r.product_no === t.product_no && r.text && r.text.message && r.text.ja === JA_VER && !t.creatives.some(c => c.id === r.id)); if (prev) t.ja = prev.text.message; }   // ponytail: 화면에서 사람이 고쳐 저장한 문구는 표시(text.ja)가 없어 다시 안 쓰고 새로 쓴다 — 사람이 고친 걸 이어 쓰려면 화면 저장에도 표시를 남길 것
  }
  if (plain.length) {
    const { rows: copies } = await api('cafe24-perf', { action: 'copy_get', product_nos: plain.map(t => t.product_no).join(',') });
    for (const c of copies) {   // 저장본이 이미 있으면 생성 없이 소재에 채우기만 (다시 생성 표시가 없는 경우)
      const t = byNo.get(c.product_no); if (!t || t.force) continue;
      for (const cr of t.creatives) await up({ action: 'creative_save' }, { id: cr.id, text: { ...c.text, link: cr.url || '' } });
      console.log(`↺ ${t.product_name} — 저장된 문구를 소재 ${t.creatives.length}개에 채움`);
      byNo.delete(c.product_no);
    }
  }
  const tests = new Map(); for (const r of testRows) { if (!tests.has(r.product_no)) tests.set(r.product_no, { product_no: r.product_no, product_name: r.product_name, creatives: [], style: 'test' }); tests.get(r.product_no).creatives.push(r); }
  if (testRows.length) console.log(`🧪 테스트 문구 요청 ${testRows.length}개 (상품 ${tests.size}개)`);
  targets = [...byNo.values(), ...tests.values()];
}
if (!targets.length) { if (!flagged) console.log(`✅ ${tag}문구가 필요한 대기 소재가 없어요`); return; }   // 자동 실행은 할 일 없으면 조용히
if (jp) {   // 국내 방식 문구(상품 고정본)가 이미 있으면 그걸 옮긴다 — 일본 요청이 국내 고정 문구를 새로 덮어쓰지 않게
  const { rows: copies } = await api('cafe24-perf', { action: 'copy_get', product_nos: targets.map(t => t.product_no).join(',') });
  for (const c of copies) { const t = targets.find(x => x.product_no === c.product_no); if (t && c.text && c.text.message) t.ko = c.text.message; }
}
if (flagged) console.log(`\n── ${new Date().toLocaleString('ko-KR')} 자동 실행`);
console.log(`▶ ${tag}생성할 상품 ${targets.length}개 · 모델 ${claudeModel(COPY_MODELS)}${dry ? ' (--dry: 저장 안 함)' : ''}`);
console.log(`  상품 1개에 보통 20~40초 걸려요 — 옆의 시간이 올라가고 있으면 정상 진행 중이니 창을 닫지 마세요`);
const mmss = s => `${Math.floor(s / 60)}분 ${String(s % 60).padStart(2, '0')}초`;
let ok = 0; const failed = [];
/* 진행 상황 → 공유 상태 'gencopy_progress' (2026-11-11 사용자 요청: 버튼 누른 뒤 화면에서 진행 상황 보기). 맥 한 대만 쓰니 최신본 위에 덮어쓴다. 실패해도 생성은 계속 */
const prog = { run_at: new Date().toISOString(), phase: 'running', total: targets.length, cur: null, results: [] };
async function progSave() {
  if (dry) return;
  const key = 'gencopy_progress' + (mall ? '_' + mall : '');
  try { const g = await api('client-log', { action: 'state_get', key }); await api('client-log', { action: 'state_set' }, { key, base: g.ver ?? null, data: prog }); } catch { /* 표시용 */ }
}
await progSave();
for (const t of targets) {
  prog.cur = { no: t.product_no, name: t.product_name || '', started: new Date().toISOString(), ids: t.creatives.map(c => c.id) }; await progSave();
  try {
    const label = `… ${tag}#${t.product_no} ${t.product_name || ''} ${jp && (t.ja || t.ko) ? '일본어로 옮기는 중' : '생성 중'}`;
    const ui = { note: '', onTick: null };
    ui.onTick = process.stdout.isTTY ? s => process.stdout.write(`\r\x1b[2K${label}${ui.note} ${mmss(s)}`) : null;   // 터미널이면 같은 줄에 경과 시간 갱신 (로그 파일엔 안 찍음)
    process.stdout.write(label);
    const test = t.style === 'test';
    let message, ko = jp ? t.ko || '' : '', made = false, f = null;
    if (!(jp && (t.ja || ko))) {   // 국내 방식으로 생성 (일본은 옮길 국내 문구가 없을 때만)
      f = await api('cafe24-perf', { action: 'copy_facts', product_no: t.product_no });
      const seen = await detailText(f.url);   // 상세 이미지 속 글 → 근거에 추가
      const revs = test ? await shopReviews(t.product_no) : [];   // 테스트 문구는 쇼핑몰 후기도 근거로 (자동 문장 뺀 것)
      let facts = seen ? `${f.facts}\n\n[상세 이미지 속 글 — 맥 글자 인식이라 오타·순서 섞임이 있을 수 있음. 운영자 코멘트·소재·사이즈표·모델 정보·후기 캡처가 섞여 있다. 후기 캡처 내용은 출처를 말하지 말고 직접 느낀 것처럼. 정보가 많아도 다 넣지 말고 고객이 가장 망설일 점 위주로 2~3개만 골라 — 총 18~24줄 규칙은 그대로]\n${seen}` : f.facts;
      if (revs.length) facts += `\n\n[쇼핑몰 후기 — 최근 ${revs.length}개, 자동 문장 제외. 여러 번 나온 말이 부르기·해결의 재료. 출처는 말하지 말 것]\n${revs.map(r => '- ' + r).join('\n')}`;
      if (!ui.onTick) process.stdout.write(`${test ? ' [테스트]' : ''}${seen ? ` (상세 이미지 글 ${seen.length}자)` : ' (상세 이미지 글 없음)'}${test ? ` (후기 ${revs.length}개)` : ''}`);
      message = ko = await generate(facts, f.url, ui, test); made = true;
    }
    if (jp) message = t.ja || await translateJa(ko, jpUrl(t.product_no), ui);
    console.log(` — ${message.length}자${jp && t.ja ? ' (같은 상품 일본 소재의 문구를 다시 씀)' : ''}`);
    if (dry) { console.log((jp && ko ? `\n[국내 문구${made ? ' — 새로 만듦' : ' — 상품 고정본'}]\n${ko}\n\n[일본어]` : '') + '\n' + message + '\n'); ok++; continue; }   // 화면 출력까지가 성공
    const text = { message, title: '', description: '', cta: 'LEARN_MORE', ...(test ? { style: 'test' } : {}), ...(jp ? { ja: JA_VER } : {}) };
    if (made && !test) await api('cafe24-perf', { action: 'copy_save' }, { product_no: t.product_no, product_name: t.product_name, text: { ...text, message: ko, ja: undefined } });   // 상품에 고정하는 건 국내(한국어) 문구 — 테스트 문구는 고정하지 않음
    for (const cr of t.creatives) await up({ action: 'creative_save' }, { id: cr.id, text: { ...text, link: cr.url || (jp ? jpUrl(t.product_no) : f.url) }, regen: false });
    if (test) await styleClear(t.creatives.map(c => c.id));
    ok++; console.log(test ? `✓ 테스트 문구 — 요청한 소재 ${t.creatives.length}개에만 채움 (상품 고정 문구는 그대로)` : jp ? `✓ 일본어 문구를 일본 소재 ${t.creatives.length}개에 채움${made ? ' (국내 문구도 새로 만들어 상품에 고정)' : ''}` : `✓ 상품에 고정 + 소재 ${t.creatives.length}개에 채움`);
    prog.results.push({ no: t.product_no, name: t.product_name || '', ok: true, n: t.creatives.length, test, at: new Date().toISOString() });
  } catch (e) {
    const m = String(e.message).split('\n')[0]; failed.push(`#${t.product_no} ${m}`); console.log(`\n✗ #${t.product_no}: ${m}`);
    prog.results.push({ no: t.product_no, name: t.product_name || '', ok: false, err: m.slice(0, 200), at: new Date().toISOString() });
    if (flagged && !dry) { for (const cr of t.creatives) if (cr.regen) await up({ action: 'creative_save' }, { id: cr.id, regen: false }).catch(() => {}); if (t.style === 'test') await styleClear(t.creatives.map(c => c.id)); }   // 요청 풀기 — 1분마다 같은 실패 반복 방지
  }   // 이유는 claude.mjs가 한국어로 정리
}
prog.phase = 'done'; prog.cur = null; prog.done_at = new Date().toISOString(); await progSave();
const fail = targets.length - ok;
console.log(fail ? `\n❌ ${tag}${fail}개 실패 · ${ok}개 완료 — 위의 ✗ 줄이 이유예요. 다시 실행하면 실패한 것만 다시 만들어요` : `\n✅ ${tag}완료 — 상품 ${ok}개 문구를 ${dry ? '출력했어요' : '만들어 저장했어요'}`);
try { fs.appendFileSync(path.join(process.env.HOME || '', 'Library/Logs/gen-copy.log'), `${new Date().toISOString()} ${process.argv.slice(2).join(' ')}${jp ? ' [일본]' : ''} → 완료 ${ok} · 실패 ${fail}${fail ? ' · ' + failed.join(' | ') : ''}\n`); } catch { /* 로그는 있으면 좋고 */ }
}
/* 상품번호를 줬으면 그 몰만(--jp = 일본), 아니면 국내 → 일본. 일본 쪽 오류가 국내 결과를 가리지 않게 따로 잡는다 */
if (only.length) await main(process.argv.includes('--jp') ? 'jp' : '');
else { await main(''); try { await main('jp'); } catch (e) { console.log(`\n✗ [일본] ${String(e.message).split('\n')[0]}`); } }
