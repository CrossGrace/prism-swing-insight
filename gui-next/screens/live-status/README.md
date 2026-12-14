# S6 · 실전투자현황 화면 모듈

이 폴더는 화면만 소유합니다. 기존 화면 셸, 공통 계약, 시세 서비스, 봉 데이터 변환기는 수정하지 않습니다. 현재 S6는 주입된 S4 합성 자료만 읽고 주문, 계좌, 잔고, 실시간 시장 API, 저장소 또는 AI 모델에 접근하지 않습니다.

## S10 가져오기와 마운트

```js
import {mountLiveStatus} from './screens/live-status/index.mjs';
import './screens/live-status/live-status.css';

const liveStatus = mountLiveStatus(rootElement, {
  symbols: [
    {symbol: 'SYNTH-KR-001', name: '합성 종목 A', venue: 'SYNTHETIC-KRX', currency: 'KRW'},
  ],
  quoteSource: s4SyntheticQuoteClient,
  loadCandles: async ({symbol, timeframe, signal}) => s4SyntheticCandleClient.load({symbol, timeframe, signal}),
  initialSelection: {symbol: 'SYNTH-KR-001', timeframe: '1d', mode: 'auto'},
  onSelectionChange: selection => routeState.updateLiveStatus(selection),
});
```

`symbols`는 화면이 검색할 수 있는 항목 목록입니다. 테스트와 스테이징에서는 합성 심볼만 넣습니다. 각 종목에는 `symbol`, `name`, `venue`, `currency`가 필요합니다. `quoteSource`는 다음 인터페이스를 만족해야 합니다.

```js
quoteSource.getQuote(symbol)                       // Promise<QuoteSnapshot>
quoteSource.subscribe({symbol, kind}, listener)    // {unsubscribe(): void | Promise<void>}
// kind는 'quote' 또는 'status'
```

호가 스냅샷은 `prism-gui-v1` `QuoteSnapshot`이어야 합니다. 구독 listener의 이벤트는 같은 symbol의 정규화된 `FeedEvent`여야 합니다. S4 provider만 연결하고, 서비스에서 받은 시세 상태·가격·호가·시각을 그대로 보여줍니다. 현재가가 없으면 0으로 바꾸지 않습니다.

`loadCandles`는 같은 `symbol`과 `timeframe`을 가진 S2 호환 봉 series 또는 `null`을 돌려줍니다. 해상도는 `1m`, `1d`, `1w`입니다. `signal`은 종목/해상도 전환 때 취소됩니다. S6는 봉을 합성하거나 가까운 시각으로 옮기지 않습니다. S4가 해당 봉을 제공하지 않으면 빈 상태를 표시합니다.

`createChart`는 테스트 전용 주입점이며 생략하면 `../../chart/index.mjs`의 `createPrismChart`를 사용합니다. `onSelectionChange`도 생략할 수 있습니다.

## 선택 상태와 조작

화면 입력과 출력 선택은 다음 객체입니다.

```js
{symbol: 'SYNTH-KR-001', timeframe: '1m' | '1d' | '1w', mode: 'auto' | 'fixed'}
```

종목 변경은 일봉·자동 모드로 돌아갑니다. 종목을 처음 고르면 일봉으로 시작합니다. `1분`, `일`, `주` 버튼은 해당 해상도를 고정합니다. 확대·축소는 `1주 → 1일 → 1분` 순서로 해상도를 바꾸고 자동 모드로 둡니다. `자동`은 현재 해상도를 유지하면서 자동 모드로 바꿉니다. S10은 `onSelectionChange` 결과로 라우터의 `symbol`, `timeframe`, `mode`만 갱신하고 기존 route의 다른 필드는 보존해야 합니다.

화면은 eventId, 거래, 보유 종목, 계좌 상태를 선택하거나 수정하지 않습니다.

## 해제

화면 전환 또는 셸 해제 전에 `liveStatus.destroy()`를 호출합니다. 이 호출은 quote/status 구독 해제, 진행 중인 봉 요청 취소, 차트 리소스 제거, 화면 이벤트 처리기 제거, 마운트 root 비우기를 수행합니다. 별도 타이머나 브라우저 전역 이벤트는 등록하지 않습니다.

## S10 통합 메모

현재 S4의 `MockQuoteService`는 서버 내부 객체이며 HTTP 경로는 loopback의 읽기 전용 현재가 snapshot GET뿐입니다. 브라우저용 스트림/구독 transport와 연결 종료 알림은 아직 공통 계약에 없습니다. S4에는 분·일·주 OHLC 봉 제공 경로도 없습니다. S1 셸의 화면 mount/unmount hook 역시 이 기준 커밋에는 없습니다. S10은 승인된 합성 S4 서비스에 한정해 quote client, 봉 loader, 화면 수명주기 연결을 제공해야 합니다. 그때까지 이 화면은 의존성을 주입한 합성 fixture 테스트에서만 실행합니다.

S2 차트의 Lightweight Charts 로고와 아래 저작권 표기를 유지해야 합니다.

> TradingView Lightweight Charts™
>
> Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/
