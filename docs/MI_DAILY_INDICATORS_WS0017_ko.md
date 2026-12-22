# WS0017 일봉 지표 및 당일 종가 인증

> **과거 기록** · 2026-12-17의 구현과 검증 내용입니다. 본문의 "현재"는 그날을 뜻합니다.

기준은 #93 `efe7d98f3465a804d7e112c5145d12efbd505f39`입니다. 이 변경은 cutoff 당일 종가 finality gate를 유지하고, 성공한 candle ingest transaction 안에서 기본 설정 지표를 immutable materialization으로 저장합니다. canonical OHLCV가 원본이며 materialization은 계산 결과 캐시입니다. 조회 handler는 단일 읽기 전용 SQLite snapshot에서 정확히 일치하는 입력 watermark만 사용하고, 없거나 다르면 기존 계산 경로로 처리합니다. SQLite `user_version=1`, canonical tables와 `records` view를 유지합니다. 첫 materializing ingest transaction에서만 선택적 cache table/index/triggers를 함께 생성하므로 구 reader/writer는 동일 v1 DB를 계속 엽니다.

## 조회 계약

```text
GET /v1/indicators?entity=KR.010060&source=ohlcv&provider=KIS&origin=late&priceBasis=unadjusted&asOf=2026-12-17T15:40:00%2B09:00&from=2026-01-01&to=2026-12-17&limit=30&offset=0&maPeriods=5,20,60,120
```

- 허용 종목은 OCI `KR.010060`, `INDEX.KOSPI`, `INDEX.KOSDAQ`입니다. `source=ohlcv`, `provider=KIS`가 필수입니다. 주식은 `adjusted` 또는 `unadjusted`, 지수는 `index_reported`만 허용합니다. `origin`을 정확히 고정하며 다른 공급자·basis·origin 자료를 합치지 않습니다.
- `asOf`는 필수는 아니며 생략 시 조회 시각입니다. 미래 시각은 거부합니다. `day <= Seoul(asOf)`와 `available <= asOf`가 기본 조건입니다. 과거 날짜에는 실제 `available`을 계속 적용합니다.
- cutoff 당일 행은 `quality=complete`만 후보가 됩니다. 아래의 KIS 원천 완료 증거와 검증된 달력 종가가 모두 일치해야 합니다. 증거가 없거나 `provisional`, `uncertified`, `partial`, 수집 시각이 종가 전인 행, `available < captured`인 행은 제외됩니다. late 수집도 실제 공개 시각 전에는 보이지 않습니다.
- 원 OHLCV의 `captured`, `available`, `quality`, `vintage`, source/provider/origin/basis, 세션 달력을 그대로 구분해 돌려줍니다. 파생 point는 `value`, `ready`, `readiness`, `source_quality`, `source_revision`, `captured_at`, `available_at`, `t`, `plot_source_date`, `plot_date`, `plot_status`, `displacement_sessions`를 가집니다. API 쪽 기준일 `d`, 지표 산출 시각 `t`, 사용자에게 그릴 날짜 `plot_date`는 서로 대체하지 않습니다.
- 각 point의 `source_revision`은 계산에 실제 사용한 원천 행 ID, 계산 버전, 설정, provider, origin, basis와 달력 정보를 묶은 결정적 SHA-256입니다. materialization 행은 추가로 그 날짜까지 as-of에서 선택된 canonical candle IDs, 품질, availability, 세션 달력 전체를 묶은 `input_watermark`, `materialized_as_of`, 설정 hash와 계산 버전을 기록합니다. 동일 watermark 재수집은 중복되지 않으며 materialization은 갱신·삭제되지 않습니다.
- 결과는 최신 날짜 우선 페이지입니다. 같은 `asOf`를 유지하고 `itemsNext`를 다음 `offset`으로 씁니다. 매개변수는 지원 목록과 정확한 entity/basis 조합만 받습니다.

## 당일 완료 증거

정규화된 일봉은 선택적으로 다음 메타데이터를 보관합니다.

```json
{
  "daily_finality": {
    "contract_version": "kis-daily-finality-v1",
    "status": "final",
    "attested_by": "KIS",
    "attestation_ref": "source response reference",
    "attestation_field": "source completion field",
    "attestation_value": "source final value",
    "response_revision": "64 lowercase hex characters",
    "bar_payload_revision": "64 lowercase hex characters",
    "exchange_session_close_at": "timezone-aware timestamp",
    "exchange_calendar_source": "calendar identifier",
    "exchange_calendar_revision": "calendar revision"
  },
  "session": {
    "calendar_source": "same calendar identifier",
    "calendar_revision": "same calendar revision",
    "calendar_quality": "complete",
    "sequence": 123,
    "exchange_session_close_at": "same timezone-aware timestamp"
  }
}
```

`daily_finality`는 신뢰된 adapter가 실제 원천 완료 표식과 응답 추적값을 매핑할 때 쓰는 계약입니다. `bar_payload_revision`은 entity·날짜·provider·basis·OHLCV·volume 상태의 정규화 hash이며 normalizer와 reader가 다시 계산해 attestation metadata가 실제 선택한 bar와 일치하는지 확인합니다. 이 hash는 KIS가 발행한 완료 증거를 대신하지 않습니다. Reader는 `response_revision`의 해시 형식만 검사하며, 저장된 문자열만으로 KIS 응답임을 독립 인증할 수 없습니다. producer가 수신한 원 응답 bytes 또는 문서화된 canonical source response를 hash하고 출처 field/value와 함께 보존해야 합니다. 세션 close 시각은 별도의 검증 완료 거래 달력에서 와야 합니다. 두 close 시각, 달력 출처·revision이 정확히 같고, close의 서울 날짜가 행 날짜와 같아야 합니다. 행 `captured >= exchange_session_close_at` 및 `available >= captured`도 확인한 뒤에야 cutoff 당일에 사용할 수 있습니다. 15:30 같은 고정값으로 close를 추정하지 않습니다. 동일 날짜가 휴장일·특별 단축장·재수집이면 해당 날짜의 인증된 calendar close를 전달해야 합니다.

**현재 live collector는 이 계약을 증명하지 못합니다.** `cores/market_data/kis_source.py`의 `price_history()`는 KIS `inquire-daily-itemchartprice` 응답 `output2`에서 일자·OHLCV 컬럼만 골라 DataFrame으로 반환합니다. 원천 완료 필드, 원 응답 hash/reference, 응답 수신시각, 거래일 close timestamp를 일봉과 함께 보존하지 않습니다. `index_history()`도 OHLCV 계열만 반환합니다. 코드 검색에서도 `daily_finality`나 이 attestation 계약을 채우는 다른 KIS 생산자는 발견하지 못했습니다. 따라서 정규화 예시는 향후 검증된 생산자 계약을 시험하는 fixture일 뿐, 현재 live collector가 증명했다는 뜻이 아닙니다. 이번 변경은 collector에 완료라고 표시하거나 임의 close를 더하지 않습니다. 현재 collector에서 적재된 cutoff 당일 일봉은 계속 제외됩니다. 당일 값을 쓰려면 KIS가 실제로 제공하는 완료 표식과 그 문서 위치·응답 값, capture 당시 원 응답 revision/hash 및 수신시각, 별도 검증 달력의 세션 close, 그리고 같은 OHLCV payload revision에 그 증거를 연결하는 adapter 변경이 필요합니다.

특별 세션 close는 별도 달력에서 읽습니다. 로컬 [`tools/krx_sessions_2026.mjs`](../tools/krx_sessions_2026.mjs)은 KRX KIND 공지 자료와 수능일 공지를 출처로 기록하고, `2026-11-19` 세션 close를 16:30 KST로 계산합니다. 회귀 fixture는 이 exact date/time과 calendar revision을 사용합니다. 이 calendar artifact는 지수/종목 OHLCV collector에 아직 자동 연결되지 않았습니다.

## 계산과 준비 상태

기본 `5/20/60/120` 계산은 저장 candle transaction 안에서 날짜별 16개 point를 materialize합니다. 현재 cutoff-day provisional/uncertified 행은 입력 선택 단계에서 제외되어 materialize되지 않습니다. `/v1/indicators`의 기본 설정 읽기는 source, provider, origin, basis, indicator version, settings hash, 날짜별 input watermark가 일치하고 `materialized_as_of <= requested asOf`일 때만 해당 point를 씁니다. cache table이 없는 v1 archive, 누락된 cache, 다른 as-of input set, custom `maPeriods`는 on-demand 계산으로 돌아갑니다. 구 writer가 candle을 append하면 canonical IDs가 바뀌어 기존 cache는 일치하지 않으며 현 reader가 새 canonical bars에서 다시 계산합니다. 이 검증 때문에 cache는 bars를 대체하거나 PIT 가용성을 확장하지 않습니다.

모든 가격 계산은 동일한 provider·origin·basis의 완전한 연속 거래 세션만 씁니다. 연속 `sequence`가 빠지거나 달력 revision이 바뀌면 계산 구간을 끊고 warm-up을 다시 시작합니다. 누락 거래일을 평일이나 달력 산술로 채우지 않으며 앞뒤 값으로 보간하지 않습니다. `partial` 바는 사용할 수 있는 경우에도 point의 `source_quality=partial` 및 `readiness=ready_partial_source`로 표시합니다. 인증·달력·충분한 이력이 없으면 가격 지표 값은 null이고 사유를 `readiness`에 남깁니다.

| point | 계산 | 기본 준비 구간 |
|---|---|---|
| `volume` | KIS 보고 거래량 원값 | 해당 바. 원천 누락이면 null |
| `ma1`–`ma4` | 종가 단순이동평균 | 각각 설정한 N개 연속 세션 |
| Ichimoku 전환선·기준선 | (구간 최고가 + 최저가) / 2, 각각 9·26세션 | 9·26개 세션 |
| 선행 A | (전환선 + 기준선) / 2 | 26개 세션 |
| 선행 B 및 구름 상단·하단 | 52세션 고저 중간, 두 선의 max/min | 52개 세션 |
| MACD | EMA(12) − EMA(26), signal EMA(9), histogram = line − signal | EMA는 N개 첫 표본의 SMA로 seed. 신호/히스토그램까지 34세션 |
| RSI | 14개 종가 변화의 Wilder 평균 상승·하락 | 15개 종가. 14개 변화 뒤 첫 RSI |
| RSI signal | RSI 9개 SMA | 23개 종가에서 첫 값 |

EMA는 첫 완전한 N개 표본의 단순평균으로 시작하고 이후 `alpha=2/(N+1)`로 갱신합니다. RSI는 처음 14개 변화의 평균으로 시작한 뒤 Wilder RMA를 사용합니다. 상승·하락이 모두 0인 평탄 구간은 RSI 50입니다. RSI signal은 9개 RSI의 단순평균입니다. KIS Strategy Builder의 EMA/RSI는 `ewm(span, adjust=False)`로 구현되어 RSI seed와 평탄 구간 등 여기서 명시한 규약과 같다고 보장하지 않습니다.

화면에서 MA1–MA4 기간은 확인되지 않았으므로 기본 `5/20/60/120`은 확정 설정이 아니라 `settingsStatus=default_assumption_not_screenshot_confirmed`로 표시합니다. `maPeriods`는 네 개 정수를 명시할 수 있어 `5,20,61,121`도 지원됩니다. MACD 12/26/9, Ichimoku 9/26/52 및 26세션 표시 이동, RSI 14와 9 signal은 구현 설정입니다. 거래량은 계산하지 않습니다.

Ichimoku 선행값은 계산 기준일 `plot_source_date`와 26세션 displacement를 줍니다. 이후 거래 세션 날짜가 실제 데이터로 제공되지 않으면 `plot_date=null`, `plot_status=future_session_date_not_sourced`입니다. 미래 영업일을 합성해 표시하거나 지표의 `d`를 바꾸지 않습니다. 이 값은 회고 차트용이며 당시 이용 가능했다는 증거가 아닙니다.

## KIS 문서 확인과 범위

- [KIS API Portal](https://apiportal.koreainvestment.com/apiservice-category): 공식 분류 페이지. 동적 페이지여서 이 점검 도구로 개별 응답 필드 문서를 확인할 수 없었습니다. 따라서 여기서 미확인한 완료 표시가 없다고 단정하지 않습니다.
- [KIS 공식 주식 일봉 예제](https://github.com/koreainvestment/open-trading-api/blob/main/examples_llm/domestic_stock/inquire_daily_itemchartprice/inquire_daily_itemchartprice.py): `/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice`, 일봉 `D`, 수정/원주가 구분과 `output1`/`output2` 반환을 보여줍니다. 예제는 완료 attestation 계약을 제시하지 않으므로 실제 응답 스키마는 KIS 문서·collector 측에서 별도로 확인해야 합니다.
- [KIS 공식 지수 일별 예제](https://github.com/koreainvestment/open-trading-api/blob/main/examples_llm/domestic_stock/inquire_index_daily_price/inquire_index_daily_price.py): `/uapi/domestic-stock/v1/quotations/inquire-index-daily-price`, 업종 구분 `U`, KOSPI `0001` 및 KOSDAQ `1001` 예시를 제공합니다. 저장된 지수 시리즈는 주식과 별도 entity/basis입니다. 현재 adapter의 지수 차트 경로와 공식 예제 경로 사이의 응답 계약·별칭도 후속 확인 대상입니다.
- [KIS 공식 Strategy Builder 지표 코드](https://github.com/koreainvestment/open-trading-api/blob/main/strategy_builder/core/indicators.py): SMA/EMA/RSI/MACD를 OHLCV로 계산합니다. Indicator 전용 quote API가 이 예제에서 확인되지는 않았으며, provider 공식 문서 전체에 그런 API가 없다는 증거는 아닙니다. 따라서 본 reader는 지표 API를 호출하지 않고 저장 OHLCV로 계산합니다.

### 선택 실행 KIS candle collector

- 일봉은 기존 `KisSource.price_history()`와 `index_history()`를 재사용하며 OCI `010060`, 기존 index mapping의 KOSPI/KOSDAQ만 요청합니다. 바는 3개 검증 거래 세션 overlap으로 다시 읽고, 바뀐 내용은 새 vintage로 append합니다. API 조회는 이 collector나 외부 endpoint를 호출하지 않습니다.
- 닫히지 않은 당일 중 OCI 분봉은 KIS의 공식 `FHKST03010200` `/inquire-time-itemchartprice` 경로를 별도로 사용합니다. 요청 시각은 실제 KST 현재보다 앞선 직전 완료 분으로 제한합니다. 공식 예제는 미래 `FID_INPUT_HOUR_1` 입력이 현재값으로 조회될 수 있고, `output2[0].cntg_vol`이 첫 체결 전 이전 분 거래량을 담을 수 있다고 경고하므로 첫 row를 통째로 버립니다. 응답 `stck_bsop_date`가 요청 당일과 다르거나 시각이 요청 cutoff 뒤면 제외합니다. 이 endpoint의 최대 30행 응답은 실제 운영 호출 없이 fixture로만 확인했습니다.
- 과거·장 종료 OCI 분봉은 별도 공식 `FHKST03010230` `/inquire-time-dailychartprice` 경로에서 날짜를 명시해 가져옵니다. 공식 예제는 실전계좌 호출당 최대 120행 및 최대 1년 보관을 설명합니다. 이 adapter는 한 cycle당 최대 4페이지로 제한하고 `FID_FAKE_TICK_INCU_YN=N`을 명시합니다. 공식 예제 기본값은 빈 문자열이며 API Portal의 enum 설명은 이 세션에서 접근할 수 없어 `N` 지원 여부를 live 검증하지 않았습니다. 거부 응답은 수집 실패로 닫히며 다른 setting을 자동 재시도하지 않습니다.
- 당일 분봉과 dated-history 분봉은 source endpoint를 섞어 가장하지 않습니다. 분봉은 모두 `partial`, provider time-label 의미 미확인으로 유지하며 완료 일봉이나 PIT 근거로 쓰지 않습니다. 당일 collector가 저장하는 분봉은 KRX 실 세션 범위, cutoff 시각 이하이며 거래량은 provider-reported 값만 남깁니다. 첫 당일 응답행의 애매한 거래량은 저장하지 않습니다. KOSPI/KOSDAQ 분봉은 조회하지 않습니다. KIS의 분봉 index endpoint 별도 식별자와 시장·주기 계약이 이 adapter에서는 확인되지 않았으므로 index minute를 지원한다고 주장하지 않습니다.
- 캔들 응답은 먼저 전부 가져와 검증하고 daily·minute vintage와 날짜별 기본 지표 materialization을 한 SQLite writer transaction에서 함께 append합니다. insert 중 어느 시점에서 실패해도 cycle 전체를 rollback합니다. 오래된 candle 정정은 영향받은 뒤 날짜마다 바뀐 input watermark로 새 materialization을 추가하고 과거 cache를 그대로 둡니다. materialization 이력은 no-update/no-delete trigger로 보호합니다. 이 transaction/refresh 동작은 fixture로 검증하며 운영 DB에는 쓰지 않았습니다.
- 공식 references: [KIS same-day stock minute example](https://github.com/koreainvestment/open-trading-api/blob/main/examples_llm/domestic_stock/inquire_time_itemchartprice/inquire_time_itemchartprice.py), [KIS dated daily-minute example](https://github.com/koreainvestment/open-trading-api/blob/main/examples_llm/domestic_stock/inquire_time_dailychartprice/inquire_time_dailychartprice.py), [KIS API Portal](https://apiportal.koreainvestment.com/apiservice-category). API Portal은 이번 점검에서 동적 페이지 내용을 읽지 못했습니다. 당일 행/거래량 필터는 공식 예제에 적힌 제한을 보수적으로 반영했으며, 실제 응답을 받았다는 뜻이 아닙니다.

## 격리된 실데이터 읽기 증명

로컬 승인 KIS archive를 SQLite `mode=ro&immutable=1`로 열고 무결성·manifest 읽기 개수를 대조한 다음, 원본 바를 임시 archive-lane MI DB에 복사해 `GET /v1/indicators` Handler route까지 한 번 읽었습니다. 원본 파일의 전후 SHA-256이 같습니다. 이 proof는 실제 TCP 서버나 Stage 데이터가 아니라 실제 저장 KIS bar를 복사한 격리 reader 경로입니다. archive는 과거 날짜만 포함하므로 실제 KIS 당일 완료 attestation을 검증한 증거가 아닙니다.

재현 시 OCI `KR.010060`은 120개 세션(`2026-03-19`–`2026-09-10`), KOSPI와 KOSDAQ은 각각 120개 세션입니다. 16개 point × 120 = 1,920개 point 슬롯(지표 16종과 null 준비구간 포함), null 539개, 준비된 1,381개를 확인했습니다. OCI MA120은 마지막 날짜에서만 준비됩니다. 값·원시 바·개인 경로는 보고하지 않습니다. 세 지수/종목의 범위가 더 긴 과거 이력이나 121세션을 대신하지 않으므로, 부족한 준비구간은 null입니다.

2026-12-17 단일 Handler readback은 OCI 일봉 120개와 입력 120개를 확인했고, 최신 100일 페이지에서 16개 지표 × 100 = 1,600개 슬롯 중 null 274, 준비 1,326개였습니다. 결과는 200이었고 다음 offset 100을 반환했습니다. 이 readback은 `user_version=1`을 유지하면서 materialization table을 writer transaction에 함께 만든 temp DB이며 원 archive hash는 전후 동일했습니다. 이 100행 페이지의 합계는 전체 120행 슬롯 수와 다릅니다.

## WS0013 화면 인계

- 읽을 경로는 `GET /v1/indicators`입니다. 요청에 `entity/source/provider/origin/priceBasis/asOf/from/to/limit/offset`을 고정하고, 화면이 사용자가 고른 MA 기간을 전달할 때만 `maPeriods`를 보냅니다.
- 가격·거래량은 `raw`와 원천 metadata, 지표는 `points[name]`에서 읽습니다. `value=null`과 `ready/readiness`를 보존합니다. cutoff 당일 미인증 데이터가 빠진 경우 다른 source/basis를 대체하지 않습니다.
- `d`는 원천 바 날짜, 각 지표의 `t`는 계산에 사용된 마지막 수집 시각, `available_at`은 실제 조회 가능 시각, `plot_source_date`는 원천 기준 날짜, `plot_date`는 별도 달력으로 확인된 표시 날짜입니다. 현재 선행 구름은 `plot_date=null`일 수 있습니다.
- `barFinality`는 cutoff 당일 bar에만 `source_attested_final`과 원천 reference/field/value, 응답 revision, 달력 close 및 capture/available 시각을 제공합니다. 과거 bar는 null입니다. UI가 “완료”로 재분류하지 않습니다.
- 데이터 가용성의 실제 preview는 120개 KIS 세션만 확인했습니다. 실제 화면·TCP 소비 확인은 별도입니다. live collector가 아직 finality/close 계약을 공급하지 않으므로 현 데이터에서는 cutoff 당일 값이 나타나지 않습니다. screenshot의 MA 기간 선택, KIS 공식 최종성 필드, 향후 거래일을 이용한 선행 구름 그리기 방식은 WS0013 소유자가 확인해야 합니다.
- 기술 채널 음영은 원 범위에서 연기됐고 이 작업에서 추가하지 않았습니다. GUI, Agentic/preopen 규칙, #90 원 브랜치, Stage/Prod에는 변경을 적용하지 않았습니다.

## 회귀 및 로컬 참조

Focused pytest는 fixture 기반 값/seed/warm-up, source·basis·calendar 연속성, as-of 및 미래 revision 불변성, 중복 import, 읽기 전용 연결, cutoff 전/후, 늦은 공개, 실제 calendar의 특별 조기종료, calendar close 불일치·누락, payload revision 불일치, provisional/uncertified/partial, 과거 날짜, MA61/121을 확인합니다. collector 회귀는 same-day endpoint cutoff, 첫 row 재사용 거래량 제외, 날짜 불일치·미래 분 제외, dated endpoint의 명시적 허봉 제외, 3-session daily overlap, revision append, 중복 재수집 및 candle/materialization 동시 rollback을 확인합니다. materialization 회귀는 기본 watermark cache hit, custom MA fallback, v1 reader/writer와 동일 user_version의 optional table 호환, immutable row, 과거 as-of cache 보존을 확인합니다. `/v1/indicators` Handler GET/Host route/parser와 저장봉 revision 뒤 재조회를 검증합니다. TCP listener는 이 sandbox에서 `PermissionError(EPERM)`로 bind가 차단될 수 있습니다.

2026-12-17 on-ingest materialization 후속 검증:

- 부모 커밋 `efe7d98f3465a804d7e112c5145d12efbd505f39`는 이 follow-up 시작 시 정확한 HEAD였고, 요청자가 보고한 기존 근거는 변경 전 21개 targeted test와 실제 loopback 1회입니다. 이번 follow-up에서는 그 검증을 다시 실행하지 않았습니다.
- 시스템 Python과 기존 격리 venv에 pytest 모듈이 없어 current follow-up diff의 pytest 회귀는 실행하지 못했습니다. 전역 설치는 하지 않았습니다. 요청자가 보고한 이전 후보의 24개 focused tests는 이 호환성 수정 전 결과라 이번 통과 수에 합치지 않습니다.
- 허용된 임시 디렉터리에서 #93 HEAD의 실제 v1 reader/writer를 추출해 현 `collect_once`로 만든 동일 archive를 열고 회귀했습니다. `user_version=1`; 처음에 390 canonical rows와 387 derived rows가 저장됐습니다. 두 번째 동일 ingest는 candle 0행·materialization 0행 추가였습니다. cutoff 당일 provisional bar는 입력/지표에서 제외됐습니다. 구 reader는 기존 row를 읽고 구 writer는 OHLCV revision을 기록했으며 현 reader가 새 원시값과 새 MA를 계산했습니다. 이어 현 collector writer가 같은 DB를 다시 materialize했습니다. 별도 새 archive의 첫 candle write 실패에서는 canonical rows 0, cache table 없음, `user_version=1`로 schema·bars가 함께 rollback됐습니다.
- OCI readback은 임시 archive-lane SQLite에서 실제 저장 KIS OCI bar **120개**(`2026-03-19`–`2026-09-10`)를 이용해 cache **120행**을 만들고 `GET /v1/indicators` Handler 경로를 한 번 읽었습니다. 응답 200, 입력 120 bar, 페이지 100 bar, 16지표 × 100 = **1,600 슬롯** 중 null 274, ready 1,326, 다음 offset 100입니다. MACD/RSI 재계산을 강제로 막아 cache hit를 확인했습니다. `user_version=1`이 유지되고 원 archive SHA-256은 전후 동일합니다. 이번 후속에서 실제 TCP loopback은 다시 실행하지 않았습니다.
- `py_compile` 및 `git diff --check`를 통과했습니다. 외부 KIS endpoint·당일 완료 attestation, credentials, 실제 주문, 운영 DB, Stage/Prod는 호출하거나 수정하지 않았습니다. current-day finality upstream 계약은 여전히 미확인입니다.

2026-12-17 KIS minute follow-up: external endpoint calls remained disabled. The official example documents the same-day output quirk and the separate dated-history endpoint; fixture tests cover their routing and rejection filters. `FID_FAKE_TICK_INCU_YN=N` is explicit but the enum could not be verified from the dynamic API Portal, so production compatibility remains unproven.

DB-FIX 참조 branch `693cedd`는 별도 scope이며 여기서 합치지 않습니다. 현 로컬 DB-FIX worktree의 API row 확장(`session`, `captured`, `available`)과 비교했을 때 `barFinality`는 추가 응답 필드입니다. 소비자는 알 수 없는 응답 필드를 무시해야 합니다. DB-FIX 코드와 GUI 파일은 이 변경에 포함하지 않습니다.
