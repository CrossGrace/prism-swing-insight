"""Private standing authorization. Only an explicit interactive user action writes standing.json."""
from dataclasses import replace
from datetime import datetime
import os
import stat
import sys

from mi_service.store import digest, require
from tools.pointb_local import save
from tools.swing_events import CALENDAR
from tools.swing_live_ledger import control
from tools.swing_live_policy import R4, REPO
from tools.swing_live_r5 import R5

# One approval file per policy. Approving R5 leaves the R4 approval as it is.
STANDING = {R4: 'standing.json', R5: 'standing-r5.json'}
FUNDING = 'min(cash,available,noMargin,nextCash,settlement)+OCI_mark;daily_freeze;shrink_only_v1'


def private(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077)


def rules(cfg):
    """Pin executable policy and funding calculations as well as the configured risk limits."""
    sources = ('tools/swing_live_policy.py', 'tools/oci_r4.mjs', 'tools/point_b_agentic.mjs',
               'server/handlers/live-policy.mjs')
    if cfg.policy == R5:
        sources += ('tools/swing_live_r5.py', 'tools/r5_session.py', 'tools/r5_packet.py')
    return dict(ticker=cfg.ticker, policy=cfg.policy, funding=FUNDING, dayLoss=cfg.day_loss_pct,
                totalLoss=cfg.total_loss_pct, noBuyDates=list(cfg.no_buy_dates), emergency=cfg.emergency_stop_pct,
                noNewBuyBelowMa200=cfg.no_new_buy_below_ma200, revision=digest([digest((REPO/name).read_text()) for name in sources]))


def publish_authority(root, now, event, *, reason=None):
    """Display evidence only. No account, rule, token or amount. Never a trading input."""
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

    record = dict(version=1, ticker='010060', at=now.isoformat(), event=event,
                  standingAt=prior('standingAt'), dailyAt=prior('dailyAt'), revokedAt=prior('revokedAt'),
                  verifiedAt=prior('verifiedAt'))
    if event in ('STANDING', 'PREPARED', 'DAILY'):
        record['verifiedAt'] = now.isoformat()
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
        if last['reason'] == reason and not any(
                f.exists() and (control(f) or {}).get('at', '') > last['at'] for f in (
                *(root/n for n in STANDING.values()), *(root/now.date().isoformat()/n for n in ('arm.json', 'arm-r4.json')))):
            return
    save(path, dict(at=now.isoformat(), reason=reason))
    publish_authority(root, now, 'INVALIDATED', reason=reason)


def active_since(root, now, at):
    issued = datetime.fromisoformat(at)
    require(issued <= now and not os.path.lexists(root/'KILL'))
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
    require(record and record['version'] == 1 and record['rules'] == rules(cfg))
    active_since(cfg.root, now, record['at'])
    return record


def chosen(cfg):
    """The options the user approved. standing() then compares them with everything else."""
    record = control(cfg.root/STANDING[cfg.policy])
    return replace(cfg, no_new_buy_below_ma200=record['rules'].get('noNewBuyBelowMa200') is True)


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


def approve(cfg, account, clock, again, ask=input):
    interactive()
    require(cfg.policy in STANDING)
    phrase = f'{cfg.ticker} {cfg.policy.upper()} 상시 ' + ('재승인' if again else '승인')
    if cfg.no_new_buy_below_ma200:
        phrase += ' 200일선 아래 매수 중단'
    print('상시 승인은 해제할 때까지 매 거래일 적용됩니다. 계좌·정책·운용금 규칙 변경 시 다시 승인해야 합니다.')
    print('매일 미수 없는 주문 가능 현금 전액과 OCI 보유분 평가액으로 기준 금액을 새로 정합니다.')
    print('입금하면 다음 거래일 운용금도 늘어날 수 있습니다. 현금 기준 배분의 수익성 검증 근거는 부족합니다.')
    if cfg.policy == R5:
        from tools.r5_session import SUMMARY
        print(*SUMMARY, sep='\n')
        print('과거 5개월 반의 자료로 고른 방식이며 수익이 입증되지 않았습니다.')
        print('주문 기능은 R4 시험으로 확인했지만 R5 방식 자체는 연습 없이 실전에서 처음 시험합니다.')
        print('R4와 R5 중 나중에 승인한 방식만 신규 매수합니다. 지금 승인하면 R5가 매매합니다.')
        print('R5.1부터 일봉, 수급, 코스피·코스닥을 한국투자증권 자료를 모은 DB1에서만 읽습니다. '
              '당일 아침 확인이 끝나지 않은 자료가 있으면 그날은 새로 사지 않습니다.')
        print('누적 손실 한도는 R5를 시작한 날의 기준 금액부터 새로 셉니다. R4 때의 손익은 합치지 않습니다.')
    print('누적 한도와 비상 정지로 상시 승인이 무효가 됩니다. 해제 후에도 보유분 매도는 계속합니다.')
    print('새로 사지 않는 날: '+', '.join(cfg.no_buy_dates)+f". {CALENDAR['through']} 뒤에는 일정을 다시 확인할 때까지 사지 않습니다.")
    print('200일 평균 아래 매수 중단: '+('켬. 전일 종가가 최근 200거래일 평균보다 낮거나 평균을 계산하지 못한 날에는 신규·추가 매수를 하지 않습니다. 매도는 그대로입니다.'
                                if cfg.no_new_buy_below_ma200 else '끔. 전일 종가가 200일 평균보다 낮아도 삽니다.'))
    snapshot = rules(cfg)
    if ask(f'동의하시면 “{phrase}”를 입력해 주십시오. ').strip() != phrase:
        raise SystemExit('승인하지 않았습니다.')
    now = clock()
    require(snapshot == rules(cfg))
    active_since(cfg.root, now, now.isoformat())
    save(cfg.root/STANDING[cfg.policy], dict(version=1, at=now.isoformat(), rules=snapshot,
                                        binding=account, reapproved=again))
    publish_authority(cfg.root, now, 'STANDING')
    print('상시 승인을 기록했습니다. 당일 금액 확정과 모든 장전 점검 통과가 필요합니다.')
