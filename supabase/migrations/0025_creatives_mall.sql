-- 소재 등록을 몰별로 (2026-12-08 일본 광고 계정): '' = 국내(기존 행 전부), 'jp' = 일본.
-- meta-upload가 ?acct=jp 요청의 행에 'jp'를 넣고, 목록(creatives_list)은 몰별로 따로 돌려준다.
alter table creatives add column if not exists mall text not null default '';
create index if not exists creatives_mall_status on creatives (mall, status, created_at desc);
