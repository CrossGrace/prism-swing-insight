"""Private standing authorization. Only an explicit interactive user action writes standing.json."""
from datetime import datetime
import os
import stat
import sys

from mi_service.store import digest, require
from tools.pointb_local import save
from tools.swing_live_ledger import control
from tools.swing_live_policy import R4, REPO, Config
from tools.swing_live_r6 import MORNING, R5, R6, R7, SIXTH
from tools.swing_live_symbols import main_root, ticker_of

OCI = Config.ticker
# One approval file per policy. Approving one leaves the others as they are.
STANDING = {R4: 'standing.json', R5: 'standing-r5.json', R6: 'standing-r6.json', R7: 'standing-r7.json'}
FUNDING = 'min(cash,available,noMargin,nextCash,settlement)+OCI_mark;daily_freeze;shrink_only_v1'
FUNDING_OTHER = 'min(cash,available,noMargin,nextCash,settlement)+live_marks;daily_freeze;shrink_only_v1'
SHARES = range(10, 101, 5)       # percent of the account that an approval of R5, R6 or R7 may use


def killed(root):
    """The emergency stop of this stock, or the one in OCI's folder, which stops every stock."""
    return any(os.path.lexists(folder/'KILL') for folder in (root, main_root(root)))


def private(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077)


def sources(ticker, policy):
    """The files with the trading rules that an approval of this stock and policy is bound to."""
    files = ('tools/swing_live_policy.py', 'tools/oci_r4.mjs', 'tools/point_b_agentic.mjs',
             'server/handlers/live-policy.mjs')
    if policy in MORNING:
        files += ('tools/swing_live_r5.py', 'tools/r5_session.py', 'tools/r5_packet.py')
    if policy in SIXTH:
        files += ('tools/swing_live_r6.py',)
    if policy == R7:
        files += ('tools/swing_live_r7.py',)
    if ticker != OCI:
        files += ('tools/swing_morning.py',)      # without its morning session no other stock can be approved
    return files


def rules(cfg, share=100):
    """Pin executable policy and funding calculations as well as the configured risk limits.

    `share` is written only when it is not the whole account, so every approval from before it existed stays as it is.
    """
    require(share == 100 or type(share) is int and share in SHARES and cfg.policy in MORNING)
    return dict(ticker=cfg.ticker, policy=cfg.policy, funding=FUNDING if cfg.ticker == OCI else FUNDING_OTHER, dayLoss=cfg.day_loss_pct,
                totalLoss=cfg.total_loss_pct, noBuyDates=list(cfg.no_buy_dates), emergency=cfg.emergency_stop_pct,
                revision=digest([digest((REPO/name).read_text()) for name in sources(cfg.ticker, cfg.policy)]),
                **({} if share == 100 else dict(share=share)))


def share_of(record):
    """The percent of the account in an approval file. None is written for the whole account, so 100 is damage.

    Only standing() decides whether the record is valid. It refuses one without rules.
    """
    pinned = record.get('rules', {})
    if 'share' not in pinned:
        return 100
    share = pinned['share']
    require(type(share) is int and share in SHARES and share != 100)
    return share


def publish_authority(root, now, event, *, reason=None, policy=None, share=100):
    """Display evidence only, with the name of the approved policy. No account, rule, token or amount. Never a trading input."""
    path = root/'approval-status.json'
    old = control(path) or {}

    def prior(key):
        try:
            value = datetime.fromisoformat(old[key])
            if value <= now:
                return value.isoformat()
        except (KeyError, TypeError, ValueError):
            pass
        return None

    record = dict(version=1, ticker=ticker_of(root), at=now.isoformat(), event=event,
                  standingAt=prior('standingAt'), dailyAt=prior('dailyAt'), revokedAt=prior('revokedAt'),
                  verifiedAt=prior('verifiedAt'))
    if event in ('STANDING', 'PREPARED', 'DAILY'):
        record.update(verifiedAt=now.isoformat(), policy=policy, **({} if share == 100 else dict(share=share)))
        record['standingAt' if event == 'STANDING' else 'dailyAt'] = now.isoformat()
    else:
        require(event == 'INVALIDATED')
        record.update(revokedAt=now.isoformat(), reason=reason)
    save(path, record)


def invalidate(root, now, reason):
    """Persist a cutoff separately. Never edit, create or remove the user's standing approval."""
    path = root/'revoked.json'
    if os.path.lexists(path):
        private(path)
        last = control(path)
        require(last and datetime.fromisoformat(last['at']) <= now)
        # The morning check only sees that the approval no longer counts. Whoever ended it has already said why.
        if reason in (last['reason'], 'CONFIG_OR_REVOKED') and not any(
                f.exists() and (control(f) or {}).get('at', '') > last['at'] for f in (
                *(root/n for n in STANDING.values()), *(root/now.date().isoformat()/n for n in ('arm.json', 'arm-r4.json')))):
            return
    save(path, dict(at=now.isoformat(), reason=reason))
    publish_authority(root, now, 'INVALIDATED', reason=reason)


def active_since(root, now, at):
    issued = datetime.fromisoformat(at)
    require(issued <= now and not killed(root))
    path = root/'revoked.json'
    if os.path.lexists(path):
        private(path)
        revoked = control(path)
        require(revoked and datetime.fromisoformat(revoked['at']) < issued)


def standing(cfg, now):
    require(cfg.policy in STANDING)
    path = cfg.root/STANDING[cfg.policy]
    private(path)
    record = control(path)
    require(record and record['version'] == 1 and record['rules'] == rules(cfg, share_of(record)))
    active_since(cfg.root, now, record['at'])
    return record


def interactive():
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise SystemExit('사용자가 대화형 터미널에서 직접 실행해야 합니다.')


def revoke(cfg, clock, ask=input):
    interactive()
    phrase = f'{cfg.ticker} 승인 해제'
    if ask(f'신규 매수 승인을 해제합니다. 보유분 관리는 계속합니다. “{phrase}”를 입력해 주십시오. ').strip() != phrase:
        raise SystemExit('승인을 변경하지 않았습니다.')
    invalidate(cfg.root, clock(), 'REVOKED')
    print('신규 매수 승인을 해제했습니다.')


def approve(cfg, account, clock, again, ask=input, share=100, *, frozen, starts, several=False):
    """`frozen` are the daily files from when the screen was opened. `starts` is the first day of an approval given ahead.
    `several`: other stocks trade real money too.

    Returns the first day it counts for.
    """
    interactive()
    require(cfg.policy in STANDING)
    phrase = f'{cfg.ticker} {cfg.policy.upper()} ' + ('' if share == 100 else f'{share}% ') + '상시 ' + ('재승인' if again else '승인')
    print('상시 승인은 해제할 때까지 매 거래일 적용됩니다. 계좌·정책·운용금 규칙 변경 시 다시 승인해야 합니다.')
    print(f'매일 미수 없는 주문 가능 현금과 모든 실전 종목의 보유분 평가액을 더한 돈의 {share}%로 이 종목의 기준 금액을 새로 정합니다. '
          '현금이 모자라면 그만큼 줄어듭니다.' if several else
          '매일 미수 없는 주문 가능 현금 전액과 OCI 보유분 평가액으로 기준 금액을 새로 정합니다.' if share == 100 else
          f'매일 미수 없는 주문 가능 현금 전액과 OCI 보유분 평가액을 더한 돈의 {share}%로 기준 금액을 새로 정합니다. 나머지는 쓰지 않고 계좌에 둡니다.')
    print('입금하면 다음 거래일 운용금도 늘어날 수 있습니다. 현금 기준 배분의 수익성 검증 근거는 부족합니다.')
    from tools.r5_session import SUMMARY
    if cfg.ticker != OCI:
        print('이 종목으로는 시험하지 않은 방식입니다. 주문 기능은 OCI홀딩스로 시험한 것을 그대로 씁니다.')
        SUMMARY = (SUMMARY[0], SUMMARY[1].partition(' 연구 기간 OCI')[0], *SUMMARY[2:])
    if cfg.policy == R5:
        print(*SUMMARY, sep='\n')
        print('과거 5개월 반의 '+('' if cfg.ticker == OCI else 'OCI홀딩스 ')+'자료로 고른 방식이며 수익이 입증되지 않았습니다.')
        print('주문 기능은 R4 시험으로 확인했지만 R5 방식 자체는 연습 없이 실전에서 처음 시험합니다.')
        if cfg.ticker == OCI:
            print('R4와 R5 중 나중에 승인한 방식만 신규 매수합니다. 지금 승인하면 R5가 매매합니다.')
        if not several:
            print('누적 손실 한도는 R5를 시작한 날의 기준 금액부터 새로 셉니다. R4 때의 손익은 합치지 않습니다.')
    if cfg.policy == R6:
        print(*SUMMARY[:2], sep='\n')
        print('익절 주문은 없습니다. 여기까지는 R5와 같습니다. R5와 다른 점은 세 가지입니다.')
        print('1. 전일 종가가 최근 200거래일 평균보다 높은 날에만 새로 삽니다. 평균을 모르는 날에도 새로 사지 않습니다. 매도는 그대로 합니다.')
        print('2. 다섯 번까지만 삽니다. 여섯 번째 가격에 닿으면 사지 않고 모두 팝니다. 첫 매수부터 작동하고, 새로 사지 않는 날에도 작동합니다.')
        print('3. 열 번째 거래일의 매도는 마감 동시호가(15:20~15:30)에 냅니다. 15:10부터 조회·시세·잔고 가운데 하나라도 이상하면 R5처럼 바로 팝니다. '
              '못 팔면 다음 거래일 아침에 팝니다. 손절과 누적 −10% 매도는 기다리지 않습니다.')
        print('R5로 산 주식은 팔지 않고 이어받아 R5 규칙으로 끝냅니다. 새로 사는 것부터 R6 규칙을 씁니다.')
        if not several:
            print('누적 손실 한도는 새로 시작하지 않습니다. R5 때의 기준 금액과 손익을 이어서 셉니다.')
        print('수익이 입증되지 않은 방식이며, 세 가지 모두 실전에서 처음 시험합니다. 나중에 승인한 방식만 신규 매수합니다. 지금 승인하면 R6가 매매합니다.')
    if cfg.policy == R7:
        from tools.swing_live_r7 import FIRST_LOOK, LAST_DAY, MONEY
        print(SUMMARY[0], '첫 매수 깊이와 추가 매수 간격은 AI 답의 2배로 넓힙니다. 익절 주문은 없습니다. 여기까지는 R5와 같습니다.', 'R5와 다른 점은 네 가지입니다.', sep='\n')
        print(f'1. 다섯 번까지만 삽니다. 한 번에 쓰는 돈은 {"계좌 평가금" if share == 100 else "기준 금액"}의 {", ".join(map(str, MONEY))}%로 정해져 있고 AI가 정한 비중은 쓰지 않습니다.')
        print('2. 여섯 번째 가격에 닿으면 사지 않고 모두 팝니다. 첫 매수부터 다 팔 때까지 작동하고, 새로 사지 않는 날에도 작동합니다.')
        print(f'3. 산 날을 포함해 {FIRST_LOOK}번째 거래일부터 날마다 마감 직전(15:19)의 가격을 봅니다. 비용을 빼고 이익이면 더 들고 가고, 아니면 모두 팝니다. '
              f'{LAST_DAY}번째 거래일에는 이익이어도 모두 팝니다. {FIRST_LOOK}번째 거래일이 지나면 더 사지 않습니다.')
        print('4. 이 매도는 마감 동시호가(15:20~15:30)에 냅니다. 15:19의 정상 시세가 없으면 그날은 팔지 않고 알린 뒤 다음 거래일 마감에 다시 봅니다. '
              f'{LAST_DAY}번째 거래일에는 15:10부터 하나라도 이상하면 바로 팝니다. 못 팔면 다음 거래일 아침에 팝니다.')
        print('오래 들고 가는 동안 가격이 내려 이익이던 주식이 손실로 끝날 수 있습니다.')
        print('R5로 산 주식은 팔지 않고 이어받아 R5 규칙으로 끝냅니다. 새로 사는 것부터 R7 규칙을 씁니다.')
        if not several:
            print('누적 손실 한도는 새로 시작하지 않습니다. R5 때의 기준 금액과 손익을 이어서 셉니다.')
        print('수익이 입증되지 않은 방식이며, 네 가지 모두 실전에서 처음 시험합니다. 나중에 승인한 방식만 신규 매수합니다. 지금 승인하면 R7이 매매합니다.')
    if several:
        print('누적 손실 한도는 모든 실전 종목의 손익을 합쳐서 셉니다. 닿으면 모든 종목의 보유분을 팔고 승인이 모두 끝납니다.')
    print('누적 한도와 비상 정지로 상시 승인이 무효가 됩니다. 해제 후에도 보유분 매도는 계속합니다.')
    snapshot = rules(cfg, share)
    if ask(f'동의하시면 “{phrase}”을 입력해 주십시오. ').strip() != phrase:
        raise SystemExit('승인하지 않았습니다.')
    now = clock()
    today = cfg.root/now.date().isoformat()/'arm.json'
    if os.path.lexists(today) and today not in frozen:      # a new approval would make the amount of today invalid
        raise SystemExit('입력하시는 사이에 오늘 금액이 정해졌습니다. 승인하지 않았습니다. 장이 끝난 뒤에 다시 해 주십시오.')
    require(snapshot == rules(cfg, share))
    active_since(cfg.root, now, now.isoformat())
    save(cfg.root/STANDING[cfg.policy], dict(version=1, at=now.isoformat(), rules=snapshot,
                                        binding=account, reapproved=again))
    publish_authority(cfg.root, now, 'STANDING', policy=cfg.policy, share=share)
    if starts:
        print(f'{starts}부터 적용됩니다.')
    print('상시 승인을 기록했습니다. 당일 금액 확정과 모든 장전 점검 통과가 필요합니다.')
    return starts or now.date().isoformat()
