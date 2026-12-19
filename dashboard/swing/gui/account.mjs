const display = (n, unit = '') => Number.isFinite(n)
  ? n.toLocaleString('ko-KR',{maximumFractionDigits:2}) + unit : '미확인';
const when = row => row.date + ' ' + (row.time ? row.time.replace(/(..)(..)(..)/,'$1:$2:$3') : '일별 마감');
const weight = p => display(p?.weight,'%');

export function accountPanel(data, {add,panel,button}) {
  const paper = data.view === 'paper-policy';
  const box = panel((paper ? '모의투자' : '실전투자') + ' · 한투 Mock 계좌');
  add(box,'p','저장된 모의 실행 기준입니다. 실계좌 조회와 실제 주문은 꺼져 있습니다.');
  const read = button(box,'Mock 잔고·체결 조회',async () => {
    read.disabled = true;
    output.textContent = '모의 원장을 대조하고 있습니다.';
    try {
      const query = new URLSearchParams({ticker:data.ticker});
      if (data.selected) query.set('run',data.selected);
      const res = await fetch('/api/gui/v1/' + (paper ? 'paper' : 'kis') + '-account?' + query,{
        method:'POST', headers:{'x-prism-account':'read'}, redirect:'error', cache:'no-store',
      });
      const {mode,brokerOrdersSent,rows,executions,openOrders,run} = await res.json();
      if (!res.ok || mode !== 'mock' || brokerOrdersSent !== 0 || !rows?.length) {
        output.textContent = res.status === 404 ? '저장된 Mock 실행이 없습니다. 모의투자에서 먼저 실행을 저장하십시오.'
          : res.status === 403 ? '로컬 주소에서 직접 열어 주십시오.' : 'Mock 잔고를 확인할 수 없습니다.';
        return;
      }
      const [now] = rows;
      output.replaceChildren();
      add(output,'h3',now.ticker + ' · ' + when(now) + ' KST · 실행 ' + run.slice(0,8));
      add(output,'p','예수금 ' + display(now.cash,'원') + ' · 주문 가능 현금 ' + display(now.available,'원')
        + ' · 총평가 ' + display(now.equity,'원'));
      function table(parent, columns, values) {
        const grid = add(add(parent,'div',null,'oci-bars'),'table');
        const head = add(add(grid,'thead'),'tr');
        for (const label of columns) add(head,'th',label);
        const body = add(grid,'tbody');
        for (const row of values) {
          const tr = add(body,'tr');
          for (const value of row) add(tr,'td',value);
        }
      }
      if (!now.positions.length) add(output,'p','모의 계좌에 보유한 국내주식이 없습니다.');
      else table(output,['종목','보유(주)','비중','매도 가능(주)','평단(원)','현재가(원)','평가액(원)','평가손익(원)','수익률'],
        now.positions.map(p => [p.code,display(p.shares),weight(p),display(p.sellable),
          display(p.avg),display(p.price),display(p.value),display(p.pnl),display(p.rate,'%')]));
      add(output,'h3','Mock 체결 ' + executions.fills.length + '건 · 미체결 ' + openOrders.orders.length + '건');
      if (executions.fills.length) table(output,['체결 시각(KST)','구분','수량(주)','단가(원)','수수료(원)','세금(원)'],
        executions.fills.slice(-100).reverse().map(f => [when(f),f.side === 'buy' ? '매수' : '매도',
          display(f.shares),display(f.price),display(f.fee),display(f.tax)]));
      add(output,'h3','체결 직후·일별 보유 이력 · 최근 100건');
      table(output,['기준 시각(KST)','수량(주)','비중','평가액(원)','예수금(원)','총평가(원)'],rows.map(row => {
        const p = row.positions[0];
        return [when(row),display(p?.shares ?? 0),p ? weight(p) : row.equity > 0 ? '0%' : '미확인',
          display(p?.value ?? 0),display(row.cash),display(row.equity)];
      }));
    } catch { output.textContent = '잔고를 표시할 수 없습니다. 연결을 확인하십시오.'; }
    finally { read.disabled = false; }
  });
  const output = add(box,'div');
}
