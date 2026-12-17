# F01–F26 acceptance coverage and handoff

Every vector in this matrix uses synthetic inputs. “S0 evidence” names the contract, validator, fixture, or loopback assertion that passed in `npm test`; it does not claim a completed screen or source-connected adapter. The final column records the dependent session from the approved plan for browser, adapter, or screen-level confirmation.

| Vector | S0 evidence | Later dependency |
|---|---|---|
| F01 normal 1m candles and buy/sell | Candle and event references validate against the exact fixture bar and price. | S2 chart coordinates; S3 mapping; S5 trade review |
| F02 three fills in one minute | Three fill IDs remain distinct and selectable in the event fixture. | S2 marker selection; S5 trade review |
| F03 same time, price, separate orders | Event/order identities remain separate; time and price are not dedupe keys. | S2 marker selection; S5 trade review |
| F04 separate price and reason | Each fill retains only its linked recorded reason and price. | S3 source-field mapping; S5 trade review; S7 event linkage |
| F05 signal without fill | Signal validates independently; no fill record is synthesized. | S3 source mapping; S5 signal and fill presentation |
| F06 expired order | Order state remains distinct from a fill. | S3 source mapping; S5 order history |
| F07 partial fills | Fill quantities and recorded order remainder stay separate. | S3 source mapping; S5 order history |
| F08 fill without matching bar | Fill remains in the ledger with a null bar reference. | S3 linkage mapping; S2 chart gap behavior; S5 trade review |
| F09 zero versus missing volume | Decimal `0` remains distinct from `null`; neither grants eligibility. | S3 normalization; S2 candle rendering; S6 quote/candle view |
| F10 KST midnight | Session date resolves in `Asia/Seoul` across the UTC boundary. | S2 time axis; S3 source timestamps; S5/S6 display |
| F11 Point A signal and later fill | Completed signal bar and subsequent fill bar retain separate references. | S3 Point A mapping; S2 markers; S5 replay |
| F12 Point B preopen plan | Preopen plan and subsequent simulated fill remain separate records. | S3 Point B mapping; S2 markers; S5 replay |
| F13 reference/order/fill/cost prices | Each price field validates independently without overwriting another. | S3 price mapping; S5 simulation detail |
| F14 unchanged Agentic value | Only an explicitly recorded unchanged diff is represented. | S3 Agentic mapping; S7 decision view |
| F15 missing decision or reason | Missing records and null reasons stay missing. | S3 source mapping; S7 decision view |
| F16 restored and synthetic provenance | Evidence states remain separate; mixed provenance cannot qualify measured ON results. | S3 provenance mapping; S7 eligibility display |
| F17 62-session ON result | Coverage stays `UNVERIFIED`; ON return and delta stay null. | S3 coverage mapping; S7 eligibility display; S10 integration |
| F18 evidence published after decision | Later-published evidence is excluded from the decision-time evidence set. | S3 timestamp mapping; S7 evidence view |
| F19 duplicate and out-of-order feed | Arrival order remains visible and regressed/repeated sequence is flagged. | S4 feed service; S6 quote/feed view |
| F20 stale quote | Stale/disconnected quote state cannot be treated as current. | S4 feed service; S6 quote/feed view |
| F21 over-limit read | Date-range and row-limit violations fail before adapter dispatch. | S3 adapter boundary; S4 bounded service |
| F22 closed market and partial candle | Market state and candle completeness remain explicit. | S2 candle view; S4 feed state; S6 quote/candle view |
| F23 delayed prior-symbol response | A response for an old selection cannot replace the current symbol data. | S1 route/selection; S3 response binding; S6 symbol view |
| F24 account/order access attempt | Only fixed allowlisted read operations validate; account/order operations are absent. | S3 adapter boundary; S8 policy boundary; S10 integrated security checks |
| F25 write or outside-origin attempt | Loopback policy and runtime checks reject writes and outside-origin requests. | S3 adapter boundary; S8 policy boundary; S10 integrated security checks |
| F26 close-only data | Close-only series validates as close data and cannot become OHLC candles. | S3 source mapping; S2 chart series |

## S0 completion boundary

All 26 vector definitions and their S0 contract/fixture assertions are present. The fixture-only page and API are exercised through the `npm run staging` entrypoint. Browser marker hit testing, responsive screen behavior, and adapters against any existing source remain assigned to their dependent sessions; S0 does not invoke those sources or trading engines.
