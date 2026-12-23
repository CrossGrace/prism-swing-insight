"""Private standing authorization. Only an explicit interactive user action writes standing.json."""
from datetime import datetime
import os
import stat
import sys

from mi_service.store import digest, require
from tools.pointb_local import save
from tools.swing_live_ledger import control
from tools.swing_live_policy import R4, REPO

FUNDING = 'min(cash,available,noMargin,nextCash,settlement)+OCI_mark;daily_freeze;shrink_only_v1'


def private(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077)


def rules(cfg):
    """Pin executable policy and funding calculations as well as the configured risk limits."""
    sources = ('tools/swing_live_policy.py', 'tools/oci_r4.mjs', 'tools/point_b_agentic.mjs',
               'server/handlers/live-policy.mjs')
    return dict(ticker=cfg.ticker, policy=cfg.policy, funding=FUNDING, dayLoss=cfg.day_loss_pct,
                totalLoss=cfg.total_loss_pct, noBuyDates=list(cfg.no_buy_dates), emergency=cfg.emergency_stop_pct,
                revision=digest([digest((REPO/name).read_text()) for name in sources]))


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
                f.exists() and (control(f) or {}).get('at', '') > last['at']
                for f in (root/'standing.json', *(root/now.date().isoformat()/n for n in ('arm.json', 'arm-r4.json')))):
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
    path = cfg.root/'standing.json'
    private(path)
    record = control(path)
    require(record and record['version'] == 1 and cfg.policy == R4 and record['rules'] == rules(cfg))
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


def approve(cfg, account, clock, again, ask=input):
    interactive()
    require(cfg.policy == R4)
    phrase = f'{cfg.ticker} R4 상시 ' + ('재승인' if again else '승인')
    print('상시 승인은 해제할 때까지 매 거래일 적용됩니다. 계좌·정책·운용금 규칙 변경 시 다시 승인해야 합니다.')
    print('매일 미수 없는 주문 가능 현금 전액과 OCI 보유분 평가액으로 기준 금액을 새로 정합니다.')
    print('입금하면 다음 거래일 운용금도 늘어날 수 있습니다. 현금 기준 배분의 수익성 검증 근거는 부족합니다.')
    print('누적 한도와 비상 정지로 상시 승인이 무효가 됩니다. 해제 후에도 보유분 매도는 계속합니다.')
    snapshot = rules(cfg)
    if ask(f'동의하시면 “{phrase}”를 입력해 주십시오. ').strip() != phrase:
        raise SystemExit('승인하지 않았습니다.')
    now = clock()
    require(snapshot == rules(cfg))
    active_since(cfg.root, now, now.isoformat())
    save(cfg.root/'standing.json', dict(version=1, at=now.isoformat(), rules=snapshot,
                                        binding=account, reapproved=again))
    publish_authority(cfg.root, now, 'STANDING')
    print('상시 승인을 기록했습니다. 당일 금액 확정과 모든 장전 점검 통과가 필요합니다.')
