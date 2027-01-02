"""`prism-swing live`: what the owner types about real trading. The executor keeps every phrase, check and record."""
import argparse
from dataclasses import replace
from datetime import datetime
import os
from pathlib import Path
import re
import subprocess
import sys
import time

from tools.swing_health import calendar_info
from tools.swing_live_approval import SHARES, STANDING, core_of, interactive, killed, private, rules, share_of, standing
from tools.swing_live_executor import (HALTS, KST, LADDERS, MORNING, SETTLE, Config, main as executor, minutes, require,
                                       standing_policy, symbol, way_name)
from tools.swing_live_h1 import CORE
from tools.swing_live_ledger import control
from tools.swing_live_policy import REPO
from tools.swing_live_symbols import NAMES, config, given, history, taking_part

# The morning jobs that log in at the broker, which allows one login a minute for all programs together.
LOGINS = {'07:18': 'prism-db1-close', '07:30': 'prism-watch-sync', '07:54': 'prism-swing-indices',
          '08:28': 'prism-swing-indices', '08:33': 'prism-kis-titles'}
OCI = next(iter(NAMES))
H1 = 'h1k20'            # what the owner types, or h1 for short. Everywhere else it is r10 with a core.
WAYS = (*MORNING, H1)
OTHER = '매매하는 버전의 명령이 아닙니다.'
CHANGED = 'CHANGED'     # an approval ended only because the rules it is bound to are not those of the program any more
WHY = dict(CHANGED='프로그램이 바뀌어 승인이 끝났습니다.', KILL='비상 정지가 켜져 있습니다. 먼저 비상 정지를 끝내셔야 합니다.',
           KILL_SWITCH='비상 정지로 승인이 풀렸습니다.', REVOKED='승인을 해제하셨습니다.',
           TOTAL_LOSS='누적 손실 한도에 닿아 승인이 풀렸습니다.', ACCOUNT='승인한 계좌가 달라 승인이 풀렸습니다.',
           REVIEWED='정지를 확인하신 뒤 아직 다시 승인하지 않으셨습니다.')


def clock():
    return datetime.now(KST)


def installed():
    """This folder is the one that trades, and nothing in it was changed."""
    def ask(*command):
        return subprocess.run(command, cwd=REPO, check=True, capture_output=True, text=True, timeout=20).stdout.strip()
    try:
        folder = ask('systemctl', '--user', 'show', 'prism-oci-live.service', '-p', 'WorkingDirectory', '--value')
        return bool(folder) and Path(folder).resolve() == REPO and not ask('git', 'status', '--porcelain', '--untracked-files=all')
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def stocks():
    """The configs of all stocks that take part, OCI first. Only that of OCI as long as it is alone."""
    try:
        return taking_part(Config().root, clock)
    except Exception as exc:
        print('다른 종목의 상태를 읽지 못했습니다.', type(exc).__name__, file=sys.stderr)
        return [Config()]


def way(policy, record):
    return H1 if core_of(record) else policy


def pinned(way):
    """The policy and the core of a way."""
    return ('r10', CORE) if way == H1 else (way, 0)


def present(cfg, now):
    """The approval that would trade: policy, share and time. None without a valid one."""
    try:
        policy = standing_policy(cfg.root, lambda: now)
        record = standing(replace(cfg, policy=policy), now)
        return way(policy, record), share_of(record), datetime.fromisoformat(record['at'])
    except (OSError, ValueError, KeyError, TypeError):
        return None


def latest(cfg, now):
    """The approval given last, also one that has ended: its time, policy, share and rules. None without any."""
    found = []
    for policy in LADDERS:
        path = cfg.root/STANDING[policy]
        if os.path.lexists(path):
            private(path)
            record = control(path)
            require(record and record['version'] == 1 and (record['rules']['ticker'], record['rules']['policy']) == (cfg.ticker, policy))
            found.append((datetime.fromisoformat(record['at']), LADDERS.index(policy), way(policy, record), share_of(record), record['rules']))
    if not found:
        return None
    at, _, *approved = max(found, key=lambda one: one[:2])
    require(at <= now)
    return at, *approved


def cause(cfg, now, at, policy, share, bound):
    """Why this approval does not count any more. CHANGED only if nothing but the program can be the reason."""
    if killed(cfg.root):
        return 'KILL'
    path, reason = cfg.root/'revoked.json', None
    if os.path.lexists(path):
        private(path)
        last = control(path)
        require(datetime.fromisoformat(last['at']) <= now)
        if datetime.fromisoformat(last['at']) >= at:
            reason = last['reason']
    # The executor writes these two for whatever makes an approval invalid, so the rules themselves have to differ as well.
    policy, core = pinned(policy)
    if reason not in (None, 'CONFIG', 'CONFIG_OR_REVOKED') or bound == rules(replace(cfg, policy=policy), share, core):
        return reason
    # The limit counts all stocks together, but one that did not run that day has no record of it in its own folder.
    if any(datetime.fromisoformat(hit) >= at for ticker in NAMES for hit in history(config(ticker, Config().root).root, clock)[1].values()):
        return 'TOTAL_LOSS'
    return CHANGED


def sorted_out(several, now):
    """The stocks to ask for again, each with policy and share, and one sentence for every other one that was approved before."""
    again, told = [], []
    for cfg in several:
        if valid := present(cfg, now):
            told.append(f'{cfg.name}: {name(*valid[:2], cfg.ticker)}로 이미 승인되어 있습니다.')
            continue
        try:
            last = latest(cfg, now)
            why = last and cause(cfg, now, *last)
        except Exception as exc:
            told.append(f'{cfg.name}: 승인 기록을 읽지 못했습니다. 이 종목은 묻지 않습니다. PC에서 기록을 확인해 주십시오. {type(exc).__name__}')
            continue
        if not last:
            continue
        policy, share = last[1:3]
        if why == CHANGED and policy in WAYS:
            again.append((cfg, policy, share))
            continue
        line = f'prism-swing live approve {policy if policy in WAYS else "r6"} {share}'+('' if cfg.ticker == OCI else f' {cfg.name}')
        told.append(f'{cfg.name}: '+(WHY.get(why) or '승인이 풀렸습니다. '+HALTS.get(why, '이유는 확인되지 않았습니다.'))+' '+(
            f'다시 사시려면 {line} 을 입력해 주십시오.' if policy in WAYS else
            f'마지막에 승인하신 방식은 {policy.upper()}이고 이 명령으로는 승인할 수 없습니다. 방식을 골라 적어 주십시오. 예: {line}'))
    return again, told


def name(policy, share, ticker=OCI):
    return f'{way_name(policy, ticker)}({"계좌 전체" if share == 100 else f"계좌의 {share}%"})'


def minute(now):
    return now.hour*60+now.minute


def hours(now):
    """The minutes of a session day in which no approval is taken: from the first until the second. None on other days."""
    session = calendar_info(now)[1]
    if session:
        opens, closes = minutes(session)
        return opens-20, closes+SETTLE


def text(at):
    return f'{at//60:02}:{at%60:02}'


def shut(now):
    """None when an approval may be typed at this moment, else the time from which it is possible again."""
    closed = hours(now)
    return text(closed[1]) if closed and closed[0] <= minute(now) < closed[1] else None


def wait():
    """Only on a session day. The executor reads the clock again by itself."""
    told = False
    while hours(now := clock()) and any(-1 <= minute(now)-int(at[:2])*60-int(at[3:]) <= 2 for at in LOGINS):
        if not told:
            print('다른 자동 작업이 끝날 때까지 기다립니다 (최대 4분).', flush=True)
            told = True
        time.sleep(30)


def listed(several, now):
    shares = 0
    for cfg in several:
        valid = present(cfg, now)
        shares += valid[1] if valid else 0
        print(f'{cfg.name}: {name(*valid[:2], cfg.ticker)} · 승인한 때 {valid[2]:%Y-%m-%d %H:%M}' if valid else
              f'{cfg.name}: 유효한 승인 없음 · 새로 사지 않습니다. 보유한 주식은 계속 관리합니다.')
    print(f'비중 합계 {shares}%'+(f' · 나머지 {100-shares}%는 새로 쓰지 않습니다.' if shares < 100 else ''))
    for cfg in several:
        if killed(cfg.root):
            print(f'{cfg.name}: 비상 정지가 켜져 있습니다. 사고파는 일을 모두 멈춥니다.')


def status():
    now = clock()
    if not (ours := installed()):
        print(OTHER, '이 명령으로는 승인할 수 없습니다.')
        print('아래 내용은 실제 매매와 다를 수 있습니다.')
    head = subprocess.run(['git', 'rev-parse', '--short=8', 'HEAD'], cwd=REPO, capture_output=True, text=True).stdout.strip()
    if len(several := stocks()) > 1:
        print(f'운영 버전 {head or "미확인"}')
        listed(several, now)
    else:
        valid = present(Config(), now)
        print(f'운영 버전 {head or "미확인"} · 지금 새로 사는 방식:', name(*valid[:2]) if valid else '유효한 승인 없음')
        print(f'승인한 때: {valid[2]:%Y-%m-%d %H:%M}' if valid else '새로 사지 않습니다. 보유한 주식은 계속 관리합니다.')
    ready = shut(now)
    print(f'지금은 승인을 받지 않습니다. {ready}부터 됩니다.' if ready else '지금 승인을 받습니다.')
    try:
        if ours and not ready and sorted_out(several, now)[0]:
            print('다시 승인하시려면 prism-swing live approve 를 입력해 주십시오.')
    except Exception:
        pass        # the lines above are the status
    return 0


def approve(policy, share, ticker=OCI, left=None):
    """`left`: a list that receives Ctrl+C or the end of the input, for a caller that would go on with another stock."""
    interactive()
    cfg = Config() if ticker == OCI else config(ticker, Config().root)
    if ticker != OCI:
        print(f'종목: {cfg.name}')
    if not installed():
        print(OTHER, '승인하지 않았습니다.')
        return 1
    now = clock()
    valid = present(cfg, now)
    if valid and valid[:2] == (policy, share):
        print(f'이미 {name(policy, share, ticker)}로 승인되어 있습니다. 더 할 일이 없습니다.')
        return 0
    if ready := shut(now):
        print('지금은 승인을 받지 않습니다.', f'오늘은 {name(*valid[:2], ticker)}로 진행됩니다.' if valid else '오늘은 새로 사지 않습니다.',
              f'{ready}부터 다시 하시면 다음 거래일부터 적용됩니다.')
        return 1
    print(f'지금 방식: {name(*valid[:2], ticker) if valid else "유효한 승인 없음"}. 승인하시면 {name(policy, share, ticker)}로 바뀝니다.', flush=True)
    wait()
    try:
        rule, core = pinned(policy)
        executor(['approve', '--policy', rule]+(['--share', str(share)] if share != 100 else [])+(['--core', str(core)] if core else [])+chosen(ticker))
    except (SystemExit, KeyboardInterrupt, EOFError) as stopped:
        if left is not None and not isinstance(stopped, SystemExit):
            left.append(stopped)
        print(getattr(stopped, 'code', '\n중간에 멈추셨습니다.'), file=sys.stderr, flush=True)
        now = clock()
        valid = present(cfg, now)
        if valid and valid[:2] == (policy, share):      # stopped after the record was written
            print(f'{name(policy, share, ticker)} 승인은 이미 기록됐습니다.')
            return 0
        print(f'승인되지 않았습니다. 앞의 상태 그대로입니다: {name(*valid[:2], ticker) if valid else "유효한 승인 없음"}.')
        closed = hours(now)
        if closed and minute(now) < closed[0]:
            print(f'{text(closed[0])}까지 승인되지 않으면 오늘은 앞의 상태로 진행됩니다.')
        return 1
    print(f'휴대폰 현황의 “운영 기록과 승인”에 “{way_name(policy, ticker)} {"" if share == 100 else f"· 계좌의 {share}% "}상시 승인 기록”이 보이면 됩니다.')
    return 0


def renew():
    """Ask again, stock by stock, for the approvals that a change of the program has ended. None if nothing was ever approved."""
    interactive()
    if not installed():
        print(OTHER, '승인하지 않았습니다.')
        return 1
    now = clock()
    if ready := shut(now):
        print(f'지금은 승인을 받지 않습니다. {ready}부터 다시 하시면 다음 거래일부터 적용됩니다.')
        return 1
    several = stocks()
    again, told = sorted_out(several, now)
    if not again and not told:
        return None
    if told:
        print(*told, sep='\n')
    if not again:
        print('새로 승인할 것이 없습니다.')
        return int(not any(present(cfg, now) for cfg in several))
    print('프로그램이 바뀌어 승인이 끝난 종목을 다시 승인합니다. 방식과 비중은 전과 같습니다.')
    for cfg, policy, share in again:
        print(f'{cfg.name}: {name(policy, share, cfg.ticker)}')
    print('종목마다 문구를 한 번씩 직접 입력하셔야 합니다. 그만두려면 Ctrl+C를 누르십시오.')
    left = []
    for cfg, policy, share in again:
        print(f'\n[{cfg.name}]', flush=True)
        if cfg is not again[0][0]:      # the second login within a minute waits without a word
            print('증권사 접속은 1분에 한 번만 됩니다. 1분쯤 기다릴 수 있습니다.', flush=True)
        try:
            approve(policy, share, cfg.ticker, left)
        except KeyboardInterrupt as stopped:        # while it waits for another job
            print('\n중간에 멈추셨습니다.', file=sys.stderr, flush=True)
            left.append(stopped)
        except Exception as exc:        # the next stock can still be approved
            print(f'{cfg.name}의 승인을 마치지 못했습니다. PC에서 기록을 확인해 주십시오. {type(exc).__name__}', flush=True)
        if left:
            break
    print()
    now = clock()
    listed(several, now)
    return int(not all(present(cfg, now) for cfg, *_ in again))


def chosen(ticker):
    return [] if ticker == OCI else ['--symbol', ticker]


def revoke():
    """Every approved stock, each with its own phrase. Without another stock this is the command for OCI as always."""
    several = stocks()
    approved = [cfg for cfg in several if given(cfg.root)] if len(several) > 1 else []
    if not approved:
        executor(['revoke'])
        return 0
    interactive()
    print('승인한 종목을 차례로 묻습니다. 그대로 둘 종목에서는 아무것도 적지 말고 Enter만 눌러 주십시오.', flush=True)
    ended = 0
    for cfg in approved:
        print(f'\n[{cfg.name}]', flush=True)
        try:
            executor(['revoke', *chosen(cfg.ticker)])
            ended += 1
        except SystemExit as stopped:
            print(stopped.code, flush=True)
        except Exception as exc:        # the next stock can still be ended
            print(f'{cfg.name}의 승인을 해제하지 못했습니다. PC에서 기록을 확인해 주십시오. {type(exc).__name__}', flush=True)
    return int(not ended)


def main(argv=None):
    os.environ['GIT_OPTIONAL_LOCKS'] = '0'      # git status here and in the executor writes nothing into the release folder
    parser = argparse.ArgumentParser(prog='prism-swing live', description='실전 승인과 정지 명령입니다. 아무것도 적지 않으면 상태만 봅니다.')
    sub = parser.add_subparsers(dest='action')
    sub.add_parser('status', help='지금 상태만 봅니다.')
    allow = sub.add_parser('approve', help='새로 사는 방식을 승인합니다.')
    allow.add_argument('policy', nargs='?', help='r5, r6, r7, a1, r10, h1k20. 적지 않으면 프로그램이 바뀌어 끝난 승인을 전과 같은 방식과 비중으로 다시 묻습니다.')
    allow.add_argument('share', nargs='?', default='100', help='계좌의 몇 %%만 쓸지 정합니다. 10~100, 5 단위입니다.')
    end = sub.add_parser('revoke', help='새로 사는 것만 멈춥니다.')
    for command, default in ((allow, OCI), (end, None), (sub.add_parser('manual', help='직접 사고판 것을 기록에 맞춥니다.'), OCI),
                             (sub.add_parser('acknowledge', help='멈춘 뒤 대조를 확인합니다.'), OCI)):
        command.add_argument('stock', nargs='?', type=symbol, default=default, metavar='종목', help=
                             '이름이나 번호입니다. 예: 에스엘. 적지 않으면 '+('승인한 종목을 차례로 묻습니다.' if default is None else 'OCI홀딩스입니다.'))
    args = parser.parse_args(argv)
    if args.action == 'approve' and args.policy is None:
        if (code := renew()) is None:
            allow.error('처음 승인하실 때는 방식과 비중을 적어 주십시오. 예: prism-swing live approve r6 50\n방식은 r5, r6, r7, a1, r10, h1k20 가운데 하나를 적어 주십시오.')
        return code
    if args.action == 'approve':
        policy = (args.policy or '').lower()
        policy = H1 if policy == 'h1' else policy
        if policy not in WAYS:
            allow.error('방식은 r5, r6, r7, a1, r10, h1k20 가운데 하나를 적어 주십시오.')
        if not re.fullmatch('[1-9][0-9]{1,2}%?', args.share) or (share := int(args.share.rstrip('%'))) not in SHARES:
            allow.error('비중은 10부터 100까지 5 단위로 적어 주십시오. 예: prism-swing live approve r5 50')
        return approve(policy, share, args.stock)
    if args.action in (None, 'status'):
        return status()
    if args.action != 'revoke' and not installed():
        print(OTHER, '바꾼 것은 없습니다.')
        return 1
    try:
        if args.action == 'revoke' and args.stock is None:
            return revoke()
        executor([args.action, *chosen(args.stock)])
    except (KeyboardInterrupt, EOFError):
        raise SystemExit('\n중간에 멈추셨습니다. 지금 상태는 prism-swing live 로 확인해 주십시오.') from None
    return 0


if __name__ == '__main__':
    sys.exit(main())
