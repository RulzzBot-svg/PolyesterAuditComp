# Polyester audit hunt notes

Competition commit: `86c7854d74967dd4db5db672eb5b07cf963cd67d`

## Setup

```bash
yarn install
yarn compile
yarn test
```

Hardhat **2.26.3** + CommonJS only (no `"type": "module"`, no Hardhat 3).

## Finding lead 1 — ZipperFactoryKey family collision (High)

**Impact:** Deposit credited to a Polychain account other than the deposit address's owner.

**Root cause:** `_createAddressFamilyDepositAddress` does not check `depositAddressToAccount[chainId][depositAddress]`. After chain-specific keys exist, `setAddressFamily` + `createDepositAddress` for another account with the same bytes succeeds. `resolveAccount` then prefers the family mapping, so a later deposit request embeds and credits the wrong account.

**PoC:**

```bash
yarn test test/key_family_collision.test.js
yarn test test/key_family_setfamily_steal.test.js
```

K1/K2: colliding create. K3: `setAddressFamily` alone can flip resolve when the same bytes already exist in the family on another chain.

**Notes for report triage:** Needs `EDITOR` / `CREATE_KEY_ROLE` for normal ops. Legitimate config + honest key creation. Same class as prior key-mapping issues; impact is wrong-account credit.

## Finding lead 2 — ZipperFactoryToken route receiver accept-without-pull (Critical/High freeze)

**Impact:** Permanent freezing of zTokens on `ZipperFactoryToken` after an approved deposit execute.

**Root cause:** `_tryMintToRouteReceiver` mints to the factory, approves the route receiver, and trusts `onTokensMinted` returning `accepted=true` without checking that `zAmount` was pulled. A receiver that returns success without `transferFrom` leaves the net mint stranded. Execute marks `DISTRIBUTED`; no refund/sweep path recovers those tokens.

**PoC:**

```bash
yarn test test/route_receiver_freeze.test.js
```

**Notes for report triage:** Uses editor route-receiver config (`setAllowedRouteReceiver` / `setEndpointRouteReceiver`) with a local `src/active/poc` receiver. Scope says routes are trusted config, but also that a legitimate configuration which triggers a bug harming users stays in scope. Different root cause from lead 1 (factory mint routing vs key resolve). White-hat local Hardhat only.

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

## Options 8/9 — honest-role execute/refund freeze (post-triage bar)

Immunefi closed Lead 1 as privileged-access OOS (+ dupe #105333). Re-checked withdraw states that hold zTokens on the endpoint with honest executor/refund roles only:

```bash
yarn test test/recovery_matrix_89.test.js
```

**R89-1…6 all pass:** PROCESSING → reject+refund or failWithdraw; FULFILLING → failWithdraw or fulfill; validation-rejected → refundWithdrawRequest; no double-fulfill after DISTRIBUTED. No permanent freeze / stopped-processing Critical under honest roles found here.

**Next better bar-compatible target:** option 6 (allowed app → disallowed uAsset), or fee Medium without privileged abuse.

## Option 7 — locked fee skipped/reduced (Medium)

```bash
yarn test test/fee_medium_option7.test.js
```

**F1–F15 all pass** under honest roles: deposit mint split; lock survives live fee raise/lower; dust fee+1 wei; amount==fee rejected; maxFee cannot cut the live fee; withdraw fulfill/refund settle the locked fee in full; soft-batch execute; 1-wei fee; direct endpoint withdraw; deposit/withdraw fee maps isolated; locked recipient used after recipient change.

No Medium lead: a locked fee is not skipped or reduced on mint/payout. Zero-at-lock then raise (F9) is intended snapshot behaviour (IB3), not a skip of a locked fee.

## Option 11 — allowlist / guard coverage (High)

```bash
yarn test test/allowlist_option11.test.js
```

- **B4a, B7, C9a–c pass:** internal transfer outside the allowlist is refused; a removed destination (including a duplicated remove) is refused; approvals are bound to chainId, action selector and the exact destination list.
- **B4b observed:** with only the internal allowlist required, `withdrawTo(outsider)` succeeds and the outsider can re-deposit. Judged intended: local withdrawals are gated by the external flag only, and Intended behaviour 22 treats local withdrawal as normal. At most an Insight.
- **C8 observed:** turning the allowlist on before any guard signer exists, then calling `initializeSigner`, lets that first signer approve switching it off. Judged intended by Intended behaviour 19.

No High lead yet.

### Close look — createZToken + encoding edges

```bash
yarn test test/close_look_option11e.test.js
```

**T1–T6, E1–E3 all pass.** `createZToken` needs a CREATE_TOKEN_ROLE signature bound to the caller, chain id and deadline window; replays and case variants hit `ZTokenAlreadyExists`. Non-canonical (upper-case) EVM destinations are refused; `:tag` variants are distinct bytes and do not match each other in the allowlist; allowlist entries do not carry across chain ids, even in the same address family.

Also read line-by-line with no new lead: `ZipperFactoryKey` (retire/resolve/family fallback), `RepeatCallGuard`, `StringLib`, FundingAccount editor config (`mapZTokenToUAsset` blocks remap with outstanding pool balance), endpoint vote thresholds and `replaceWithdrawTxHash`.

### Double debit (High: one withdrawal debiting the user more than once)

```bash
yarn test test/double_debit_option11c.test.js
```

**D1–D10 all pass.** Full balance snapshots (user/pool uAsset, pool zToken, FundingAccount, wallet, endpoint, fee factory, supply, allowance) around `withdrawToChain`, delegate `withdrawToChainFrom`, `appWithdrawToChain`, zero fee, back-to-back withdrawals, fulfill / refund / fail lifecycles, overdraw, and an allowed app (`src/active/poc/MockWithdrawOnDepositApp.sol`) starting a withdrawal inside the routed-deposit callback. Every path debits exactly once; the nested withdrawal is blocked by the endpoint's `nonReentrant` and caught by FundingAccount's try/catch, leaving the deposit credit intact.

## Also included

- `test/funding_invariants.test.js` — FundingAccount / GuardRegistry properties
- `src/active/poc/MockApp.sol` — allowed under Immunefi `poc/` rules
