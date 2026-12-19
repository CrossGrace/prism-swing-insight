const display = (n, unit = '') => Number.isFinite(n)
  ? n.toLocaleString('ko-KR',{maximumFractionDigits:2}) + unit : '미확인';
const when = iso => new Date(iso).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',hour12:false});
const weight = p => display(p?.weight,'%');

export function accountPanel(data, {add,panel,button}) {
  const box = panel('한국투자증권 · 국내주식');
  add(box,'p','조회할 때마다 이 PC에 잔고를 기록합니다. 보유 비중은 계좌 총평가액 기준입니다.');
  const read = button(box,'잔고 조회 및 기록',async () => {
    read.disabled = true;
    output.textContent = '한투에서 잔고를 조회하고 있습니다.';
    try {
      const res = await fetch('/api/gui/v1/kis-account?ticker=' + encodeURIComponent(data.ticker),{
        method:'POST', headers:{'x-prism-account':'read'}, redirect:'error', cache:'no-store',
      });
      const {fresh,rows,state} = await res.json();
      if (!res.ok || !rows?.length) {
        output.textContent = state === 'disabled' ? '실계좌 조회 설정이 필요합니다.'
          : res.status === 403 ? '로컬 주소에서 직접 열어 주십시오.'
          : state === 'storage' ? '기록을 저장하지 못했습니다.' : '잔고 미확인 · 연결 상태와 접근 토큰을 확인하십시오.';
        return;
      }
      const [now] = rows;
      output.replaceChildren();
      add(output,'h3',(fresh ? '조회 완료' : '조회 실패 · 마지막 저장 잔고') + ' · ' + when(now.captured) + ' KST');
      add(output,'p','예수금 ' + display(now.cash,'원') + ' · 익일 정산 ' + display(now.nextSettlement,'원')
        + ' · 가수도 정산 ' + display(now.provisional,'원')
        + ' · 총평가 ' + display(now.equity,'원'));
      add(output,'p',now.ticker + ' 시장가 기준 주문 가능 현금 ' + display(now.available,'원'));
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
      if (!now.positions.length) add(output,'p','조회 시점에 보유한 국내주식이 없습니다.');
      else table(output,['종목','보유(주)','비중','매도 가능(주)','평단(원)','현재가(원)','평가액(원)','평가손익(원)','수익률'],
        now.positions.map(p => [p.name+' '+p.code,display(p.shares),weight(p),display(p.sellable),
          display(p.avg),display(p.price),display(p.value),display(p.pnl),display(p.rate,'%')]));
      const paper = data.close?.shares;
      if (data.view === 'live-policy' && fresh && Number.isSafeInteger(paper) && paper >= 0) {
        const pos = now.positions.find(p => p.code === data.ticker);
        const actual = pos?.shares ?? 0;
        const {date,stockValue,equity} = data.close;
        const pct = equity > 0 && Number.isFinite(stockValue) ? 100 * stockValue / equity : null;
        const held = pos ? pos.weight : now.equity > 0 ? 0 : null;
        add(output,'p',data.ticker + ' · 실계좌 ' + actual + '주 (' + display(held,'%') +
          ') · 모의 장 마감(' + date + ') ' + paper + '주 (' + display(pct,'%') +
          ') · 차이(실제 − 모의) ' + (actual-paper) + '주 · ' +
          display(held !== null && pct !== null ? held - pct : null,'%p'));
      }
      add(output,'h3','보유 이력 · 최근 100회');
      const select = add(output,'select');
      select.setAttribute('aria-label','보유 이력 종목');
      const names = new Map(rows.flatMap(row => row.positions.map(p => [p.code,p.name])));
      if (!names.has(data.ticker)) names.set(data.ticker,'선택 종목');
      for (const [code,name] of names) add(select,'option',name+' '+code).value = code;
      select.value = data.ticker;
      const log = add(output,'div');
      select.onchange = () => {
        log.replaceChildren();
        table(log,['조회 시각(KST)','수량(주)','비중','평가액(원)','예수금(원)','총평가(원)'],rows.map(row => {
          const p = row.positions.find(item => item.code === select.value);
          return [when(row.captured),display(p ? p.shares : 0),p ? weight(p) : row.equity > 0 ? '0%' : '미확인',
            display(p ? p.value : 0),display(row.cash),display(row.equity)];
        }));
      };
      select.onchange();
    } catch { output.textContent = '잔고를 표시할 수 없습니다. 연결을 확인하십시오.'; }
    finally { read.disabled = false; }
  });
  const output = add(box,'div');
}
