# Polyester audit hunt notes

Competition commit: `86c7854d74967dd4db5db672eb5b07cf963cd67d`

## Setup

```bash
yarn install
yarn compile
yarn test
```

Hardhat **2.26.3** + CommonJS only (no `"type": "module"`, no Hardhat 3).

## Finding lead — ZipperFactoryKey family collision (High)

**Impact:** Deposit credited to a Polychain account other than the deposit address's owner.

**Root cause:** `_createAddressFamilyDepositAddress` does not check `depositAddressToAccount[chainId][depositAddress]`. After chain-specific keys exist, `setAddressFamily` + `createDepositAddress` for another account with the same bytes succeeds. `resolveAccount` then prefers the family mapping, so a later deposit request embeds and credits the wrong account.

**PoC:**

```bash
yarn test test/key_family_collision.test.js
```

K1 shows resolve flip + mint/credit to the claimant; K2 shows the colliding create is accepted.

**Notes for report triage:** Needs `EDITOR` (`setAddressFamily`) and `CREATE_KEY_ROLE` (normal key creation). Sequence is legitimate operator config (join a chain into a family after keys exist) plus honest key creation for another user — same class as prior key-mapping issues, but impact is wrong-account credit.

## Priority 1 — ZipperEndpoint execute/refund

```bash
yarn test test/endpoint_execute_refund.test.js
yarn test test/endpoint_execute_refund_round2.test.js
yarn test test/endpoint_execute_refund_round3.test.js
```

**Round 1–3 (H1–H35):** double mint / refund+mint / pay-twice / fee snapshots / batches / retire-in-flight / mixed ids — all pass (guards held). P1 execute/refund exhausted for Critical/High under honest roles.

## Priority 2 — ValidationBatchRouter / votes

```bash
yarn test test/validation_batch_router.test.js
```

**V1–V12:** quorum 2/3 and 1/3, replay, duplicates, non-validator, removed validator, snapshot vs live threshold, deadline, reasonCode, wrong domain, direct+router double-count — all pass. No forged/replayed/double-counted approval path found.

## Also included

- `test/funding_invariants.test.js` — FundingAccount / GuardRegistry properties
- `src/active/poc/MockApp.sol` — allowed under Immunefi `poc/` rules
