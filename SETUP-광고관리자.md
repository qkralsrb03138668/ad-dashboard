# 광고관리자 (Meta) 연동 준비 — 직접 해야 하는 것들

> [danarobe/dnrb-dashboard](https://github.com/danarobe/dnrb-dashboard)의
> [광고관리자 이식 가이드](https://github.com/danarobe/dnrb-dashboard/blob/main/docs/광고관리자-이식-가이드.md)를 따라
> **1단계(읽기 전용 계층 뷰)** 가 이 프로젝트에 이식돼 있다.
> 코드는 전부 준비됐고, 아래 절차(계정·토큰 만들기)만 하면 실데이터가 나온다.
>
> ⚠ **친구의 토큰·Supabase 키는 절대 같이 쓸 수 없다** (가이드에도 명시). 반드시 내 광고계정으로 새로 만든다.

## 1. Supabase 프로젝트 (무료, ~10분)

1. [supabase.com](https://supabase.com) 가입 → **New project** (리전: Seoul 권장, Security의 'Automatically expose new tables'는 **끄기** 권장)
2. **SQL Editor** → `supabase/migrations/0001_init.sql` 내용 붙여넣고 Run → 이어서 **`0002_grants.sql`도 Run**
   (서버 역할 권한 부여 — 이걸 빼먹으면 판정 저장이 "permission denied"로 실패하고 캐시가 조용히 안 돈다)
3. **Settings → API**에서 두 값을 복사해 둔다: `Project URL`, `anon public key`

## 2. Meta 시스템 사용자 토큰 (~20분)

> 개인 계정 토큰은 잠금·만료 문제로 비권장 — 시스템 사용자 무기한 토큰을 쓴다 (가이드 §3).

1. [business.facebook.com](https://business.facebook.com) → 비즈니스 설정 → 사용자 → **시스템 사용자** → 추가
2. 만든 시스템 사용자에 **자산 할당** → 광고 계정 선택 → **광고 성과 보기(읽기)** 권한
3. **토큰 생성** → 앱 선택 → 권한에서 **ads_read** 체크 → 만료 '없음' → 생성된 토큰 복사 (한 번만 보여주니 안전한 곳에 보관)
4. 광고계정 ID 확인: 광고관리자 URL의 `act=숫자` 또는 비즈니스 설정 → 광고 계정 (**숫자만**, `act_` 제외)

## 3. Edge Function 배포 (터미널, ~10분)

```bash
brew install supabase/tap/supabase   # 최초 1회
supabase login
cd ad-creative-dashboard
supabase link --project-ref <프로젝트-ref>   # ref는 Project URL의 xxxx.supabase.co 앞부분

# 시크릿 등록 (2번에서 만든 값)
supabase secrets set META_ACCESS_TOKEN=<시스템사용자토큰>
supabase secrets set META_AD_ACCOUNT_ID=<광고계정숫자>
supabase secrets set DASH_KEY=<아무-긴-문자열>   # 대시보드 접근 암호 (선택이지만 강력 권장)

supabase functions deploy meta-ads
```

## 4. config.js 채우기

```js
window.DASH_CFG = {
  SUPABASE_URL: "https://xxxx.supabase.co",
  SUPABASE_ANON_KEY: "eyJ...",
  DASH_KEY: "<3번에서 정한 값>",
};
```

⚠ **공개 GitHub 저장소에 올린다면 config.js는 커밋하지 말 것** (.gitignore에 추가).
값이 노출되면 누구나 내 광고 데이터를 볼 수 있다. 폰에서도 쓰려면 저장소를 private으로 만들고
GitHub Pages 대신 로컬 파일로 열거나, config.js만 따로 넣은 사본을 쓰면 된다.

## 5. 확인

대시보드 → **광고관리자** 메뉴 → **Meta 불러오기**. 캠페인/광고세트/광고 3탭이 나오면 성공.
- 반복 새로고침해도 Meta 호출은 60초에 1번만 나간다 (서버 캐시 — 호출 한도 방어선, 지우지 말 것)
- 광고 탭에서 행 클릭 = 소재 미리보기 + 기간 7종 성과

## 광고관리자 탭 구성 (2026-09-02 기준 — 이식 1~3단계 완료)

| 탭 | 내용 | 서버 액션 |
|---|---|---|
| 캠페인 / 광고세트 / 광고 | 계층 드릴다운, 체크 선택 연동, 다중 정렬, **열 너비 드래그 조절**(더블클릭 초기화), CPC 열·합계 행, **예산 셀 연필 → 즉시 변경/자정 예약**(§6 셋업 후), **최근 변경 열**(오늘 칩 + 캠페인/세트 탭: Meta 활동 로그의 예산 변경 ↑↓ 배지, 클릭 → 오늘/최근 7일 히스토리 모달, 어제·오늘 변경 건은 **영향 분석**: 변경 전 3h vs 적용 후 3h(반영 지연 1h 건너뜀) + 어제 같은 시간대, ROAS ±10%로 긍정/부정/중립·조건 미달 시 판단 보류) + 오늘 예산 변경/증액/감액 필터 칩, 행 클릭 미리보기(피드/릴스/스토리 형식 전환 + 기간 7종 지출·ROAS 차트) | `hierarchy`·`budgethistory`·`hourlystats`·`preview`·`adstats` |
| 테스트 소재 | **세트명에 `test`가 든 세트의 소재 자동 수집**, 판정([애매]/[우수], OFF·검토중은 Meta 상태로 자동), 추가소재 요청/제작완료 체크, 메모, 목록에서 제거/복원, 테스트 종료(세트명에서 test 제거 후 60일 보관), 엑셀 추출 | `testads`·`state_list`·`state_save` |
| 기존광고 중 OFF | 기간 내 OFF로 바뀐 광고세트(테스트 세트 제외) + 등록 이후 누적 성과. 세트를 직접 끈 것 기준(캠페인 통째 OFF는 안 잡힘) | `offsets` |
| 베스트소재 | 광고세트 탭에서 세트 체크 → '베스트소재로' → 소재 썸네일 격자, 타일 클릭 미리보기 | `creatives`·`best_list`·`best_add`·`best_del` |

운영 규칙 (안 지키면 기능이 빈다): **테스트 소재는 광고세트명에 `test`를 넣어야 자동으로 잡힌다.** 테스트 끝 = 세트명에서 test 제거.

## 6. 예산 직접 변경 (4단계 — ⚠ 실제 돈이 움직이는 기능)

> ✅ **셋업 완료(2026-09-03)**: 쓰기 토큰·PIN·CRON_SECRET 등록, meta-budget 배포, 자정 잡 `budget-midnight-kst` 활성. 검증: 동일 금액(150,000→150,000) 즉시 적용 성공 = 쓰기 권한 확인, budget_writes에 applied 기록.

코드(함수 `meta-budget`·표 `budget_writes`·화면)는 준비돼 있고, 아래 **셋업 3가지**를 하면 켜진다. 안 하면 예산 셀에 연필이 안 뜨고 읽기 전용으로만 동작.

1. **Meta 쓰기 토큰** — 비즈니스 설정 → 시스템 사용자 → (자산 할당에서 광고계정 권한을 **'광고 계정 관리'(전체 제어)** 로 올린 뒤) 토큰 생성 → 권한 `ads_management` + `ads_read` → 만료 없음. 읽기 토큰과 **다른 토큰**을 새로 만든다 (읽기 함수엔 절대 넣지 않는다).
2. **시크릿 등록** (Supabase → Edge Functions → Secrets, 또는 아래 CLI):
   ```bash
   ~/.local/bin/supabase secrets set META_WRITE_TOKEN=<쓰기토큰> WRITE_PIN=<숫자 6자리> CRON_SECRET=<아무 긴 문자열> --project-ref pydxcqfztjogmztvayux
   ~/.local/bin/supabase functions deploy meta-budget --project-ref pydxcqfztjogmztvayux --no-verify-jwt
   ```
3. **자정 예약 실행 잡** (SQL Editor에서 1회 — `<CRON_SECRET>` 자리에 2번과 같은 값):
   ```sql
   select cron.schedule('budget-midnight-kst', '0 15 * * *', $$
     select net.http_post(
       url := 'https://pydxcqfztjogmztvayux.supabase.co/functions/v1/meta-budget?action=run',
       headers := '{"Content-Type":"application/json","x-cron-secret":"<CRON_SECRET>"}'::jsonb,
       body := '{}'::jsonb);
   $$);
   ```
   (00:00 KST = 15:00 UTC. `select * from cron.job;`로 등록 확인, 실행 기록은 `cron.job_run_details`)

안전장치(전부 서버 강제): DASH_KEY 접근키 + **PIN 매 요청 검증(15분 5회 실패 잠금)** + **일예산 1,000원~300,000원** + 총예산(lifetime) 대상 거부 + 모든 실행·예약·취소·실패를 `budget_writes`에 기록. PIN은 화면 메모리에만(새로고침하면 재인증).
사용: 캠페인/광고세트 탭 → 상단 **PIN 인증** → 예산 셀의 연필 클릭 → [즉시 적용] 또는 [자정에 자동 반영]. **자정 반영 세팅 시작** 버튼을 켜면 팝업이 예약 전용이 되어 여러 건을 한 번에 세팅할 수 있다.

## 6-1. 23:45 세팅 열 = 시작 예산·23:45 원복 (2026-09-07 규칙 변경)
(2026-09-07 저녁) 용어 '자정'→'23:45'로 통일, **예약 실행 시각 00:00 → 23:45**. `schedule`은 23:45 전이면 apply_date=오늘, 지나면 내일. 23:45 크론(`run_reset`)이 **원복(예약 있는 세트 제외) → 예약 적용** 순으로 한 번에 실행하고, 00:00 크론(`run`)은 남은 예약분 적용용 보조로 남김(크론 스케줄 변경 불필요). 열 첫 줄에 `· 23:45 예약 우선` 표시. 다음날 시작 예산(00:10 스냅샷)은 예약 금액이 된다(=예약은 새 시작 예산).
사용자 규칙: "매일 처음 세팅된 일예산으로 23:45 자동 원복(당일 승인 시)". 열 첫 줄 `시작 N → 23:45 원복 / · 23:45 유지 / · 승인 전`(00:10 스냅샷 budget_daystart 기준, `pending` 응답의 daystart). ×10 기본값은 폐기 — 아래 입력칸+⏰는 자정 00:00에 따로 걸 금액(선택, 빈칸이면 예약 없음).
00:10을 놓친 날(도입일)은 `POST meta-budget?action=snapshot&backfill=1`(x-cron-secret)로 복원: 오늘 예산 이력의 첫 old_value, 변경 없던 세트는 현재값.

## 7. Meta 조회 한도 방어 (2026-09-07)
- **1단계(서버 캐시)**: 조회 5분 캐시(사용량 80%↑ 15분), 미리보기 30분·기간성과 10분, 한도 초과 시 쿨다운 동안 마지막 데이터(stale) 응답 + 배너 안내, 배너에 Meta 사용량 %.
- **2단계(서버 주기 수집)**: pg_cron `meta-sync-5min`(`*/5 * * * *`)이 `meta-ads?action=sync`(x-cron-secret)를 불러 **오늘 계층 + 오늘 예산 이력**을 api_cache에 저장. 수집이 15분 내에 있으면 사용자 요청은 저장분만 읽어 **Meta 호출 0**(배너 "서버 자동 수집(5분마다)"). 수집이 멈추면 5분 캐시 방식으로 자동 복귀. 하루 ≈ 1,440 호출 고정.
  ```sql
  select cron.schedule('meta-sync-5min', '*/5 * * * *', $$
    select net.http_post(url:='https://pydxcqfztjogmztvayux.supabase.co/functions/v1/meta-ads?action=sync',
      headers:='{"Content-Type":"application/json","x-cron-secret":"<CRON_SECRET>"}'::jsonb, body:='{}'::jsonb);
  $$);
  ```
  확인: `select * from cron.job_run_details where jobid=(select jobid from cron.job where jobname='meta-sync-5min') order by start_time desc limit 5;` · 마지막 수집 `select payload from api_cache where cache_key='meta:sync:last';`
- **일별 스냅샷(2026-09-12)**: `test_ad_day`(마이그레이션 0013) — testads 조회 때마다 그날 행을 덮어쓰고, sync는 **하루 첫 실행**에 테스트 소재를 한 번 수집해 그날 행을 보장(cron 외 Meta 호출 하루 +2). 베스트 주간 리포트의 기간 증분·전주 대비가 여기서 나오며, 첫 주는 스냅샷이 없어 누적으로 표시된다. 조회 `meta-ads?action=daystats&d1=기간시작&d0=이전기간시작`. 마이그레이션 적용: `supabase db query --linked --project-ref pydxcqfztjogmztvayux -f supabase/migrations/0013_test_ad_day.sql` (`--linked`만 주면 "Cannot find project ref").
- **3단계(미착수)**: Meta 앱 Standard Access 검수(비즈니스 인증) — 판매용·다계정이면 필수.

## 다음 단계 (원하면)

- **4단계** 예산 변경 — 코드 이식 완료(§6). 셋업 3가지만 남음.

## 일본 광고 계정 (계정 전환 · 2026-12-08)

광고관리자 위의 **국내 | 일본** 버튼으로 계정을 바꿔 봅니다. 일본은 1단계라 보기 전용입니다(예산 변경·켜기/끄기·게시·알림판 없음).

1. Meta 비즈니스 설정에서 지금 쓰는 시스템 사용자에게 일본 광고 계정 권한(보기)을 줍니다. 토큰은 그대로 씁니다.
2. Supabase → Edge Functions → Secrets에 `META_AD_ACCOUNT_ID_JP`(일본 계정 번호)를 넣습니다. 토큰을 따로 쓰려면 `META_ACCESS_TOKEN_JP`도 넣습니다.
3. `supabase functions deploy meta-ads --project-ref <프로젝트>`로 다시 배포합니다.

배포 전이거나 계정 번호가 없으면 일본 화면에 "아직 연결 전이에요"만 뜨고 국내 화면은 그대로입니다. 통화(원·엔)는 계정에서 읽어 표시합니다.

**소재 업로드(일본) — 2026-12-08**: 일본을 고르면 소재 등록이 일본 계정 보관함으로 올라가고, 등록 기록은 `creatives.mall='jp'`로 따로 쌓입니다(국내 목록·대기 숫자와 안 섞임). 상품은 일본몰(카페24 shop 4)에 진열·판매 중인 것만 나오고 주소는 `jp.danarobe.com` 상품 페이지입니다. 순서를 지켜 주세요.

1. SQL Editor에서 `supabase/migrations/0025_creatives_mall.sql` 실행 (먼저)
2. `supabase functions deploy meta-upload --project-ref <프로젝트>`
3. 쓰기 토큰(`META_WRITE_TOKEN`)의 시스템 사용자에게 일본 광고 계정 권한(광고 관리)이 있어야 파일이 올라갑니다.

**광고 업로드(일본) — 2026-12-08**: 일본 계정의 광고를 모델로 골라 파일 1개 = 세트 1개 + 광고 1개를 일본 계정에 만듭니다(예산 한도·PIN은 국내와 같음). 서버가 모델 광고의 계정을 확인해 다른 계정이면 만들지 않습니다. 일본 계정에 모델로 쓸 광고가 1개는 있어야 합니다(Meta 광고 관리자에서 직접 생성). 문구는 `scripts/gen-copy.mjs`가 국내 방식 문구(상품 고정본, 없으면 새로 생성)를 일본어로 옮겨 일본 소재에만 넣습니다 — 화면의 [문구 없는 소재 문구 생성] 또는 `node scripts/gen-copy.mjs --dry --jp <상품번호>`(미리보기). 복사·상품 CBO·끌올·예산 변경·켜기/끄기는 일본에서 아직 안 됩니다.
