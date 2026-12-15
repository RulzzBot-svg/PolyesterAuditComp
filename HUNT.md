# Polyester audit hunt notes

Competition commit: `86c7854d74967dd4db5db672eb5b07cf963cd67d`

## Setup

```bash
yarn install
yarn compile
yarn test
```

Hardhat **2.26.3** + CommonJS only (no `"type": "module"`, no Hardhat 3).

## Priority 1 — ZipperEndpoint execute/refund

```bash
yarn test test/endpoint_execute_refund.test.js
yarn test test/endpoint_execute_refund_round2.test.js
```

**Round 1 (H1–H14):** double mint / refund+mint / pay-twice — all pass.  
**Round 2 (H15–H30):** fee snapshots, batch commit/fulfill, fail-after-commit, pause gating, IB10/13 in-flight pauses, zero-fee withdraw — all pass.

No Critical/High lead yet. Next Priority-1 angles:

- Retired deposit address as withdraw destination after request creation
- `settleWithdrawFee` failure accounting (`failedPayoutBalances` stays LOCKED)
- Mix deposit+withdraw ids in execute/commit batches

## Also included

- `test/funding_invariants.test.js` — FundingAccount / GuardRegistry properties
- `src/active/poc/MockApp.sol` — allowed under Immunefi `poc/` rules
