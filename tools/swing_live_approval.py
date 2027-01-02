"""Private standing authorization. Only an explicit interactive user action writes standing.json."""
from datetime import datetime
import os
import stat
import sys

from mi_service.store import digest, require
from tools.pointb_local import save
from tools.swing_live_ledger import control
from tools.swing_live_policy import R4, REPO, Config
from tools.swing_live_r6 import R5, R6, R7, SIXTH
from tools.swing_live_a1 import HOLD, KEEP, MORNING, ON_TOTAL, A1, R10
from tools.swing_live_h1 import CORE
from tools.swing_live_symbols import NAMES, config, main_root, ticker_of

OCI = Config.ticker
# One approval file per policy. Approving one leaves the others as they are.
STANDING = {R4: 'standing.json', R5: 'standing-r5.json', R6: 'standing-r6.json', R7: 'standing-r7.json',
            A1: 'standing-a1.json', R10: 'standing-r10.json'}
FUNDING = 'min(cash,available,noMargin,nextCash,settlement)+OCI_mark;daily_freeze;shrink_only_v1'
FUNDING_OTHER = 'min(cash,available,noMargin,nextCash,settlement)+live_marks;daily_freeze;shrink_only_v1'
SHARES = range(10, 101, 5)       # percent of the account that an approval of R5 to R7, A1 and R10 may use


def killed(root):
    """The emergency stop of this stock, or the one in OCI's folder, which stops every stock."""
    return any(os.path.lexists(folder/'KILL') for folder in (root, main_root(root)))


def private(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077)


def sources(ticker, policy, core=0):
    """The files with the trading rules that an approval of this stock and policy is bound to. `core` is that of H1."""
    files = ('tools/swing_live_policy.py', 'tools/oci_r4.mjs', 'tools/point_b_agentic.mjs',
             'server/handlers/live-policy.mjs')
    if policy in MORNING:
        files += ('tools/swing_live_r5.py', 'tools/r5_session.py', 'tools/r5_packet.py')
    if policy in SIXTH:
        files += ('tools/swing_live_r6.py',)
    if policy == R7:
        files += ('tools/swing_live_r7.py',)
    if policy in KEEP:
        files += ('tools/swing_live_a1.py',)
    if policy == R10:
        files += ('tools/swing_live_r10.py',)
    if ticker != OCI:
        files += ('tools/swing_morning.py',)      # without its morning session no other stock can be approved
    if core:
        files += ('tools/swing_live_h1.py',)
    return files


def rules(cfg, share=100, core=0):
    """Pin executable policy and funding calculations as well as the configured risk limits.

    `share` is written only when it is not the whole account, and `core` only for H1, so every approval from before they
    existed stays as it is.
    """
    require(core == 0 or type(core) is int and core == CORE and cfg.policy == R10)
    require(share == 100 or type(share) is int and share in SHARES and cfg.policy in MORNING)
    return dict(ticker=cfg.ticker, policy=cfg.policy, funding=FUNDING if cfg.ticker == OCI else FUNDING_OTHER, dayLoss=cfg.day_loss_pct,
                totalLoss=cfg.total_loss_pct, noBuyDates=list(cfg.no_buy_dates), emergency=cfg.emergency_stop_pct,
                revision=digest([digest((REPO/name).read_text()) for name in sources(cfg.ticker, cfg.policy, core)]),
                **(dict(onTotal=ON_TOTAL) if cfg.policy in KEEP else {}), **({} if share == 100 else dict(share=share)), **(dict(core=core) if core else {}))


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


def core_of(record):
    """The percent that H1 keeps, 0 for every other approval. None is written for R10, so 0 in the record is damage."""
    pinned = record.get('rules', {})
    if 'core' not in pinned:
        return 0
    require(type(pinned['core']) is int and pinned['core'] == CORE)
    return CORE


def publish_authority(root, now, event, *, reason=None, policy=None, share=100, core=0):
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
        record.update(verifiedAt=now.isoformat(), policy=policy, **({} if share == 100 else dict(share=share)), **(dict(core=core) if core else {}))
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
    require(record and record['version'] == 1 and record['rules'] == rules(cfg, share_of(record), core_of(record)))
    active_since(cfg.root, now, record['at'])
    return record


def way_name(policy, ticker, core=0):
    """What the user reads. Commands, phrases and files keep the name of the policy. H1 has its own in commands and phrases."""
    if core:
        return 'H1K20'
    from tools import swing_live_r10
    return swing_live_r10.name(ticker) if policy == R10 else policy.upper()


def sold_by_limit(cfg, core=0):
    """What the total loss limit does to the shares once A1 or R10 takes part, for the user. None without them: all are sold.

    `core` is that of the approval on the screen. Another stock has it in its own approval.
    """
    root = main_root(cfg.root)

    def name(policy, ticker):
        try:
            own = core if (cfg.policy, cfg.ticker) == (policy, ticker) else core_of(
                control(config(ticker, root).root/STANDING[policy]) or {})
        except (TypeError, ValueError):
            own = 0         # only a name depends on it
        return way_name(policy, ticker, own)
    kept = list(dict.fromkeys(name(p, t) for p in KEEP for t in NAMES
                              if (cfg.policy, cfg.ticker) == (p, t) or os.path.lexists(config(t, root).root/STANDING[p])))
    if ON_TOTAL != HOLD or not kept:
        return None
    return f"R4~R7로 산 주식은 모두 팝니다. {'과 '.join(kept)}으로 산 주식은 팔지 않고 그대로 들고 있습니다."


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


def approve(cfg, account, clock, again, ask=input, share=100, *, frozen, starts, several=False, core=0, first=()):
    """`frozen` are the daily files from when the screen was opened. `starts` is the first day of an approval given ahead.
    `several`: other stocks trade real money too. `first` are the lines about H1, before those of R10,
    or for R10 itself the two about the core that is still held.

    Returns the first day it counts for.
    """
    interactive()
    require(cfg.policy in STANDING)
    phrase = f'{cfg.ticker} {"H1K20" if core else cfg.policy.upper()} ' + ('' if share == 100 else f'{share}% ') + '상시 ' + ('재승인' if again else '승인')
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
    if cfg.policy == A1:
        from tools.swing_live_a1 import DEPOSIT, FIRST, GAIN, LATE_DAY, PLACES
        print('손절이 없습니다. 계좌가 -30%, 반 토막이 될 수 있습니다. 가격이 돌아오지 않으면 몇 달이나 몇 년을 들고 있을 수 있습니다.')
        print(SUMMARY[0].partition(' 답이 하나라도')[0], '그 평균으로 첫 매수 가격을 정합니다.')
        print(f'1. 첫 매수는 그날 아침 AI가 정한 첫 가격에 이 종목 기준 금액의 {FIRST}%를 씁니다. 답이 하나라도 없거나 AI가 사지 말라고 하면 그날은 첫 매수를 하지 않습니다. '
              f'그 가격에 주문을 냈지만 {LATE_DAY-1}일 동안 하나도 사지 못하면, {LATE_DAY}일째에는 가격이 올라 있어도 장이 끝나기 직전(보통 15:15부터)의 가격에 삽니다. AI가 쉬라고 한 날과 주문이 나가지 않은 날은 세지 않습니다. 다시 승인하시면 첫날부터 새로 셉니다.')
        print(f'2. 첫 매수의 평균 가격이 기준입니다. 다음 거래일부터 그 가격의 {", ".join(f"-{n}" for n in PLACES)}%에서 더 삽니다. 자리마다 그날 아침 이 종목에 남은 현금을 남은 자리 수로 나눈 돈을 씁니다. '
              '입금하시면 다음 거래일부터 남은 자리에 고르게 더해집니다.'
              +(' 종목별 몫은 산 금액으로 셉니다. 가격이 내려도 다른 종목의 돈을 가져오지 않습니다.' if several or share != 100 else ''))
        print(f'3. 여섯 자리를 다 산 뒤에도 이 종목의 현금이 남아 있으면(예: 입금하신 뒤) {", ".join(f"-{n}" for n in DEPOSIT)}%에서 더 삽니다. 그 아래로는 사지 않고 들고 있습니다.')
        print('4. 추가 매수는 AI 답이 없는 날에도 합니다. AI가 그날 사지 말라고 하면 쉽니다. 전 거래일 종가의 70%보다 낮은 자리는 그날 주문하지 않습니다.')
        print(f'5. 비용을 넣은 평균 단가보다 {GAIN}% 오르면 모두 팝니다. 산 날에도 팝니다. 그 밖에는 스스로 팔지 않습니다. 여섯 번째 가격, 열 번째·마흔 번째 거래일, 손절, 비상 손절을 쓰지 않습니다.')
        print(f'6. 계좌의 누적 손실이 {cfg.total_loss_pct}%에 닿으면 '+(
              'A1으로 산 주식은 팔지 않고 새 매수만 멈춘 뒤 휴대폰으로 알립니다. 다시 승인하시면 그날의 계좌 금액이 새 기준이 되고 남은 자리를 이어서 삽니다.'
              if ON_TOTAL == HOLD else '모두 팝니다.')+f' 하루 {cfg.day_loss_pct}%를 잃으면 그날은 더 사지 않습니다.')
        print('7. 액면분할이나 권리락으로 가격 기준이 크게 바뀌거나 그런지 확인할 자료가 없으면 그 주식은 더 사지도, 스스로 팔지도 않고 알립니다. 그 뒤는 증권사 앱에서 직접 하셔야 합니다.')
        print('다른 방식으로 산 주식은 팔지 않고 이어받아 그 방식의 규칙으로 끝냅니다. 새로 사는 것부터 A1 규칙을 씁니다.')
        print('A1으로 산 주식은 나중에 다른 방식을 승인하셔도 A1 규칙으로 들고 갑니다.')
        print('수익이 입증되지 않은 방식이며 실전에서 처음 시험합니다. 나중에 승인한 방식만 신규 매수합니다. 지금 승인하면 A1이 매매합니다.')
    if cfg.policy == R10:
        from tools.swing_live_a1 import LATE_DAY
        from tools.swing_live_r10 import DEPOSIT, OWN, REACH, SALES, STEP, name, parts_of, told
        way, parts = name(cfg.ticker), parts_of(cfg.ticker)
        if core:
            print(*first, sep='\n')
            print(f'여기부터는 나누어 사고파는 {100-core}%의 규칙입니다. {way}의 글을 그대로 옮깁니다.')
        elif first:
            print(first[0])
        if cfg.ticker in OWN:
            print(f'{way}은 R10과 같고 첫 매수만 {parts[0]}%입니다. '+('' if core else '명령과 입력하시는 문구에는 R10이라고 적습니다.'))
        print('손절이 없습니다. 계좌가 -30%, 반 토막이 날 수 있습니다. 가격이 돌아오지 않으면 몇 달이나 몇 년을 들고 있을 수 있습니다.')
        print('전쟁 같은 일이 나도 프로그램이 스스로 팔지 않습니다. 휴대폰 알림만 갑니다. 파는 것은 직접 하셔야 합니다.')
        print(SUMMARY[0].partition(' 답이 하나라도')[0], '답이 하나라도 없거나 AI가 사지 말라고 하면 그날은 첫 매수를 하지 않습니다.')
        print(f'1. 첫 매수는 이 종목 기준 금액의 {parts[0]}%입니다. 가격은 장 시작 전에 차트의 선 아홉 개(이동평균 셋, 가격 분포로 그은 선 셋, 일목균형표 셋)로 정합니다. '
              '세 갈래가 겹치는 가장 높은 자리, 없으면 두 갈래가 겹치는 자리, 그것도 없으면 AI가 정한 첫 가격입니다. '
              f'전 거래일 가격보다 {REACH}% 넘게 아래인 자리는 그날 닿기 어려워 쓰지 않습니다. '
              f'그 가격에 주문을 냈지만 {LATE_DAY-1}일 동안 하나도 사지 못하면, {LATE_DAY}일째에는 가격이 올라 있어도 장이 끝나기 직전(보통 15:15부터)의 가격에 삽니다. AI가 쉬라고 한 날과 주문이 나가지 않은 날은 세지 않습니다. 다시 승인하시면 첫날부터 새로 셉니다.')
        for line in told(cfg.ticker, starts or clock().date().isoformat(), clock()):
            print('   '+line)
        print(f'2. 다음 거래일부터 더 낮은 자리에서 나누어 삽니다. 2차부터는 내려갈수록 조금씩 더 삽니다. 1차부터 {len(parts)}차까지 첫 매수를 정한 날의 기준 금액의 {", ".join(map(str, parts))}%이고, {len(parts)}차까지 사면 {sum(parts)}%입니다. '
              '이미 가지고 계신 주식은 처음 산 날의 몫으로 끝까지 갑니다. '
              '한 주 단위로 못 쓴 돈은 다음 자리로 넘어갑니다. '
              f'가격은 마지막으로 산 가격보다 4~10% 낮은 곳의 선이고, 선이 없으면 {STEP}% 낮은 가격입니다. 아침마다 다시 정합니다.')
        print(f'3. {len(parts)}차까지 산 뒤에도 이 종목의 현금이 남아 있으면(예: 입금하신 뒤) 같은 방법으로 {DEPOSIT}번 더 삽니다. 그 아래로는 사지 않고 들고 있습니다.'
              +(' 종목별 몫은 산 금액으로 셉니다. 가격이 내려도 다른 종목의 돈을 가져오지 않습니다.' if several or share != 100 else ''))
        print('4. 추가 매수는 AI 답이 없는 날에도 합니다. AI가 그날 사지 말라고 하면 쉽니다. 전 거래일 가격의 70%보다 낮은 자리는 그날 주문하지 않습니다.')
        print('5. 비용을 넣은 평균 단가보다 '+', '.join(f'{gain}% 오르면 '+('남은 것을 모두' if parts == 1 else f'가진 것의 1/{parts}을') for gain, parts in SALES)
              +' 팝니다. 산 날에도 팝니다. 일부를 판 뒤에도 가격이 내리면 남은 자리에서 다시 사고, 다시 사면 첫 가격부터 새로 셉니다. 그 밖에는 스스로 팔지 않습니다. 손절, 비상 손절, 보유 기한을 쓰지 않습니다.')
        print(f'6. 계좌의 누적 손실이 {cfg.total_loss_pct}%에 닿으면 '+(
              f'{way}으로 산 주식은 팔지 않고 새 매수만 멈춘 뒤 휴대폰으로 알립니다. 다시 승인하시면 그날의 계좌 금액이 새 기준이 되고 남은 자리를 이어서 삽니다.'
              if ON_TOTAL == HOLD else '모두 팝니다.')+f' 하루 {cfg.day_loss_pct}%를 잃으면 그날은 더 사지 않습니다.')
        print('7. 액면분할이나 권리락으로 가격 기준이 크게 바뀌거나 그런지 확인할 자료가 없으면 그 주식은 더 사지도, 스스로 팔지도 않고 알립니다. 그 뒤는 증권사 앱에서 직접 하셔야 합니다.')
        way = way_name(R10, cfg.ticker, core)
        print('다른 방식으로 산 주식은 팔지 않고 이어받아 그 방식의 규칙으로 끝냅니다. 새로 사는 것부터 '+way+' 규칙을 씁니다.')
        if first and not core:
            print(first[1])
        elif not core:
            print(f'{way}으로 산 주식은 나중에 다른 방식을 승인하셔도 {way} 규칙으로 들고 갑니다.')
        print('수익이 입증되지 않은 방식이며 실전에서 처음 시험합니다. 나중에 승인한 방식만 신규 매수합니다. 지금 승인하면 '+way+'이 매매합니다.')
    if several:
        limited = sold_by_limit(cfg, core)
        print('누적 손실 한도는 모든 실전 종목의 손익을 합쳐서 셉니다. 닿으면 '+(
              limited+' 승인은 모두 끝납니다.' if limited else '모든 종목의 보유분을 팔고 승인이 모두 끝납니다.'))
    print('누적 한도와 비상 정지로 상시 승인이 무효가 됩니다. 해제 후에도 보유분 매도는 계속합니다.')
    snapshot = rules(cfg, share, core)
    if ask(f'동의하시면 “{phrase}”을 입력해 주십시오. ').strip() != phrase:
        raise SystemExit('승인하지 않았습니다.')
    now = clock()
    today = cfg.root/now.date().isoformat()/'arm.json'
    if os.path.lexists(today) and today not in frozen:      # a new approval would make the amount of today invalid
        raise SystemExit('입력하시는 사이에 오늘 금액이 정해졌습니다. 승인하지 않았습니다. 장이 끝난 뒤에 다시 해 주십시오.')
    require(snapshot == rules(cfg, share, core))
    active_since(cfg.root, now, now.isoformat())
    save(cfg.root/STANDING[cfg.policy], dict(version=1, at=now.isoformat(), rules=snapshot,
                                        binding=account, reapproved=again))
    publish_authority(cfg.root, now, 'STANDING', policy=cfg.policy, share=share, core=core)
    if starts:
        print(f'{starts}부터 적용됩니다.')
    print('상시 승인을 기록했습니다. 당일 금액 확정과 모든 장전 점검 통과가 필요합니다.')
    return starts or now.date().isoformat()
