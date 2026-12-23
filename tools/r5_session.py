"""R5 morning session: the AI sets today's whole ladder once before the open. No broker access and no orders.

Each source is one Codex session that sees tools/r5_packet.py and nothing else. RECIPE turns the answers into the plan
that tools/swing_live_r5.py trades. An answer that breaks the rules is kept and not asked again, and then there is no
plan and no new buy that day.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import fcntl
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from mi_service.store import KST, digest, encode, require
from tools import r5_packet, swing_live_r5
from tools.local_luna import sha, stamp, write
from tools.pointb_local import save

SESSIONS = dict(m=('gpt-6.3-astra', 'medium'), h=('gpt-6.3-astra', 'high'), l=('gpt-6-luna', 'max'))
SOURCES = dict(m='m', h='h', l='l', mh='mh', mhl='mhl')
RECIPE = 'mhl/2/2/own/none/c10/six/both'    # source/first dip/gap/weights/targets/hold/stop/veto, chosen in docs/R5_POLICY_ko.md
# Shown to the user before the approval phrase. Change it together with RECIPE.
SUMMARY = ('매일 아침 AI 세 세션(Astra 보통, Astra 깊게, Luna 최대)에 한 번씩 물어 답을 평균합니다. 답이 하나라도 없으면 그날은 새로 사지 않습니다.',
           '첫 매수 깊이와 추가 매수 간격은 AI 답의 2배로 넓힙니다. 연구 기간 OCI의 첫 매수는 보통 전일 기준가보다 7.5% 아래였고 114거래일에 7번 거래했습니다.',
           '익절 주문은 없습니다. 산 날부터 10번째 거래일 마감 직전에 모두 팝니다.',
           '손절은 여섯 번 모두 산 뒤에만 작동합니다. 그 전에는 누적 손실 한도 −10%가 마지막 방어선입니다.')
WEIGHTS = dict(front=[40, 20, 10, 10, 10, 10], back=[10, 10, 10, 20, 20, 30])
HOLDS = dict(c3=(3, 'close'), o4=(4, 'open'), o6=(6, 'open'), c10=(10, 'close'))
TIMEOUT, LAST_START = 400, '08:38'

POLICY = """독립 모의 실험입니다. 한국 대형주 한 종목의 오늘 개장 전 매매 계획을 이 세션에서 딱 한 번 정하세요. 종목명과 날짜는 가렸으니 추측하지 마세요.
목표는 비용을 뺀 계좌 수익을 최대로 하되 계좌 낙폭 10%를 넘기지 않는 것입니다. 기회를 놓치는 손실과 하락을 받는 손실을 똑같이 따지세요.

[체결 규칙 - 고정]
- 09:00에 전일 종가를 기준으로 여섯 단계 지정가 매수를 겁니다. 장중 저가가 지정가보다 0.1% 이상 내려가야 체결됩니다.
- 매도는 평균 매수가 대비 목표 세 개에서 나누어 합니다. 첫 목표를 팔면 추가 매수를 멈춥니다. 전량 매도한 날은 다시 사지 않습니다.
- 여섯 단계가 모두 체결된 뒤에만 평균 매수가 대비 stop% 아래에서 전량 손절합니다. 산 날을 포함해 셋째 거래일 마감 전에 남은 수량을 전량 팝니다.
- 왕복 비용은 0.8%입니다. 하루 계좌 손실 5%면 그날 매수를 멈춥니다.

[정할 값]
- action: ALLOW는 매수 허용, WAIT는 오늘 신규 매수 보류, AVOID는 고위험 금지입니다. HIGH이면 AVOID만 가능합니다. 자료가 모자란다는 이유만으로 보류하지 마세요.
- firstDip: 첫 매수의 전일 종가 대비 하락률입니다(2~12). 가까우면 자주 사고 멀면 드물게 삽니다.
- gaps: 다음 다섯 매수까지의 간격입니다(전일 종가 대비 %p, 각각 0.3~4). 모두 같을 필요가 없습니다. 오늘의 예상 하락 깊이와 반등 속도에 맞춰 앞은 좁고 뒤는 넓게 하는 등 자유롭게 정하세요.
- weights: 여섯 매수의 계좌 대비 비중입니다(각각 5~40 정수, 합 40~100). 합이 100보다 작으면 나머지는 현금입니다.
- targets: 평균 매수가 대비 익절률 세 개입니다(오름차순, 2~15). stop: 손절률입니다(3~10).
- dayLow: 오늘 장중 최저점이 전일 종가보다 몇 % 아래일지의 예상입니다. 보통(절반 확률), 나쁜 날(넷 중 하나), 아주 나쁜 날(열 중 하나) 순서로 음수 세 개를 적으세요.
- rebound: 첫 매수가 체결된다면 그 가격에서 사흘 안에 오를 최대 폭의 예상 중앙값(%)입니다.

[자료 사용]
DAY_LOW, DIP_HISTORY, SIMILAR의 실제 빈도와 반등 폭을 먼저 확인하고, 사례 수가 적은 값은 믿지 마세요. PRICE, TREND, INTRADAY, FLOW, MARKET, US로 오늘이 평소와 어떻게 다른지 조정하세요.
rationale에는 간격을 그렇게 정한 근거와 반례를, warning에는 계획을 무효로 만들 신호를 한국어 합쇼체로 짧게 적으세요. 검색, 파일, 셸은 사용하지 마세요.
"""


def between(low, high):
    return dict(type='number', minimum=low, maximum=high)


def several(item, n):
    return dict(type='array', items=item, minItems=n, maxItems=n)


FIELDS = dict(action=dict(type='string', enum=['ALLOW', 'WAIT', 'AVOID']),
              risk=dict(type='string', enum=['LOW', 'MEDIUM', 'HIGH']), firstDip=between(2, 12),
              gaps=several(between(.3, 4), 5), weights=several(dict(type='integer', minimum=5, maximum=40), 6),
              targets=several(between(2, 15), 3), stop=between(3, 10), dayLow=several(between(-30, 0), 3),
              rebound=between(0, 30), rationale=dict(type='string'), warning=dict(type='string'))
SCHEMA = dict(type='object', properties=FIELDS, additionalProperties=False, required=list(FIELDS))


def problem(a):
    """The reason an answer cannot be used, or None. The same rules decided which past answers counted."""
    if set(a) != set(FIELDS):
        return 'FIELDS'
    if a['risk'] == 'HIGH' and a['action'] != 'AVOID':
        return 'RISK'
    if not 2 <= a['firstDip'] <= 12 or len(a['gaps']) != 5 or not all(.3 <= g <= 4 for g in a['gaps']):
        return 'LADDER'
    if (len(a['weights']) != 6 or not all(type(w) is int and 5 <= w <= 40 for w in a['weights'])
            or not 40 <= sum(a['weights']) <= 100):
        return 'WEIGHTS'
    t = a['targets']
    if len(t) != 3 or not 2 <= t[0] < t[1] < t[2] <= 15 or not 3 <= a['stop'] <= 10:
        return 'EXITS'
    low = a['dayLow']
    if len(low) != 3 or not 0 >= low[0] >= low[1] >= low[2]:
        return 'FORECAST'
    return None


def ask(folder, evidence, model, effort):
    """One isolated Codex session without files, shell or web."""
    folder.mkdir(mode=0o700, parents=True)
    prompt = POLICY+encode(evidence)
    info = dict(start=stamp(), model=model, effort=effort, web=False, input_sha256=sha(prompt))
    write(folder/'request.json', dict(info, prompt=prompt))
    env = {k: os.environ[k] for k in ('HOME', 'USER', 'LANG', 'PATH', 'TZ') if k in os.environ}
    with tempfile.TemporaryDirectory(prefix='session-') as tmp:
        write(Path(tmp)/'schema.json', SCHEMA)
        cmd = [str(Path.home()/'.local/bin/codex'), 'exec', '--ignore-user-config', '--skip-git-repo-check', '--sandbox',
               'read-only', '--ephemeral', '--json', '-m', model, '-c', f'model_reasoning_effort="{effort}"',
               '-c', 'web_search="disabled"', '--output-schema', str(Path(tmp)/'schema.json')]
        for feature in ('shell_tool', 'unified_exec', 'apps', 'plugins', 'multi_agent', 'memories'):
            cmd += ['--disable', feature]
        try:
            out = subprocess.run(cmd+['-'], env=env, cwd=tmp, input=prompt.encode(), capture_output=True, timeout=TIMEOUT)
            code, text = out.returncode, out.stdout
        except subprocess.TimeoutExpired as exc:
            code, text = 'TIMEOUT', exc.stdout or b''
    if code and b'"agent_message"' not in text:
        raise ValueError('CODEX_FAILED_'+str(code))
    # Something was answered. If it cannot be used it still counts as given, so it is not asked for again.
    try:
        require(not code)
        events = [json.loads(line) for line in text.splitlines()]
        items = [e['item'] for e in events if e['type'] == 'item.completed']
        require(events[-1]['type'] == 'turn.completed' and all(i['type'] in ('agent_message', 'reasoning') for i in items))
        answer = json.loads([i['text'] for i in items if i['type'] == 'agent_message'][-1])
        result = dict(answer=answer, invalid=problem(answer), usage=events[-1].get('usage'))
    except (ValueError, KeyError, IndexError, TypeError):
        result = dict(answer=None, invalid='UNREADABLE', usage=None)
    result = dict(info, end=stamp(), **result)
    write(folder/'answer.json', result)
    return result


def source(root, key, evidence, clock, asking=ask):
    """The answer of one source. Only a session that ended without any answer is started a second time."""
    for name in (key, key+'-2'):
        folder = root/name
        if (folder/'answer.json').exists():
            result = json.loads((folder/'answer.json').read_text())
        elif folder.exists() or clock().strftime('%H:%M') >= LAST_START:
            continue
        else:
            try:
                result = asking(folder, evidence, *SESSIONS[key])
            except Exception as exc:
                print('session failed', name, type(exc).__name__, flush=True)
                continue
        return None if result['invalid'] else result['answer']
    return None


def mean(xs):
    return sum(xs)/len(xs)


def blend(answers):
    """Number-by-number mean. One source must allow by itself; of two or three, two must allow."""
    if any(a is None for a in answers):
        return None
    if len(answers) == 1:
        return answers[0]

    def each(key):
        return [mean(xs) for xs in zip(*(a[key] for a in answers))]
    return dict(action='ALLOW' if sum(a['action'] == 'ALLOW' for a in answers) >= 2 else 'WAIT',
                firstDip=mean([a['firstDip'] for a in answers]), gaps=each('gaps'),
                weights=[math.floor(w) for w in each('weights')], targets=each('targets'),
                stop=mean([a['stop'] for a in answers]))


def terms(answers, recipe=RECIPE):
    """Ladder and exits for the day. None when a needed answer is missing."""
    who, depth, gap, weight, target, hold, stop, veto = recipe.split('/')
    a = blend([answers.get(k) for k in SOURCES[who]])
    if a is None:
        return None
    levels = [min(20, max(1.5, a['firstDip']*float(depth)))]
    for g in a['gaps']:
        levels.append(levels[-1]+g*float(gap))
    days, when = HOLDS[hold]
    require(stop in ('six', 'any7') and veto in ('own', 'both') and weight in ('own', *WEIGHTS))
    out = dict(status='ALLOW' if a['action'] == 'ALLOW' else 'WAIT', levels=levels,
               weights=list(a['weights'] if weight == 'own' else WEIGHTS[weight]),
               targets=[] if target == 'none' else [t*float(target) for t in a['targets']],
               stop=7 if stop == 'any7' else a['stop'], stopFrom=1 if stop == 'any7' else 6,
               hold=days, exitAt=when, veto=veto == 'both')
    swing_live_r5.check_terms(out)
    return out


def run(ticker, clock, *, load=None, asking=ask, home=None):
    from tools import swing_health, swing_preflight, watch_prices
    at = clock()
    day = at.date().isoformat()
    previous, today, _ = swing_health.calendar_info(at)
    if not today:
        return 0
    root = swing_live_r5.path(ticker, day).parent
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (root/'session.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if swing_live_r5.saved(ticker, day):
            return 0
        prior = swing_preflight.anchor(previous, at)
        if (root/'packet.json').exists():
            evidence = json.loads((root/'packet.json').read_text())
        else:
            data, missing = (load or r5_packet.load)(ticker, day, previous, at, home or watch_prices.HOME/'market')
            evidence = r5_packet.build(data)
            save(root/'packet.json', evidence)
            save(root/'packet-status.json', dict(at=at.isoformat(), missing=missing))
            if missing:
                print('packet blocks missing', *missing, flush=True)
        keys = SOURCES[RECIPE.split('/')[0]]
        with ThreadPoolExecutor(len(keys)) as pool:
            answers = dict(zip(keys, pool.map(lambda k: source(root, k, evidence, clock, asking), keys)))
        plan = terms(answers, RECIPE)
        if plan is None:
            print(day, 'no plan', *(k for k in keys if answers[k] is None), flush=True)
            return 1
        plan.update(version=1, policy=swing_live_r5.R5, ticker=ticker, date=day, completed=stamp(), priorClose=prior,
                    recipe=RECIPE, sources={k: digest(answers[k]) for k in keys}, packet=digest(evidence))
        save(swing_live_r5.path(ticker, day), swing_live_r5.validate(plan, ticker, day))
        print(day, plan['status'], flush=True)
    return 0


def main():
    os.umask(0o077)
    from tools.swing_live_policy import Config
    return run(Config.ticker, lambda: datetime.now(KST))


if __name__ == '__main__':
    sys.exit(main())
