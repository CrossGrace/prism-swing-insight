const manifest = {
  "schema": "prism-point-a-v1",
  "codeCommit": "250c4a2bc555fe503bc38068e5111593db4900c0",
  "dataset": {
    "ticker": "010060",
    "barInterval": "1m",
    "barCount": 20450,
    "sessions": 54,
    "id": "a3ec982832b865d4ac48355320530cdd41da38debbfa9f397964d31659c28ff2"
  },
  "period": [
    "2026-09-11",
    "2026-12-01"
  ],
  "initialCapital": 10000000,
  "luna": "OFF",
  "runId": "958b4779-fa2a-0727-9521-db2c5e44aa7d",
  "netPct": 40.46892027172066,
  "completedTrades": 8,
  "policy": {
    "id": "signal-10-4-0.5-4-8-12",
    "name": "OCI 비용 검증 후보",
    "dip": 0.2,
    "rsi": 50,
    "maxHoldDays": 3,
    "hold": 5,
    "stop": 5,
    "take": 5,
    "maxExposurePct": 100,
    "buyTranches": 7,
    "addStepPct": 0.5,
    "entryMode": "capitalLadder",
    "firstEntryKrw": 0,
    "maxAddShares": 0,
    "maxPositionShares": 0,
    "sellTranches": 3,
    "fee": 10,
    "tax": 20,
    "slip": 20,
    "strategies": [
      "dipReversal"
    ],
    "weights": [
      10,
      10,
      10,
      20,
      20,
      30,
      0
    ],
    "targets": [
      4,
      8,
      12
    ],
    "entryDip": 4,
    "stopAnchor": "average",
    "addMode": "close",
    "signalHoldDays": 3
  }
};
for (const key of ['weights', 'targets', 'strategies']) Object.freeze(manifest.policy[key]);
Object.freeze(manifest.policy);
Object.freeze(manifest.dataset);
Object.freeze(manifest.period);
export const POINT_A = Object.freeze(manifest);
