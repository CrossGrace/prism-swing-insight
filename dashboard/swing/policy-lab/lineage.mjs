import {POINT_A} from './runtime/point-a.mjs';

const revisions = [
  {id: 'm11', label: 'M11 · 장중 눌림 반등', parents: [], state: '기준 정책'},
  {id: 'point-a', label: 'pointA', parents: ['m11'], state: '과거 전체 구간 선정 · Agentic OFF',
    policyId: POINT_A.policy.id, runId: POINT_A.runId},
  {id: 'fixed', label: 'FIXED · 고정 지정가', parents: ['m11'], state: '비교 기준'},
  {id: 'v3', label: 'V3 · 적응형 지정가 및 Agentic 감독 실험군', parents: ['fixed'], state: '실험군'},
];

function samePolicy(policy, expected) {
  return Object.keys(expected).filter(key => key !== 'name')
    .every(key => JSON.stringify(policy?.[key]) === JSON.stringify(expected[key]));
}

export function lineageForRun(id, result) {
  if (id === POINT_A.runId || samePolicy(result?.policy, POINT_A.policy)) return 'point-a';
  if (/^v3-(?:\d{13}-)?S00$/.test(id)) return 'm11';
  if (/^v3-(?:(?:\d{13}-)?S0[1-6]|m70-B0[1-5])$/.test(id)) return 'v3';
  return null;
}

export function renderLineage(host, selected) {
  const render = parent => {
    const children = revisions.filter(node => node.parents.includes(parent) || parent === null && !node.parents.length);
    if (!children.length) return null;
    const list = document.createElement('ul');
    for (const {id, label, state, policyId, runId} of children) {
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.href = '#editor/' + id;
      link.textContent = label;
      if (id === selected) link.setAttribute('aria-current', 'true');
      item.append(link, document.createTextNode(' · ' + state));
      if (policyId) {
        const code = document.createElement('code');
        code.textContent = policyId;
        item.append(document.createElement('br'), code);
      }
      if (runId) {
        const run = document.createElement('a');
        run.href = '#results/' + runId;
        run.textContent = '실행 결과';
        item.append(document.createTextNode(' · '), run);
      }
      const child = render(id);
      if (child) item.append(child);
      list.append(item);
    }
    return list;
  };
  host.replaceChildren(render(null));
}
