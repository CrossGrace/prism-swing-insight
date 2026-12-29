// 정책 비교 리포트의 글입니다. 계산한 숫자는 여기에 적지 않고 report-data.mjs의 값(d)에서 가져옵니다.
// 글을 고칠 때는 기준일(asOf)도 함께 고칩니다. 두 종목 묶음 어느 쪽을 골라도 참인 말만 적습니다.
const n1=n=>n.toLocaleString('ko-KR',{maximumFractionDigits:1}), sign=n=>(n>0?'+':'')+n1(n)+'%', share=n=>Math.round(n)+'%';

export const asOf='2026-12-27';
export const headline='돈을 벌어 준다고 증명된 방식은 아직 없습니다. 지금까지 찾은 것은 덜 잃는 방법입니다.';
export const summary=d=>'1년 안에 계좌의 10%를 잃고 멈출 확률은 R5가 '+share(d.R5.hit)+', R7이 '+share(d.R7.hit)+'입니다. 주식에 들어가 있는 돈은 비슷합니다. 보통의 1년은 네 방식 모두 작은 손실입니다.';

// 카드와 표에 나오는 네 방식. 첫 매수부터 단계마다 넣는 돈(계좌의 %)은 report-data.mjs의 ladder.money입니다.
// 실전 상태는 여기에 적지 않습니다. 아래 standing()이 승인과 실행 기록에서 정합니다. used: 이미 실전에 쓴 방식
export const policies=[
  {id:'R5',name:'R5',used:true,how:'내려갈 때마다 여섯 번 나누어 사고, 열째 거래일 마감에 팝니다.',
    pros:[d=>'거래 두 번에 한 번은 이익으로 끝납니다(승률 '+share(d.R5.trades.win)+').',()=>'열흘이면 반드시 팔아 돈이 오래 묶이지 않습니다.',()=>'실제 계좌로 돌려 본 방식입니다.'],
    cons:[d=>'10%를 잃고 멈출 확률이 '+share(d.R5.hit)+'로 가장 높습니다.',()=>'여섯째까지 사면 바로 모두 팝니다. 돈이 가장 많이 들어간 때에 손실이 정해집니다.',()=>'크게 오르는 종목도 열흘이면 팝니다.'],now:'다시 승인하시면 이 방식으로 돌아갑니다'},
  {id:'R5_60',name:'R5 · 돈 60%',state:'R5와 같은 규칙',how:'R5와 똑같이 사고팔되 돈의 60%만 씁니다.',
    pros:[d=>'멈출 확률이 '+share(d.R5_60.hit)+'로 줄어듭니다.',()=>'규칙을 바꾸지 않아 가장 간단합니다.',()=>'남는 40%는 이자를 받는 곳에 둘 수 있습니다.'],
    cons:[d=>'이익인 해에도 '+sign(d.R5_60.avgWin)+'로 가장 적게 법니다.',()=>'R5의 약점은 그대로이고 크기만 작아집니다.'],now:'돈만 줄이면 됩니다'},
  {id:'R6',name:'R6',how:'주가가 200일 평균 위일 때만 다섯 번 나누어 삽니다. 여섯째 가격에 닿으면 모두 팝니다.',
    pros:[d=>'멈출 확률이 '+share(d.R6.hit)+'로 가장 낮습니다.',()=>'하락장에서는 사지 않고 쉽니다.'],
    cons:[d=>'오래 기다립니다. 열 번에 한 번은 첫 매수까지 '+d.R6.wait.p90+'거래일이 넘게 걸립니다.',d=>'1년 내내 한 번도 사지 못한 계좌가 '+share(d.R6.flat)+'입니다.',()=>'12월 24일에 세 관심종목이 모두 200일 평균 아래라 당분간 사지 않습니다.'],now:'당분간 사지 않습니다'},
  {id:'R7',name:'R7',how:'첫 매수에 많이(14%), 그 뒤에는 조금씩(3%) 삽니다. 열째 거래일부터 이익이면 마흔째까지 들고, 아니면 팝니다.',
    pros:[d=>'R5와 비슷한 돈을 굴리면서 멈출 확률이 '+share(d.R7.hit)+'입니다.',d=>'크게 오를 때 따라갑니다. 이긴 거래는 평균 '+sign(d.R7.trades.avgWin)+'(R5는 '+sign(d.R5.trades.avgWin)+')입니다.',d=>'이익으로 끝난 해가 '+share(d.R7.win)+'로 가장 많습니다.'],
    cons:[d=>'거래 네 번에 세 번은 작은 손실로 끝납니다(승률 '+share(d.R7.trades.win)+'). 첫 이익을 보기까지 몇 달이 걸리는 것이 보통입니다.',d=>'보통의 1년은 여전히 작은 손실('+sign(d.R7.median)+')입니다.',(d,run)=>run?.ran.includes('R7')?'실제 계좌로 돌린 기록이 아직 짧습니다.':'실제 계좌로는 아직 돌려 보지 않았습니다.'],now:'승인하시면 시작합니다'},
];

// run은 model.mjs의 livePolicy() 답입니다. undefined: 읽는 중, null: 읽지 못함
export function standing(policy,run) {
  if(policy.state) return policy;
  if(!run) return {state:run===null?'상태 미확인':'상태 확인 중',now:null};
  const used=policy.used || run.ran.includes(policy.id);
  if(!used && !run.sure) return {state:run.next===policy.id?'승인됨':'상태 미확인',now:null};
  if(run.next!==policy.id) return used?{state:'앞서 실전에 쓴 방식',now:policies[0].now}:{state:'준비됨 · 승인 전',now:policy.now};
  return used?{state:'지금 실전',now:'지금 이 방식입니다'}:{state:'승인됨 · 첫 매매 전',now:startsOn(run)+'부터 이 방식으로 매매합니다'};
}
const startsOn=run=>run.startsToday?'오늘':run.startsToday===null?'가장 가까운 거래일':'다음 거래일';

// 그래프에만 나오는 R7의 바뀐 모습들
export const variants={R7_20:'R7 · 20%·4%',R7_30:'R7 · 30%·5%',R7_10D:'R7 · 열흘 기다리면 한 단계 사기',R7_MA:'R7 · 200일 평균 위에서만'};

// 비교표의 줄. better: 어느 쪽이 나은지. text가 있으면 순위를 매기지 않습니다.
export const measures=[
  {name:'10%를 잃고 멈출 확률',note:'1년 안에 계좌가 10% 줄어 자동으로 모두 팔고 멈추는 경우',value:s=>s.hit,show:share,better:'low'},
  {name:'보통의 1년',note:'1년 결과를 줄 세웠을 때 한가운데',value:s=>s.median,show:sign,better:'high'},
  {name:'이익으로 끝난 해',note:'100번 가운데',value:s=>s.win,show:share,better:'high'},
  {name:'크게 번 해',note:'1년에 20% 넘게 번 경우',value:s=>s.over20,show:n=>n1(n)+'%',better:'high'},
  {name:'가장 깊은 하락',note:'멈추지 않고 5년 반을 이어 갔을 때의 보통 계좌',value:s=>s.fall,show:n=>'-'+share(n),better:'low'},
  {name:'첫 매수까지 기다림',note:'열 번에 아홉 번은 이 안에 삽니다',value:s=>s.wait.p90,show:n=>n+'거래일',better:'low'},
  {name:'주식에 들어간 돈',note:'평균으로 계좌의 몇 %가 주식인가',text:s=>n1(s.money)+'%'},
  {name:'이긴 거래 / 진 거래',note:'거래 한 건의 평균',text:s=>sign(s.trades.avgWin)+' / '+sign(s.trades.avgLoss)},
];

// 위험을 AI의 매수 간격까지 넣어 잰 네 가지. 숫자는 report-data.mjs의 choices에 있습니다. 어느 방식이 승인되어 있어도 참인 말만 적습니다.
export const choices=[
  {id:'R5',name:'R5',phrase:'R5에 돈을 모두 쓰는 것',todo:'R5를 승인합니다. 돈은 그대로 둡니다.',command:'prism-swing live approve r5'},
  {id:'R5_50',name:'R5 · 절반',phrase:'R5에 절반만 쓰는 것',todo:'R5를 “계좌의 50%”로 승인합니다. 또는 R5를 승인하고 돈의 절반을 다른 계좌로 옮깁니다.',command:'prism-swing live approve r5 50'},
  {id:'R7',name:'R7',phrase:'R7에 돈을 모두 쓰는 것',todo:'R7을 승인합니다. 돈은 그대로 둡니다.',command:'prism-swing live approve r7'},
  {id:'R7_75',name:'R7 · 4분의 3',phrase:'R7에 4분의 3만 쓰는 것',todo:'R7을 “계좌의 75%”로 승인합니다. 또는 R7을 승인하고 돈의 4분의 1을 다른 계좌로 옮깁니다.',command:'prism-swing live approve r7 75'},
];

// 고르실 수 있는 방식. 1년 평균으로 앞선 것이 맨 앞입니다. then: 앞의 승인이 끝난 뒤 한 번 더 입력할 명령
export const picks=[
  {id:'R6_50',name:'R6 · 절반',todo:'R6을 “계좌의 50%”로 승인합니다. 주가가 200일 평균 위로 올라오기 전에는 사지 않습니다.',command:'prism-swing live approve r6 50'},
  {id:'R6_TWO',name:'R6 · 두 종목',todo:'OCI홀딩스를 “계좌의 50%”로 승인한 뒤 에스엘도 50%로 승인합니다. 종목마다 200일 평균 위로 올라오기 전에는 사지 않습니다.',
    command:'prism-swing live approve r6 50',then:'prism-swing live approve r6 50 에스엘'},
  {id:'R7_TWO',name:'R7 · 두 종목',todo:'OCI홀딩스를 “계좌의 50%”로 승인한 뒤 에스엘도 50%로 승인합니다. 200일 평균을 보지 않으므로 가격이 내려오면 바로 삽니다.',
    command:'prism-swing live approve r7 50',then:'prism-swing live approve r7 50 에스엘'},
  ...choices,
];

// 1년 평균으로 견준 표. 숫자는 exam-data.mjs의 sizes(실제 크기로 치른 시험)에 있습니다. 한 표에 넷까지 들어갑니다.
export const scored=[['R6_50','R6',50],['R5','R5',100],['R5_50','R5',50],['R7_75','R7',75]];
export const scoreMeasures=[
  {name:'1년 평균',note:'모든 계좌의 1년 결과를 더해 나눈 값입니다. 기대수익입니다',value:row=>row.mean,show:sign,better:'high'},
  {name:'10%를 잃고 멈출 확률',note:'1년 안에 계좌가 10% 줄어 자동으로 모두 팔고 멈추는 경우',value:row=>row.hit,show:n=>n1(n)+'%',better:'low'},
  {name:'돈을 번 해',note:'100번 가운데',value:row=>row.yearWin,show:share,better:'high'},
  {name:'번 해의 평균',note:'돈을 번 해만 모아 낸 평균',value:row=>row.yearUp,show:sign,better:'high'},
  {name:'잃은 해의 평균',note:'돈을 잃은 해만 모아 낸 평균',value:row=>row.yearDown,show:sign,better:'high'},
  {name:'1년 내내 못 산 계좌',note:'100개 가운데',value:row=>row.never,show:share,better:'low'},
];

// 규칙은 tools/r5_session.py, tools/swing_live_r6.py, tools/swing_live_r7.py에 있습니다. 시험이 이 문장과 견줍니다.
export const choiceMoney=([low,high])=>'R5에 들어가는 돈은 AI가 날마다 정합니다. 규칙은 쓰기로 정하신 돈의 40~100%이고 12월 24일에는 55%였습니다. 앞서 받아 둔 AI의 답으로는 열 번에 여덟 번이 '+low+'~'+high+'%였습니다. R6은 AI가 정한 여섯 단계 가운데 다섯째까지만 삽니다. R7은 늘 26%까지만 씁니다.';

// 매수 간격의 세 가지. choices에 있는 값의 순서와 같습니다. wait: 첫 매수까지 보통 걸린 거래일
export const choiceSteps=[
  {name:'계산식 간격',note:wait=>'하루에 움직이는 폭으로 계산합니다. 첫 매수까지 보통 '+wait+'거래일이었습니다'},
  {name:'AI가 12월 24일에 정한 간격',note:wait=>'첫 매수가 계산식보다 조금 가깝습니다. 첫 매수까지 보통 '+wait+'거래일이었습니다'},
  {name:'날마다 바뀌는 AI의 간격',note:(wait,answers)=>'AI가 앞서 낸 답 '+answers+'개를 날마다 섞어 썼습니다. 첫 매수가 멀어 보통 '+wait+'거래일을 기다렸습니다'},
];

// 값이 여러 경우의 목록인 표의 줄. 가장 낮은 값과 가장 높은 값을 적고, 둘이 같게 읽히면 하나만 적습니다.
const whole=n=>String(Math.sign(n)*Math.round(Math.abs(n))||0), plus=n=>(Math.round(n)>0?'+':'')+whole(n);
const span=(text,unit='')=>cases=>{
  if(!cases?.length || !cases.every(Number.isFinite)) return '미확인';
  const low=text(Math.min(...cases)), high=text(Math.max(...cases));
  return (low===high?low:low+'~'+high)+unit;
};
export const days=span(whole);
export const choiceMeasures=[
  {name:'10%를 잃고 멈출 확률',note:'1년 안에 계좌가 10% 줄어 자동으로 모두 팔고 멈추는 경우',value:row=>row.hit,show:span(whole,'%'),better:'low'},
  {name:'보통의 1년',note:'1년 결과를 줄 세웠을 때 한가운데',value:row=>row.year,show:span(plus,'%'),better:'high'},
  {name:'이익으로 끝난 해',note:'100번 가운데',value:row=>row.wins,show:span(whole,'%'),better:'high'},
  {name:'이익으로 끝난 해의 평균',note:'이익으로 끝난 해만 모아 낸 평균',value:row=>row.good,show:span(plus,'%'),better:'high'},
  {name:'첫 이익까지 걸린 거래일',note:'절반의 계좌가 이 안에 첫 이익을 손에 쥐었습니다',value:row=>row.win,show:days,better:'low'},
  {name:'1년 내내 이익이 없던 계좌',note:'100개 가운데',value:row=>row.never,show:span(whole,'%'),better:'low'},
  {name:'잇단 손실',note:'1년에 가장 길게 이어진 손실입니다. 열 계좌 가운데 아홉은 이 안에 그쳤습니다',value:row=>row.lost,show:span(whole,'번'),better:'low'},
];

// 연구 기록의 주제마다 지금까지의 답. 건수는 연구 기록에서 셉니다.
export const answers=[
  {topic:'계좌 운용',question:'돈을 얼마나, 어떻게 나누어 넣을까?',state:'쓸 답을 찾음',answer:'가장 큰 차이를 만든 곳입니다. 처음에 많이 사기, 이긴 거래만 오래 들기, 세 종목에 나누기는 같은 돈으로 덜 잃었습니다. 앞의 둘을 모은 것이 R7입니다. 정해진 크기에서는 어느 종목 묶음과 시기에서도 R7이 R5보다 덜 위험했습니다. 위험을 똑같이 맞추면 큰 회사와 중간 회사에서는 R7이 나았고, 작은 회사와 OCI홀딩스처럼 1년 내내 크게 흔들려 온 종목에서는 차이가 뚜렷하지 않았습니다. 규칙을 고를 때 쓰지 않은 2008~2019년에서도 R7이 1년에 1.15%포인트 덜 잃었고 이 차이는 확인됐습니다. 그 가운데 0.73%포인트는 덜 사고팔아 아낀 비용입니다. 크기는 종목의 흔들림에 맞춰야 합니다. 1년 내내 크게 흔들린 종목은 훨씬 더 위험했습니다. 시작을 미루거나, 10%를 잃고 멈춘 뒤 쉬거나 종목을 바꾸는 것은 뚜렷한 도움이 되지 않았습니다. 남는 돈에 이자를 받으면 보통의 1년이 1~2%포인트 올라갑니다. 매매하는 PC가 가끔 하루 꺼지는 것은 1년 결과를 뚜렷이 바꾸지 않았습니다.'},
  {topic:'매수 간격',question:'얼마나 내렸을 때 살까?',state:'더 나은 답 없음',answer:'간격을 좁히고 넓히고 아침마다 다시 정해도 결과가 거의 같았습니다. 첫 매수를 앞당기는 방법들은 오히려 나빴습니다. 열 거래일을 기다려도 못 사면 종가에 한 단계만 사는 규칙도 기다림은 줄였지만 더 위험했습니다. AI가 내는 간격은 날마다 크게 달랐습니다. 첫 매수를 멀리 잡으면 덜 위험했지만, 덜 자주 샀기 때문으로 보이며 더 버는 자리라는 증거는 없습니다.'},
  {topic:'매수 기준',question:'추세선, 이동평균, 일목 구름에서 사면 나을까?',state:'더 나은 답 없음',answer:'차트의 선, 미국 업종, 공시, 하루 안의 짧은 매매까지 가장 많이 시험했습니다. 같은 돈의 지금 방식보다 뚜렷이 나은 자리는 없었습니다. 선에 닿을 때 한 단계 앞당겨 사면 기다림은 짧아지지만 더 벌지는 못했습니다. R7을 200일 평균 위에서만 사면 같은 위험에서 조금 나아 보였지만, 2008~2019년에서도 확인되지 않았습니다. 모의투자로 R7과 나란히 기록하고 있습니다. 일목 구름의 위쪽 선을 여러 번 못 뚫으면 다시 떨어진다는 것도 확인되지 않았습니다.'},
  {topic:'손절·매도',question:'언제 팔까?',state:'일부 답을 찾음',answer:'이긴 거래만 오래 드는 것과 마감 동시호가에 파는 것은 도움이 됩니다. 다만 마흔째가 아니라 여든째 거래일까지 들면 작은 회사에서는 오히려 나빴고, 2008~2019년에는 나아 보였지만 우연과 가릴 수 없었습니다. 손절 뒤 쉬기와 한 단계씩 팔고 다시 사기는 도움이 되지 않았습니다. 이긴 거래가 고점에서 내려올 때 파는 규칙 일곱 가지도 모두 탈락했습니다. 가격이 예상 범위를 크게 벗어난 날에 팔거나 새 매수를 멈추는 여덟 가지도 돈을 그만큼 줄여 넣은 것보다 낫지 않았습니다. 열째 날에 이익이던 거래의 절반이 본전 근처에서 끝나는 것은 R7의 보통 모습입니다.'},
  {topic:'가격 범위',question:'다음 거래일에 어디까지 움직일지 말할 수 있을까?',state:'일부 답을 찾음',answer:'큰 회사 300종목을 모두 합치면, 정해 둔 매수 가격에 다음 거래일이나 닷새 안에 닿을 확률은 말한 것과 실제가 거의 같았습니다. 중간 회사에서는 기준을 통과하지 못했고, 종목의 흔들림에 따라 나누면 어긋났습니다. 앞으로의 가격 범위를 부채꼴로 그리는 방법 세 가지는 탈락했습니다. 오를지 내릴지를 맞히는 방법이 아니며, 주문에는 쓰지 않습니다.'},
  {topic:'시장 국면',question:'시장이 좋을 때만 들어가면?',state:'더 나은 답 없음',answer:'환율, 공포지수, 나스닥, 미국 금리로 들어갈 때를 정하는 방법은 통하지 않았습니다. 오르는 종목이 얼마나 많은지를 보고 시장이 좋을 때만 사는 방법 다섯 가지도 모두 탈락했습니다.'},
  {topic:'종목 고르기',question:'오를 종목을 미리 고를 수 있을까?',state:'더 나은 답 없음',answer:'강한 업종, 좋은 실적, 큰 회사, 외국인·기관·연기금이 많이 산 종목을 골라도 뚜렷이 낫지 않았습니다. 임원이 자기 회사 주식을 산 종목도 확인되지 않았습니다. 유상증자를 공시한 종목은 덜 올랐으므로 새로 살 때 확인할 만합니다. 종목 대신 지수 ETF를 나눠 사고팔아도 그 ETF를 그냥 들고 있는 것보다 낫지 않았고, 지수가 내린 해에 덜 잃지도 않았습니다.'},
  {topic:'AI 판단',question:'AI가 계산식보다 잘 정할까?',state:'확인하는 중',answer:'아직 더 낫다는 증거가 없습니다. 과거 자료로는 AI가 날짜를 알아보아 공정하게 잴 수 없어, 앞으로의 가격으로 재고 있습니다.'},
  {topic:'검증 방법',question:'좋아 보이는 결과를 믿어도 될까?',state:'방법을 정함',answer:'처음 보는 종목과 처음 보는 해에서 다시 재고, 별도의 계산기로 한 번 더 셉니다. 좋아 보이던 결과가 이 과정에서 대부분 사라졌습니다.'},
];

// 무엇을 승인하셨는지에 따라 달라지는 줄. 상태를 읽지 못하면 지금 쓰는 방식을 적지 않습니다.
function choose(run) {
  if(run?.next==='R7') return {state:'진행 중',name:'R7 실전 기록 쌓기',
    text:(run.ran.includes('R7')?'승인하신 뒤로 실제 돈으로 매매합니다.':'승인하셨습니다. '+startsOn(run)+'부터 실제 돈으로 매매합니다.')+' 먼저 팔리지 않으면 첫 결과는 빨라도 첫 매수 뒤 열째 거래일에 나옵니다.'};
  if(run?.next==='R6') return {state:'진행 중',name:'R6 실전 기록 쌓기',
    text:(run.ran.includes('R6')?'승인하신 뒤로 실제 돈으로 매매합니다.':'승인하셨습니다. '+startsOn(run)+'부터 이 방식으로 매매합니다.')+' 주가가 200일 평균 위로 올라오기 전에는 사지 않습니다.'};
  return {state:run?'결정 대기':run===null?'미확인':'확인 중',name:'다음 정책 정하기',text:'R7로 OCI홀딩스 50%와 에스엘 50%를 매매할 준비가 끝났습니다.'+(run && !run.ran.includes('R7')?' 아직 승인 전입니다.':'')+' R6과 R7은 직접 승인하시면 시작합니다. 거래일 08:10~08:40에 승인하시면 그날부터, 장이 끝난 뒤 15:45부터나 쉬는 날에 승인하시면 다음 거래일부터입니다.'+
    (run?.next?' 승인하지 않으시면 '+(run.next==='R5'?'R5가':'지금 방식('+run.next+')이')+' 그대로 이어집니다.':'')};
}

// run.others: OCI홀딩스 말고 실전으로 승인하신 종목의 이름
function second(run) {
  const names=run?.others??[];
  return names.length?{state:'진행 중',name:'여러 종목을 함께 매매하기',text:'OCI홀딩스와 함께 '+names.join(', ')+'도 승인하셨습니다. 종목마다의 상태는 현황에서 보실 수 있습니다. 누적 손실 한도 -10%는 모든 종목을 합쳐서 셉니다.'}:
    {state:run?'결정 대기':run===null?'미확인':'확인 중',name:'두 종목을 함께 매매하기',text:'OCI홀딩스와 에스엘에 반씩 나누어 매매하는 기능이 준비되었습니다. 종목마다 직접 승인하셔야 시작합니다. 명령은 ‘고르실 수 있는 방식’에 있습니다.'};
}

// 지금 하고 있는 일과 다음에 정할 일. state: 진행 중 / 결정 대기 / 개발 필요
const plans=[
  {state:'진행 중',name:'여러 정책의 모의투자',text:'거래일마다 17:48에 같은 가격으로 나란히 돌립니다. AI가 정한 간격과 계산식 간격을 앞으로의 가격으로 견줍니다. 거래가 30건 쌓이기 전에는 판정하지 않습니다.'},
  choose,
  second,
  {state:'결정 대기',name:'남는 돈에 이자 받게 하기',text:'R7은 가장 많이 샀을 때도 계좌의 74%가 남습니다. 이자를 받는 상품에 두는 방법을 재어 보았습니다. 쓰려면 주문 프로그램을 고치고 새로 승인하셔야 합니다.'},
  {state:'결정 대기',name:'AI의 앞날 예측 시험',text:'준비는 끝났습니다. 시작하면 날마다 AI의 답을 적어 두었다가 실제 가격과 견줍니다.'},
];

export const doing=run=>plans.map(row=>typeof row==='function'?row(run):row);
export const nextChoice=run=>run?doing(run).find(row=>row.state==='결정 대기')?.name??'없음':run===null?'미확인':'확인 중';

export const limits=[
  '과거 가격으로 한 계산이며 앞날의 약속이 아닙니다.',
  '매수 간격은 계산식입니다. 실전에서는 AI가 매일 아침 정합니다. AI의 간격으로 잰 값은 ‘고르실 수 있는 방식’에만 있습니다.',
  '코스피 종목을 무작위로 골라 잰 값이며 OCI홀딩스의 성적이 아닙니다. OCI홀딩스는 평균보다 많이 흔들리므로 ‘많이 흔들리는 종목이면?’의 숫자로 보십시오.',
  '시작한 달 55개는 서로 겹칩니다. 따로 떨어진 해로 치면 대여섯 해뿐입니다.',
  '살 때 0.10%, 팔 때 0.30%의 비용을 뺐습니다. 쓰지 않은 돈의 이자는 ‘남는 돈에 이자를 받으면?’에서만 넣었습니다.',
];
