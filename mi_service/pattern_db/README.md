# PRISM Pattern DB — TA-Lib seed module

This is a read-only, opt-in child package of the MI/DB service, independent of the
in-flight dbv1 refactor (#98). It does not change Decision, trading, existing DB
schema, schedules or live execution. It generates a versioned Markdown wiki
from the installed TA-Lib registry, not a scrape of protected websites.

## Run

Install an explicitly reviewed and pinned TA-Lib wheel in an isolated environment
(see https://github.com/TA-Lib/ta-lib-python and https://github.com/TA-Lib/ta-lib).
Keep the wrapper/core license notices when redistributing either library.
Then run:

    python -m mi_service.pattern_db --expected-version <installed-version> --output <local-wiki-dir>

Use a local, non-public data directory. Do not commit generated large datasets.
The snapshot directory name is the SHA-256 of the registry JSON. INDEX.md and
SCHEMA.md are generated alongside one Markdown page per function. Function group,
inputs, parameters, outputs, lookback and version originate in the library.
A candle detector's integer result is a signal code, not a probability.
Warm-up values must be treated as unavailable.

## Discovery backlog (references only, not copied)

- TA-Lib wrapper/core: official open-source source and release licenses.
- https://help.openalex.org/api/ — discovery by keyword, DOI, citation and license.
  OpenAlex metadata is CC0; an article's own license is separate.
- https://doi.org/10.5539/ijef.v3n1p234 — two-day candlesticks, volume and
  confirmation; verify article-specific license before full-text ingestion.
- https://doi.org/10.1016/j.pacfin.2013.10.006 — Taiwan market, costs, bootstrap
  and out-of-sample validation; reference only unless permission verified.
- https://doi.org/10.3390/econometrics8010001 — numerical candle representation,
  CC BY 4.0, useful for definitions rather than profit statistics.
- https://doi.org/10.1111/0022-1082.00265 — chart geometry methodology; reference.
- https://thepatternsite.com/ — reference only pending explicit reuse clearance.
- https://github.com/ChipaDevTeam/simple-chart-patterns-detection — candidate for
  geometry detectors; review license, correctness and look-ahead before adoption.

## Next phases / acceptance

1. Actual installed registry smoke test: match exact function IDs and groups,
   reject version mismatch, verify wrapper/core version and snapshot idempotence.
2. Add license-gated discovery (metadata first, verify original source license,
   fetch permitted content only), provenance and duplicate DOI handling.
3. LLM compiler: separate raw authorized source, generated facts, and reviewed
   claims; every claim cites source version and section/table. Contradictory
   and negative findings remain visible. No invented probabilities.
4. Add empirical evidence records with market, sample period, timeframe,
   pattern definition, horizon, outcome definition, sample count, confidence
   interval and cost assumptions. Unknown stays null.
5. Integrate read-only DB Handler and as-of queries only after dbv1 stabilizes.
   Test historical availability and closed bars, then run DB and Decision
   caller dry runs; no Decision logic change.
