// Initial public filing snapshot. Each document is tied to the issuer and an explicit filing period.
import {createHash} from 'node:crypto';

const filing = '20261116001175';
const dart = id => 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=' + id;
const viewer = (id, doc, part, start, size, type = 'dart4.xsd') =>
  'https://dart.fss.or.kr/report/viewer.do?' + new URLSearchParams({
    rcpNo:id, dcmNo:doc, eleId:part, offset:start, length:size, dtd:type
  });
const section = (...args) => viewer(filing,'11659765',...args);
const check = ok => { if (!ok) throw Error('PUBLIC_FILING_MISMATCH'); };
function figures(body, label, n) {
  const fields = body.split(label)[1]?.trim().split(' ').slice(0,n);
  check(fields?.length===n && fields.every(x=>/^(?:\([\d,]+\)|[\d,]+)$/.test(x)));
  return fields.map(x=>Number(x.replaceAll(',','').replace('(','-').replace(')','')));
}
const won = n => Math.round(n/1e8).toLocaleString('ko-KR')+'억 원';
const ratio = (n,total) => (100*n/total).toFixed(1)+'%';

export async function publicProfile(fetcher=fetch) {
  const sources=[];
  async function get(url,title,date,encoding='utf8') {
    const response=await fetcher(url,{redirect:'error',signal:AbortSignal.timeout(15000)});
    check(response.ok && response.headers.get('content-type')?.startsWith('text/html'));
    const raw=Buffer.from(await response.arrayBuffer());
    check(raw.length>100 && raw.length<1_000_000);
    const html=new TextDecoder(encoding).decode(raw);
    sources.push({url,title,date,sha256:createHash('sha256').update(raw).digest('hex')});
    return html;
  }
  const plain = html => html.replace(/<[^>]+>/g,' ').replace(/&nbsp;/g,' ').replace(/\s+/g,' ');
  const kind=await get('https://kind.krx.co.kr/external/2026/03/05/001198/20260305002793/00636.htm',
    '거래소 발행회사 정보','2026-03-05');
  check(plain(kind).includes('에스엘(주) 회사코드 005850 법인구분 유가증권상장법인'));
  const ir=await get('https://slworld.com/bbs/board.php?bo_table=ir_presentation','에스엘 IR 자료실',null);
  check(ir.includes('2026년 3분기 경영실적'));
  const title=await get(dart(filing),'에스엘 2026년 3분기보고서','2026-11-16');
  check(title.includes("openCorpInfoNew('00125521'") && title.includes('에스엘/분기보고서/2026.11.16')
    && title.includes('11659765'));
  async function part(args,label) {
    const text=plain(await get(section(...args),label,'2026-11-16'));
    check(text.includes(label));
    return text;
  }
  const income=await part([21,272701,26253],'연결 손익계산서');
  const balance=await part([20,239547,33154],'연결 재무상태표');
  const flow=await part([24,382216,56083],'연결 현금흐름표');
  const segments=await part([28,457922,49187],'영업부문 (연결)');
  const risk=await part([14,142945,30076],'위험관리 및 파생거래');
  check(income.includes('3개월 누적 3개월 누적') && income.includes('2026.09.30') &&
    [income,balance,flow].every(x=>x.includes('단위 : 원')) && segments.includes('단위 : 천원') &&
    segments.includes('램프부문 전동화부문 기타부문') && segments.includes('현대자동차㈜, General Motors') &&
    segments.includes('기아㈜') && segments.includes('한국 외국 북미 중국 인도 유럽 남미 기타 국가'));
  const revenue=figures(income,'매출액 ',4), operating=figures(income,'영업이익 ',4),
    net=figures(income,'당기순이익(손실) ',4);
  const [assets]=figures(balance,'자산총계 ',1), [equity]=figures(balance,'자본총계 ',1),
    [liabilities]=figures(balance,'부채총계 ',1), [cash]=figures(balance,'현금및현금성자산 ',1),
    [operatingCashFlow]=figures(flow,'영업활동현금흐름 ',1);
  const [lamp,electric,other,total]=figures(segments,'수익 ',4);
  const [kr,na,cn,india,eu,sa,rest,regional]=figures(segments.split('지역에 대한 공시')[1],'수익 ',8);
  check(equity+liabilities===assets && lamp+electric+other===total && total===regional &&
    kr+na+cn+india+eu+sa+rest===regional && Math.abs(total*1000-revenue[1])<=1000);
  const [usdSensitivity]=figures(risk,'5% 하락시 USD ',1);
  const [debtSensitivity]=figures(risk,'1% 하락시 손익 ',1);
  const notice=await get(dart('20261209800415'),'결산 배당기준일 안내','2026-12-09');
  check(notice.includes("openCorpInfoNew('00125521'") && notice.includes('11696009'));
  const dividend=plain(await get(viewer('20261209800415','11696009',0,0,0,'HTML'),
    '배당기준일 안내 본문','2026-12-09','euc-kr'));
  check(dividend.includes('2026 회계연도 결산 배당기준일을 추후에'));
  const results=i=>({revenue:revenue[i],operatingProfit:operating[i],netIncome:net[i]});
  const profile={as_of:'2026-09-30',filing,scope:'consolidated',currency:'KRW',
    quarter:results(0),ytd:results(1),priorQuarterYoY:results(2),priorYtd:results(3),
    assets,equity,liabilities,cash,operatingCashFlowYtd:operatingCashFlow,
    segmentRevenueYtdThousands:{lamp,electric,other},customerRegionRevenueYtdThousands:{kr,na,cn,india,eu,sa,rest},
    usdUp5PctSensitivity:usdSensitivity*1000,rateUp1PctSensitivity:debtSensitivity*1000,
    dividendRecordDateAsOf20261209:null,sources};
  const items=[
    ['company','2026년 3분기 연결 매출은 '+won(revenue[0])+', 영업이익은 '+won(operating[0])+
      ', 순손익은 '+won(net[0])+'입니다. 1~9월 누적 매출은 '+won(revenue[1])+', 영업이익은 '+
      won(operating[1])+', 순이익은 '+won(net[1])+'입니다. 누적 영업현금흐름은 '+won(operatingCashFlow)+'입니다.',[2,3,5]],
    ['markets','1~9월 고객 소재지별 매출 비중은 한국 '+ratio(kr,total)+', 북미 '+ratio(na,total)+
      ', 인도 '+ratio(india,total)+'입니다. 9월 말 기준 달러 환율 5% 상승 시 공시 손익 민감도는 '+
      won(usdSensitivity*1000)+', 금리 1% 상승 시 '+won(debtSensitivity*1000)+'입니다.',[6,7]],
    ['sector','자동차 부품을 공급합니다. 1~9월 매출에서 램프는 '+ratio(lamp,total)+', 전동화는 '+
      ratio(electric,total)+'입니다. 주요 고객에는 현대자동차, 기아, GM이 있습니다.',[6,1]],
    ['policy','2026년 12월 9일 공시에서 결산 배당기준일을 추후 공시하겠다고 밝혔습니다. 이 공시에서는 배당금도 확정되지 않았습니다.',[8,9]]
  ];
  return {profile,sections:items.map(([id,summary,indices])=>({id,summary,sources:indices.map(i=>sources[i])}))};
}
