// 연구 기록(대시보드 연구 탭)에 note.json을 넣는 도구.
//   node tools/research_notes.mjs check <note.json>…   파일만 검사
//   node tools/research_notes.mjs add <note.json>…     검사한 뒤 넣거나 같은 번호를 바꿈
//   node tools/research_notes.mjs check                저장된 기록 전체를 검사
// 거래가 아닌 것을 세었으면 numbers와 표의 줄에 unit을 적습니다: year(1년 계좌), month(달), day(날). 거래를 세었으면 적지 않습니다.
// 1년 계좌의 cagrPct는 year면 가운데 해, yearMean이면 모든 해의 평균입니다. 화면의 이름이 그에 맞춰 바뀝니다.
import {readFileSync,renameSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {high,units,verdicts} from '../dashboard/swing/gui/research-record.mjs';
import {falls} from '../dashboard/swing/gui/research-overview.mjs';

const dir=new URL('../dashboard/swing/gui/',import.meta.url);
const files={studies:new URL('research-notes.mjs',dir),details:new URL('research-details.mjs',dir)};
const keys={note:['id','date','topic','verdict','question','conclusion','numbers','detail'],
  numbers:['trades','winPct','avgWinPct','avgLossPct','payoff','cagrPct','mddPct'],
  detail:['tried','data','period','why','meaning','rows']};
const bounds={trades:[0,Infinity],winPct:[0,100],avgWinPct:[0,Infinity],avgLossPct:[-100,0],payoff:[0,Infinity],cagrPct:[-100,Infinity],mddPct:[0,100]};
const plain=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const filled=numbers=>keys.numbers.some(name=>(numbers[name]??null)!==null);
const korean=value=>typeof value==='string' && /[가-힣]/.test(value) && value===value.trim();

// Returns every problem at once, so one run shows all that must be fixed.
export function check(note) {
  const errors=[], fail=(path,text)=>errors.push(path+': '+text);
  function shape(value,names,path,optional=[]) {
    if(!plain(value)) { fail(path,'묶음({})이 아닙니다'); return false; }
    for(const name of names) if(!(name in value)) fail(path+'.'+name,'항목이 없습니다. 모르는 값은 null로 적습니다');
    for(const name of Object.keys(value)) if(![...names,...optional].includes(name)) fail(path+'.'+name,'모르는 항목입니다');
    return true;
  }
  function numbers(value,path) {
    if('unit' in value && !Object.hasOwn(units,value.unit)) fail(path+'.unit','무엇을 세었는지는 다음 가운데 하나여야 합니다: '+Object.keys(units).join(', ')+'. 거래를 세었으면 이 항목을 지웁니다');
    for(const [name,[low,high]] of Object.entries(bounds)) {
      const n=value[name];
      if(n===null || n===undefined) continue;
      if(!Number.isFinite(n)) fail(path+'.'+name,'숫자나 null이어야 합니다');
      else if(n<low || n>high) fail(path+'.'+name,n+' · '+({avgLossPct:'평균 손실은 음수로 적습니다',mddPct:'최대 낙폭은 0~100의 양수로 적습니다'}[name]??'범위를 벗어났습니다'));
      else if(name==='trades' && !Number.isInteger(n)) fail(path+'.'+name,'건수는 정수여야 합니다');
    }
  }
  if(!shape(note,keys.note,'note')) return errors;
  const open=note.verdict==='진행 중';
  const text=(value,path,optional)=>{ if(!(optional && value===null) && !korean(value)) fail(path,'앞뒤 빈칸이 없는 한국어 문장이어야 합니다'); };
  if(!/^N\d{4}-[0-9A-Za-z]+$/.test(note.id)) fail('id','N1225-5 같은 번호여야 합니다');
  if(!/^\d{4}-\d\d-\d\d$/.test(note.date) || Number.isNaN(Date.parse(note.date))) fail('date','2026-12-25 같은 날짜여야 합니다');
  if(!verdicts.includes(note.verdict)) fail('verdict','다음 가운데 하나여야 합니다: '+verdicts.join(', '));
  text(note.topic,'topic');
  text(note.question,'question');
  if(open && note.conclusion!==null) fail('conclusion','진행 중인 연구에는 결론을 적지 않습니다(null)');
  if(!open) text(note.conclusion,'conclusion');
  if(shape(note.numbers,keys.numbers,'numbers',['unit'])) {
    numbers(note.numbers,'numbers');
    if(open && filled(note.numbers)) fail('numbers','진행 중인 연구에는 숫자를 적지 않습니다(모두 null)');
  }
  const d=note.detail;
  if(!shape(d,keys.detail,'detail')) return errors;
  for(const name of ['tried','data','why','meaning']) text(d[name],'detail.'+name,open);
  if(!(open && d.period===null) && !/\d{4}/.test(d.period)) fail('detail.period','2021-02 ~ 2026-07-10 같은 기간이어야 합니다');
  if(!Array.isArray(d.rows)) fail('detail.rows','목록([])이어야 합니다');
  else {
    if(open && d.rows.length) fail('detail.rows','진행 중인 연구에는 표를 넣지 않습니다([])');
    d.rows.forEach((row,i)=>{
      const path='detail.rows['+i+']';
      if(!shape(row,['name',...keys.numbers],path,['unit'])) return;
      text(row.name,path+'.name');
      numbers(row,path);
    });
  }
  return errors;
}

// Things that are allowed but usually mean a slip.
function doubts(note,topics) {
  const out=[], rows=note.detail.rows, same=row=>row.unit===note.numbers.unit && keys.numbers.every(name=>row[name]===note.numbers[name]);
  if(!topics.has(note.topic)) out.push('새 주제입니다: '+note.topic+' (지금 있는 주제: '+[...topics].join(', ')+')');
  if(rows.length && !rows[0].name.includes('비교')) out.push('표의 첫 줄에는 비교 대상을 적고 이름에 (비교)를 붙입니다');
  if(rows.length>6) out.push('표가 '+rows.length+'줄입니다. 휴대폰에서는 3~6줄이 읽기 좋습니다');
  if(rows.length && filled(note.numbers) && !rows.some(same)) out.push('요약 숫자와 같은 줄이 표에 없습니다');
  if(JSON.stringify(note).includes('1년 계좌') && !rows.some(row=>row.unit?.startsWith('year'))) out.push('글에 1년 계좌가 나오지만 표에 unit: "year"인 줄이 없습니다. 1년 계좌를 센 줄이면 적습니다');
  for(const row of [note.numbers,...rows]) if(row.payoff!==null && row.avgWinPct!==null && row.avgLossPct && Math.abs(row.payoff-row.avgWinPct/-row.avgLossPct)>.06+.06*row.payoff)
    out.push('손익비가 평균 이익 ÷ 평균 손실과 다릅니다: '+(row.name??'요약')+' '+row.payoff);
  if(['탈락','신호만'].includes(note.verdict) && note.numbers.cagrPct>=high && note.numbers.mddPct!==null && !falls[note.id]) out.push('연 '+note.numbers.cagrPct+'%로 보입니다. 다시 확인했을 때의 연 수익이 있으면 research-overview.mjs의 falls에 적으면 그림에 나옵니다');
  return out;
}

const heads={studies:`// 연구 기록의 요약. 최신순. tools/research_notes.mjs가 만드므로 손으로 고치지 않습니다.
// numbers는 표의 대표 줄 하나이며, 결과 파일에 없는 값은 null입니다. avgLossPct는 음수, mddPct는 양수, cagrPct는 연 수익률만 적습니다.
`,details:`// 연구마다의 자세한 내용. 카드를 열 때만 읽습니다. tools/research_notes.mjs가 만드므로 손으로 고치지 않습니다.
// rows의 첫 줄은 비교 대상입니다.
`};
const pick=(value,names)=>Object.fromEntries(names.map(name=>[name,value[name]]));
const line=value=>JSON.stringify(value);
const block=(value,pad)=>Object.entries(value).map(([name,part])=>pad+name+': '+(Array.isArray(part) && part.length?'[\n'+part.map(row=>pad+'  '+line(row)+',\n').join('')+pad+']':line(part))+',\n').join('');

function write(notes) {
  const texts={studies:heads.studies+'export const studies = [\n'+notes.map(note=>'  {\n'+block(pick(note,keys.note.slice(0,-1)),'    ')+'  },\n').join('')+'];\n',
    details:heads.details+'export const details = {\n'+notes.map(note=>'  '+line(note.id)+': {\n'+block(pick(note.detail,keys.detail),'    ')+'  },\n').join('')+'};\n'};
  for(const [name,url] of Object.entries(files)) {
    const next=new URL(url.href+'.tmp');
    writeFileSync(next,texts[name]);
    renameSync(next,url);
  }
}
async function stored() {
  const [{studies},{details}]=await Promise.all(Object.values(files).map(url=>import(url)));
  const extra=Object.keys(details).filter(id=>!studies.some(note=>note.id===id));
  if(extra.length) throw Error('요약이 없는 자세한 내용: '+extra.join(', '));
  return studies.map(note=>({...note,detail:details[note.id]}));
}
// Newest day first. Inside one day the later number comes first: N1225-11, N1225-10, N1225-9 …
const order=(a,b)=>b.date.localeCompare(a.date) || b.id.localeCompare(a.id,'en',{numeric:true});

async function main([command,...paths]) {
  if(!['check','add'].includes(command) || command==='add' && !paths.length) throw Error('사용법: node tools/research_notes.mjs check|add <note.json>…');
  const old=await stored(), topics=new Set(old.map(note=>note.topic));
  const incoming=paths.length?paths.map(path=>{
    try { return [path,JSON.parse(readFileSync(path,'utf8'))]; }
    catch(error) { throw Error(path+' · 읽지 못했습니다: '+error.message); }
  }):old.map(note=>[note.id,note]);
  let bad=false;
  for(const [path,note] of incoming) {
    const errors=check(note);
    if(errors.length) { bad=true; console.error('✕ '+path+'\n'+errors.map(text=>'    '+text).join('\n')); continue; }
    for(const text of doubts(note,topics)) console.warn('! '+note.id+' · '+text);
  }
  const ids=incoming.map(([,note])=>note?.id);
  if(new Set(ids).size!==ids.length) { bad=true; console.error('✕ 같은 번호가 두 번 있습니다'); }
  if(bad) throw Error('고칠 곳이 있어 아무것도 쓰지 않았습니다.');
  if(command==='check') return console.log('확인했습니다: '+ids.length+'건');
  const fresh=incoming.map(([,note])=>note);
  write([...old.filter(note=>!ids.includes(note.id)),...fresh].sort(order));
  for(const note of fresh) console.log((old.some(row=>row.id===note.id)?'바꿈 ':'넣음 ')+note.id+' · '+note.verdict);
}

if(import.meta.url===pathToFileURL(process.argv[1]??'').href) await main(process.argv.slice(2)).catch(error=>{ console.error(error.message); process.exitCode=1; });
