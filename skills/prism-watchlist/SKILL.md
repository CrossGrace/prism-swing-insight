---
name: prism-watchlist
description: Manage the existing PRISM local WSL watchlist, price and pattern DB updates, recovery, preopen checks, daily paper replay, trade charts, and two-session minute diagnostics. Use for 기존 관심종목 점검, 빠른 모의투자, 모의 그래프, 대시보드 누락, 휴대폰 표시 확인, 장전 점검, DB 누락 복구, 종목별 분봉 진단. Excludes broker trading and strategy promotion.
---

# PRISM local watchlist

- **Enroll.** Route all new symbol requests to [prism-symbol-add](../prism-symbol-add/SKILL.md) before any watchlist action.

Run the installed WSL entrypoint in Ubuntu-24.04 as the local operator. In PowerShell use
`wsl.exe -d Ubuntu-24.04 -u lucki -- /home/lucki/.local/bin/prism-watch status`.
In Ubuntu use `~/.local/bin/prism-watch` with the commands below. If unavailable, inspect
the repository's CODEX.MD, active working directory and service paths. Do not substitute a Windows DB.

- **Inspect first.** Run `status` and `audit`. Check trading date, last completed session, lastAttempt, closeVerified, gaps, calendarThrough, pattern status, the symbol and the actual last service result. For one registered ticker use `diagnose <ticker>`, `prices status <ticker>` and `prices pattern <ticker> --interval 5m` as needed. A registered timer and a successful scheduled run are different.
- **Return a first result.** For every paper watchlist stock use the same local daily price-only diagnostic. Successful sync refreshes daily-replay.json and never overwrites approved simulation.json or audit.json. Use the last 121 closed sessions at most, 30 prior sessions for indicator preparation, then next-open entries. Use `replay <ticker>` for a local rebuild without provider or model calls. The original OCI board keeps its dedicated ledger.
- **Keep the evidence separate.** This is the existing RSI dip reversal with assumed uptrend, no fundamental filter, 10 million KRW and whole shares. Report period, return after costs, drawdown, wins and losses, win rate, mean win, mean loss, payoff and open quantity. No fills means no evidence. Show missing observations explicitly. Never call this a live result, a Point B/R3/R4 study or a recommendation. Historical model studies and company data require separate approval.
- **Prove visibility.** Registration runs `verify <ticker>` automatically. Run it again after repairs, deployment or optional publication. Require VISIBLE on both local and private routes for the selector, GUI assets and all five views. Check render=OK, matching daily price and return series and position markers. PAPER_PENDING means fewer than 32 sessions or a daily gap. Preserve the registration and investigate missing sessions. DASHBOARD_PENDING names the first missing step per route. Keep the registration, compare registry, summary timestamps, DB rows, dashboard PRISM_WATCH_ROOT and private proxy permissions, then rerun verify alone. Never rerun paid jobs to repair display. See docs/GUI_PRODUCTION_ko.md.
- **Validate rendering.** Open the private dashboard, match issuer/code in the 현황 list and reload `/#/symbol/<ticker>`. Check daily and minute charts and four pattern statuses there, price and cumulative return charts, fills and diagnostic with its 모의투자 filter, approved company and the policy table on `/#/research/<ticker>` where available. Check both handset and desktop widths after UI changes. Report gaps, missing approvals and scheduled runs separately from visibility.
- **Refresh.** Use `sync` for registered symbols or `prices sync 005850` for one. Use `prices sync 005850 --repair` to revisit unresolved holes after checking the provider and lock. Never fill an absent minute with a zero or an earlier price. Keep after-hours, the closing auction and the last continuous minute distinct.
- **Company.** Only SL has the new company profile. `company status` reads it. Check company.enabled and the independent prism-watch-company timer. Never create an approval file for a different issuer or silently start paid research. Preserve unknown request outcomes for reconciliation.
- **Leave and return.** Only on an explicit request by the user. `backup` first, then `leave <ticker>`. It sets the role to `left` with today's date in registry.json and deletes nothing: records, paper books and lab results stay, and the pages of the stock open from the small 뺀 종목 link. The command starts and stops no job, it only names the timers to switch. Do it in the evening after the policy comparison of 17:48 has finished without an error. Right after it, switch off the two morning jobs of that stock with `systemctl --user disable --now prism-paper-morning@<ticker>.timer prism-paper-cover@<ticker>.timer`, or they fail on the next morning. A stock with a live folder and OCI are refused (`LIVE_SYMBOL`). Undo: `return <ticker>`, then `enable --now` both timers. Return only on the same day if at all possible. Once a trading day has passed, its close is never filled in later: `prism-swing-evening` then fails every night with `NO_AUCTION` and sends an alert, and the morning decisions of the days between stay missing. There is no repair for this yet, so say it before the user decides. Before going back to a release without `leave`, undo it first. `add` refuses a stock that left (`LEFT_SYMBOL`).
- **Recovery.** `backup` creates checked SQLite copies and a private JSON archive. Never overwrite production DBs during a restore test. `preopen` checks today's paper evidence, with no order or model dispatch. Follow the separate preopen checklist and report HOLD for missing checks. The check is advisory, not a broker interlock.

Leave policy registration and historical model studies to the separate policy workflow. Do not enable LIVE or SHADOW, change order routing, or grant new cost approvals. Report in Korean and keep credentials, raw prompts, and private session IDs out of replies.

For read-only requests use only status, audit, verify, prices status/quote/pattern, company status and
`systemctl --user show prism-watch@sync.service -p Result -p ExecMainExitTimestamp`.
Both preopen and backup write files. Check the individual prices status for closeVerified.
Before the opening, 1m/5m insufficient is expected. A valid no_match is not a data failure.
PARTIAL needs gap analysis and MISMATCH requires separate auction verification.
The 08:55 check observes the earlier Point B run and cannot prevent its 08:40 start.
