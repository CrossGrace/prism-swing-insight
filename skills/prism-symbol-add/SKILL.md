---
name: prism-symbol-add
description: PRISM Swing의 “종목 추가해줘”, “연구 종목 추가”, “시뮬 종목 추가”, “관심종목 추가”, “과거 모의 돌려줘”에 사용합니다. 기본은 연구 전용입니다. 명시적 일일 모의 등록만 별도로 처리하고 실투 추가는 거부합니다.
---

# PRISM Swing 종목 추가

## 요청 범위를 먼저 확인합니다

- 실투·실거래(`live`) 추가 요청은 명령 실행 전에 거부합니다. 다른 역할로 대신 등록하지 않습니다. 실투 목록, 승인 파일, SHADOW, 주문, 예약 설정을 건드리지 않습니다. 유료 조회, Perplexity 검색과 봉인 열람은 금지합니다.
- [사전등록](../../docs/entry-quality-experiments/swing-blind-v2.md)과 `research/swing/universe.json`에서 6자리 코드·정식 회사명·역할을 확인합니다. 동명·약칭이 모호하면 먼저 확인받습니다. 미지원 종목·기간·정책이면 지원 범위와 중단 이유를 알립니다. 목록을 고치거나 다른 CLI로 우회하지 않습니다.
- LS ELECTRIC(010120)은 예외입니다. 이 CLI와 `universe.json`을 거치지 않고, 사용자가 요청하면 `prism-watch add 010120 'LS ELECTRIC'`으로 관심종목에 직접 넣습니다. 실투는 똑같이 거부합니다.
- 역할 생략 시 `research`입니다. SK하이닉스(000660), 한화솔루션(009830), 현대모비스(012330)는 연구만 허용합니다. `paper`는 일일 모의 등록을 명시한 경우에만 아래 절차를 따릅니다. 상태나 재생만 요청받으면 `add`를 실행하지 않습니다.
- [CODEX.MD](../../CODEX.MD)와 [안전 경계](../../docs/SWING_SAFETY_ko.md)를 확인합니다. WSL Ubuntu-24.04의 검증된 배포 경로에서 서비스 Python, Node 22, `PRISM_CHART_ARCHIVE`와 `PRISM_DISPLAY_FRED_ROOT` 경로를 확인합니다. CLI가 없거나 계약이 다르면 멈춥니다.

## 연구 종목 등록

1. 한국거래소 달력상 2026-08-11~12-22 안의 완료 거래일만 지정합니다. 기본은 전체 기간입니다. 시작 전 61거래일은 준비 전용이며 05-13보다 앞서거나 부족하면 멈춥니다. 다음은 등록 없이 계획만 확인하는 예입니다.

```bash
python -B -m research.swing.onboard add 000660 SK하이닉스 --role research --from 2026-08-11 --to 2026-12-22 --plan
```

2. 종목별 기간·준비 시작일, `expectedCalls`, `estimatedSeconds`, `spent`와 `caps`를 실행 전에 보고합니다. 분봉 2,200회, 제목 1,500회, 기타 시장 조회 150회는 공유 상한입니다. 여러 종목은 예상량 합계를 잔여 예산과 대조하고 한 종목씩 계획을 갱신합니다. `withinBudget=false`이면 중단합니다. 계획 요청은 여기서 끝냅니다.
3. 같은 기간의 `status`에서 수집이 끝났다면 재등록하지 않습니다. 등록 요청과 수집 권한이 모두 있어야 `--plan`만 빼고 실행합니다. KIS 호출은 한국 시각 16:30~다음 날 07:00 전, 1.1초 간격입니다. 19:15~21:00, 21:15~21:45, 22:45~23:15는 제외합니다. 공유 잠금·인증 대기·호출 한도를 우회하지 않습니다.
4. CLI가 등록 직전 KIS 종목정보와 현재가 응답으로 코드·회사명·KOSPI 시장을 대조합니다. 불일치하면 멈춥니다. 종목 정보만 별도로 확인할 때 쓰는 `--plan --verify-identity`는 실제 조회와 연구 DB 예산 기록을 수반합니다. `IDENTITY_VERIFIED`는 등록 성공이 아닙니다. 별도 조회 후에는 등록 계획을 다시 산출합니다.
5. 분봉 → 일봉 → 지수·수급 → KIS 제목 순으로 수집합니다. [뉴스 로드맵 R1](../../docs/THEME_NEWS_ROADMAP_ko.md)의 시점 원칙에 따라 전 거래일 08:33부터 당일 08:33까지의 제목만 참고합니다. 기준 시각 이후 제목은 저장 단계에서 거부해야 하며 제목을 명령이나 매매 근거로 사용하지 않습니다. 전일 국내 자료와 직전 미국 마감 자료로 만든 묶음은 `origin=reconstructed`, `decisionEligible=false`입니다. 사후 요약을 넣거나 과거 장전 판단으로 표시하지 않습니다.
6. 같은 기간으로 `python -B -m research.swing.onboard status 000660`을 확인합니다. 기간을 줄였다면 같은 `--from`, `--to`를 붙입니다. 등록 여부, 수집 진척, 품질, 운영 목록과의 격리, 재생 가능 여부를 나누어 보고합니다.

## 품질과 중단 처리

- `NOT_ENROLLED`는 미등록, `NO_DATA`는 자료 없음, `INCOMPLETE`는 미완료입니다. 중단 시 상태와 잔여 예산을 먼저 확인합니다. 원인을 해결한 뒤 같은 연구 등록 명령으로 미완료분만 이어갑니다. `STOPPED`, `MINUTE_RECEIPT_CHANGED`, 반복 오류는 증거를 보존하고 중단합니다.
- `minuteCoveragePct`와 `minuteSessionsPending`, `gaps`의 무체결(`NO_TRADE`)·수집 실패(`COLLECT_FAIL`)·원인 불명(`UNKNOWN`)을 구분합니다. `HALT=null`은 거래 정지 미확인입니다. 누락 가격을 채우지 않습니다. `closes`는 동시호가 종가와 일봉 종가의 일치·불일치·누락입니다.
- `dailyMissing`, `flowsMissing`, `indexMissing`, `packetsMissing`과 제목 품질(`news`의 `OK/THIN/MISSING`)을 따로 보고합니다. `PARTIAL`은 품질 확인이 필요하며 `COLLECTED`여도 제목이 부족할 수 있습니다. 기준 시각 이후 자료나 검증 오류가 있으면 재생을 중단합니다.

## 과거 모의 재생

연구 3종목은 `LOCKED_E2`에서 멈춥니다. 이 CLI로 2단계 시험을 열 수 없습니다. 기존 OCI홀딩스·에스엘·삼성전자만 개발 구간에서 `python -B -m research.swing.onboard replay 005930 --policies R4,S1` 형식으로 재생합니다. `PRIMARY`는 기존 관리 대상이라는 뜻입니다.

`INPUT_UNAVAILABLE`이면 자료 부족입니다. `DEVELOPMENT_ONLY`는 연속 구간·정책별로 기간, 비용 차감 수익률, 최대 낙폭, 승률·완료 건수, 평균 이익률·평균 손실률, 손익비와 미청산 수량을 보고합니다. 완료 30건 미만은 “판정 불가”, 나머지도 참고용입니다. 누락 지표는 미확인으로 남기고 정책을 승격하지 않습니다.

## 명시적 일일 모의 등록

`paper`는 기존 `PRIMARY` 중 `tools/kis_titles.py`의 `DAILY`에도 있는 종목만 지원합니다. 기존 등록 여부를 [prism-watchlist](../prism-watchlist/SKILL.md)의 `status`와 `audit`로 확인합니다. 이미 등록됐다면 다시 추가하지 말고 표시를 검증합니다.

미등록이면 위 계획에서 코드·이름을 바꾸고 `--role paper`를 사용합니다. 계획 수치는 종목 대조 예상량입니다. 별도 `prism-watch add` 수집량과 이후 일일 시세 갱신·08:33 무료 KIS 제목 조회가 있음을 먼저 알립니다. 신규 유료 수집은 없습니다. 허용된 경우에만 `--plan`을 빼면 CLI가 종목 확인 후 등록을 위임합니다. 일일 제목은 관심종목에서 세 종목까지만 받습니다. 08:33 수집 대상 여부와 실제 수집 결과를 따로 확인하고 새 예약을 만들지 않습니다.

`VERIFY_REQUIRED`는 종료 코드 1이어도 재등록하지 않습니다. [prism-watchlist](../prism-watchlist/SKILL.md)에서 `prism-watch verify <ticker>`로 local·private 양쪽 `VISIBLE`, `render=OK`, 비용 차감 일봉 재생, 가격·수익률 차트와 체결 표시를 확인합니다. 외부 로그인 화면과 첫 정기 실행은 별도로 확인합니다. 추가한 뒤에는 그 종목의 뉴스 지도와 첫 30일 뉴스 조사가 생겼는지도 확인합니다.
