---
name: prism-watchlist
description: Manage PRISM local WSL watchlist onboarding, price and pattern DB updates, recovery, preopen checks, and historical Point B versus R3 paper comparisons. Use for 관심종목 추가, 장전 점검, DB 누락 복구, 종목별 모의 재생. Excludes broker trading and strategy promotion.
---

# PRISM local watchlist

Run the installed WSL entrypoint in Ubuntu-24.04 as the local operator. In PowerShell use
`wsl.exe -d Ubuntu-24.04 -u lucki -- /home/lucki/.local/bin/prism-watch status`.
In Ubuntu use `~/.local/bin/prism-watch` with the commands below. If unavailable, inspect
the repository's CODEX.MD, active working directory and service paths. Do not substitute a Windows DB.

- **Inspect first.** Run `status`. Check trading date, last completed session, lastAttempt, closeVerified, gaps, calendarThrough, pattern status, the symbol and the actual last service result. A registered timer and a successful scheduled run are different.
- **Enroll.** Confirm issuer, six-digit ticker and market from KRX or DART. On an explicit registration request, run `add 005850 에스엘` with the confirmed values. This stores prices, registers routine updates and runs the two-session minute diagnostic. For an already registered ticker use `diagnose 005850` for the diagnostic alone. Confirm `prices status 005850` and `prices pattern 005850 --interval 5m`. Check all four intervals. A new ticker beyond the supported dashboard list needs its own display/issuer mapping; never borrow another issuer's data.
- **Refresh.** Use `sync` for registered symbols or `prices sync 005850` for one. Use `prices sync 005850 --repair` to revisit unresolved holes after checking the provider and lock. Never fill an absent minute with a zero or an earlier price. Keep after-hours, the closing auction and the last continuous minute distinct.
- **Company.** Only SL has the new company profile. `company status` reads it. Check company.enabled and the independent prism-watch-company timer. Never create an approval file for a different issuer or silently start paid research. Preserve unknown request outcomes for reconciliation.
- **Historical comparison.** Only when the user has authorized this study and model usage, use `minutes 005850`, then `replay 005850 --limit 66` for the 2026-09-11 to 2026-12-18 study. Inspect progress before dispatch. Do not restart a running or completed study. Never replay an unanswered request without reconciling its outcome. Treat absent, incomplete, and disputed observations as unknown. Report completed/expected, coverage and cost assumptions. Separate research from daily decisions. Only report verified comparisons after COMPLETE, including count, wins, win rate, average win/loss, payoff and drawdown.
- **Recovery.** `backup` creates checked SQLite copies and a private JSON archive. Never overwrite production DBs during a restore test. `preopen` checks today's paper evidence, with no order or model dispatch. Follow the separate preopen checklist and report HOLD for missing checks. The check is advisory, not a broker interlock.

Use the existing Point B automation and R3 comparison only. Do not enable LIVE or SHADOW, change order routing, or grant new cost approvals. Report in Korean and keep credentials, raw prompts, and private session IDs out of replies.

For read-only requests use only status, prices status/quote/pattern, company status and
`systemctl --user show prism-watch@sync.service -p Result -p ExecMainExitTimestamp`.
Both preopen and backup write files. Check the individual prices status for closeVerified.
Before the opening, 1m/5m insufficient is expected. A valid no_match is not a data failure.
PARTIAL needs gap analysis and MISMATCH requires separate auction verification.
The 08:55 check observes the earlier Point B run and cannot prevent its 08:40 start.
