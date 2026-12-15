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
```

14 hypothesis tests. All currently **pass** (guards hold). Next leads to try:

- Fee settle edge cases (`settleDepositFee` / withdraw fee double-settle paths)
- `commitWithdrawTxHashBatch` / `fulfillWithdrawRequestBatch` mixed success
- Deposit with alternate encodings (IB1) vs identical-request nonce
- Interaction: FundingAccount credit after mint vs wallet fallback

## Also included

- `test/funding_invariants.test.js` — FundingAccount / GuardRegistry properties
- `src/active/poc/MockApp.sol` — allowed under Immunefi `poc/` rules
