export const STRATEGIES = [
  {id: 'dipReversal', name: '하락 후 RSI 반등', detail: '기존 신호: 3분 하락폭과 RSI 상한을 함께 확인합니다.'},
  {id: 'openingRangeBreakout', name: '30분 시초 범위 돌파', detail: '첫 30분 고점을 넘고 20분 EMA 위에서 마감합니다.'},
  {id: 'priorFiveDayBreakout', name: '직전 5일 고가 돌파', detail: '완료된 이전 5거래일의 최고가를 처음 돌파합니다.'},
  {id: 'trendPullbackReclaim', name: '상승 추세 눌림 회복', detail: '이전 일봉 추세가 상승이고, 장중 20분 EMA를 다시 회복합니다.'},
  {id: 'connorsRsi2', name: '코너스 RSI(2) 눌림', detail: '15분봉 종가가 200봉 평균 위이고 RSI(2)가 10 미만일 때 진입, 5봉 평균 위에서 청산합니다.'},
  {id: 'donchianBreakout', name: '돈치안 채널 돌파', detail: '완성된 15분봉 종가가 직전 20봉 고점을 넘으면 진입, 직전 10봉 저점을 밑돌면 청산합니다.'},
  {id: 'crabelNr7', name: '크레이블 NR7 돌파', detail: '전일 연속매매장 가격 범위가 직전 7일 중 최소일 때 전일 고가 돌파로 진입하고 전일 저가 이탈로 청산합니다.'},
  {id: 'volumeBreakout', name: '거래량 동반 시초 범위 돌파', detail: '시초 범위 돌파에 같은 분 시각대 평균 대비 거래량 1.5배를 요구합니다.'},
];

export const STRATEGY_IDS = new Set(STRATEGIES.map(({id}) => id));
