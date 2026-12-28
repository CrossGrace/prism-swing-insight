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
from tools.swing_live_approval import SHARES, interactive, killed, share_of, standing
from tools.swing_live_executor import KST, MORNING, SETTLE, Config, main as executor, minutes, standing_policy, symbol
from tools.swing_live_policy import REPO
from tools.swing_live_symbols import NAMES, config, given, taking_part

# The morning jobs that log in at the broker, which allows one login a minute for all programs together.
LOGINS = {'07:18': 'prism-db1-close', '07:30': 'prism-watch-sync', '07:54': 'prism-swing-indices',
          '08:28': 'prism-swing-indices', '08:33': 'prism-kis-titles'}
OCI = next(iter(NAMES))
OTHER = '매매하는 버전의 명령이 아닙니다.'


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


def present(cfg, now):
    """The approval that would trade: policy, share and time. None without a valid one."""
    try:
        policy = standing_policy(cfg.root, lambda: now)
        record = standing(replace(cfg, policy=policy), now)
        return policy, share_of(record), datetime.fromisoformat(record['at'])
    except (OSError, ValueError, KeyError, TypeError):
        return None


def name(policy, share):
    return f'{policy.upper()}({"계좌 전체" if share == 100 else f"계좌의 {share}%"})'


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
        print(f'{cfg.name}: {name(*valid[:2])} · 승인한 때 {valid[2]:%Y-%m-%d %H:%M}' if valid else
              f'{cfg.name}: 유효한 승인 없음 · 새로 사지 않습니다. 보유한 주식은 계속 관리합니다.')
    print(f'비중 합계 {shares}%'+(f' · 나머지 {100-shares}%는 새로 쓰지 않습니다.' if shares < 100 else ''))
    for cfg in several:
        if killed(cfg.root):
            print(f'{cfg.name}: 비상 정지가 켜져 있습니다. 사고파는 일을 모두 멈춥니다.')


def status():
    now = clock()
    if not installed():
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
    return 0


def approve(policy, share, ticker=OCI):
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
        print(f'이미 {name(policy, share)}로 승인되어 있습니다. 더 할 일이 없습니다.')
        return 0
    if ready := shut(now):
        print('지금은 승인을 받지 않습니다.', f'오늘은 {name(*valid[:2])}로 진행됩니다.' if valid else '오늘은 새로 사지 않습니다.',
              f'{ready}부터 다시 하시면 다음 거래일부터 적용됩니다.')
        return 1
    print(f'지금 방식: {name(*valid[:2]) if valid else "유효한 승인 없음"}. 승인하시면 {name(policy, share)}로 바뀝니다.', flush=True)
    wait()
    try:
        executor(['approve', '--policy', policy]+(['--share', str(share)] if share != 100 else [])+chosen(ticker))
    except (SystemExit, KeyboardInterrupt, EOFError) as stopped:
        print(getattr(stopped, 'code', '\n중간에 멈추셨습니다.'), file=sys.stderr, flush=True)
        now = clock()
        valid = present(cfg, now)
        if valid and valid[:2] == (policy, share):      # stopped after the record was written
            print(f'{name(policy, share)} 승인은 이미 기록됐습니다.')
            return 0
        print(f'승인되지 않았습니다. 앞의 상태 그대로입니다: {name(*valid[:2]) if valid else "유효한 승인 없음"}.')
        closed = hours(now)
        if closed and minute(now) < closed[0]:
            print(f'{text(closed[0])}까지 승인되지 않으면 오늘은 앞의 상태로 진행됩니다.')
        return 1
    print(f'휴대폰 현황의 “운영 기록과 승인”에 “{policy.upper()} {"" if share == 100 else f"· 계좌의 {share}% "}상시 승인 기록”이 보이면 됩니다.')
    return 0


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
    allow.add_argument('policy', nargs='?', help='r5, r6, r7')
    allow.add_argument('share', nargs='?', default='100', help='계좌의 몇 %%만 쓸지 정합니다. 10~100, 5 단위입니다.')
    end = sub.add_parser('revoke', help='새로 사는 것만 멈춥니다.')
    for command, default in ((allow, OCI), (end, None), (sub.add_parser('manual', help='직접 사고판 것을 기록에 맞춥니다.'), OCI),
                             (sub.add_parser('acknowledge', help='멈춘 뒤 대조를 확인합니다.'), OCI)):
        command.add_argument('stock', nargs='?', type=symbol, default=default, metavar='종목', help=
                             '이름이나 번호입니다. 예: 에스엘. 적지 않으면 '+('승인한 종목을 차례로 묻습니다.' if default is None else 'OCI홀딩스입니다.'))
    args = parser.parse_args(argv)
    if args.action == 'approve':
        policy = (args.policy or '').lower()
        if policy not in MORNING:
            allow.error('방식은 r5, r6, r7 가운데 하나를 적어 주십시오.')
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
