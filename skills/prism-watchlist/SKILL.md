---
name: prism-watchlist
description: Manage PRISM local WSL watchlist onboarding, price and pattern DB updates, recovery, preopen checks, daily paper replay, trade charts, and two-session minute diagnostics. Use for 관심종목 추가, 빠른 모의투자, 모의 그래프, 대시보드 누락, Cloudflare 표시 확인, 장전 점검, DB 누락 복구, 종목별 분봉 진단. Excludes broker trading and strategy promotion.
---

# PRISM local watchlist

Run the installed WSL entrypoint in Ubuntu-24.04 as the local operator. In PowerShell use
`wsl.exe -d Ubuntu-24.04 -u lucki -- /home/lucki/.local/bin/prism-watch status`.
In Ubuntu use `~/.local/bin/prism-watch` with the commands below. If unavailable, inspect
the repository's CODEX.MD, active working directory and service paths. Do not substitute a Windows DB.

- **Inspect first.** Run `status` and `audit`. Check trading date, last completed session, lastAttempt, closeVerified, gaps, calendarThrough, pattern status, the symbol and the actual last service result. A registered timer and a successful scheduled run are different.
- **Enroll.** Confirm issuer, six-digit ticker and market from KRX or DART. On an explicit registration request, run `add 005850 에스엘` with the confirmed values. This stores prices, registers routine updates, generates a daily replay and runs the two-session minute diagnostic. For an already registered ticker use `diagnose 005850` for the diagnostic alone. Confirm `prices status 005850` and `prices pattern 005850 --interval 5m`. Check all four intervals. The dashboard reads symbols.json on demand. Do not add ticker constants to the GUI, proxy, trading or policy lists.
- **Return a first result.** For every new stock use the same local daily price-only diagnostic. Successful sync refreshes daily-replay.json and never overwrites approved simulation.json or audit.json. Use the last 121 closed sessions at most, 30 prior sessions for indicator preparation, then next-open entries. Use `replay <ticker>` for a local rebuild without provider or model calls. The original OCI board keeps its dedicated ledger.
- **Keep the evidence separate.** This is the existing RSI dip reversal with assumed uptrend, no fundamental filter, 10 million KRW and whole shares. Report period, return after costs, drawdown, wins and losses, win rate, mean win, mean loss, payoff and open quantity. No fills means no evidence. Show missing observations explicitly. Never call this a live result, a Point B/R3/R4 study or a recommendation. Historical model studies and company data require separate approval.
- **Prove visibility.** Registration runs `verify <ticker>` automatically. Run it again after repairs, deployment or optional publication. Require VISIBLE on both local and private routes for the selector, GUI assets and all five views. Check render=OK, matching daily price and return series and position markers. PAPER_PENDING means fewer than 32 sessions or a daily gap. Preserve the registration and investigate missing sessions. DASHBOARD_PENDING names the first missing step per route. Keep the registration, compare registry, summary timestamps, DB rows, dashboard PRISM_WATCH_ROOT and private proxy permissions, then rerun verify alone. Never rerun paid jobs to repair display. See docs/GUI_PRODUCTION_ko.md.
- **Validate rendering.** Open the private dashboard, refresh the selector, match issuer/code and reload `/#/live-status/<ticker>`. Check daily and minute charts, four pattern statuses, price and cumulative return charts, fills and diagnostic on paper-policy, approved company and historical results where available. Check both handset and desktop widths after UI changes. Report gaps, missing approvals and scheduled runs separately from visibility.
- **Refresh.** Use `sync` for registered symbols or `prices sync 005850` for one. Use `prices sync 005850 --repair` to revisit unresolved holes after checking the provider and lock. Never fill an absent minute with a zero or an earlier price. Keep after-hours, the closing auction and the last continuous minute distinct.
- **Company.** Only SL has the new company profile. `company status` reads it. Check company.enabled and the independent prism-watch-company timer. Never create an approval file for a different issuer or silently start paid research. Preserve unknown request outcomes for reconciliation.
- **Recovery.** `backup` creates checked SQLite copies and a private JSON archive. Never overwrite production DBs during a restore test. `preopen` checks today's paper evidence, with no order or model dispatch. Follow the separate preopen checklist and report HOLD for missing checks. The check is advisory, not a broker interlock.

Leave policy registration and historical model studies to the separate policy workflow. Do not enable LIVE or SHADOW, change order routing, or grant new cost approvals. Report in Korean and keep credentials, raw prompts, and private session IDs out of replies.

For read-only requests use only status, audit, verify, prices status/quote/pattern, company status and
`systemctl --user show prism-watch@sync.service -p Result -p ExecMainExitTimestamp`.
Both preopen and backup write files. Check the individual prices status for closeVerified.
Before the opening, 1m/5m insufficient is expected. A valid no_match is not a data failure.
PARTIAL needs gap analysis and MISMATCH requires separate auction verification.
The 08:55 check observes the earlier Point B run and cannot prevent its 08:40 start.
