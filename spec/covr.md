# Covr: P2P covered call options

Covr lets anyone write a covered call on any Cardano asset, sell it as a
tradable native token, and lets whoever holds that token exercise it before
expiry. There is no oracle and no pool: every option is its own UTxO.

## Actors

| Actor | Role |
| --- | --- |
| Writer | Locks the underlying, sets the terms, receives premium and strike |
| Buyer / holder | Pays the premium, holds the option token, may exercise |
| Protocol operator | Owns the contracts-library Settings instance (can pause), receives the fee |

## Assets

- **Option token**: exactly one per option, minted under the `covr` policy.
  Its name is `blake2b_256(seed tx id ++ seed output index as 8 big-endian bytes)`,
  where the seed is a UTxO spent when the option is written, so every name is unique.
- **Underlying**: what the writer locks (any asset, including ADA).
- **Strike**: what the holder pays to exercise (any asset).
- **Premium and fee**: lovelace.

## Validator

`covr` is one multi-purpose validator: its `mint` handler is the option-token
policy and its `spend` handler guards each option UTxO, so the policy id equals
the script hash.

Parameters: `settings_policy`, `settings_token_name` (the contracts-library
Settings NFT), `fee_key` (who receives the fee), `fee_bps` (fee in basis points
of the premium).

Datum (`OptionDatum`): `writer`, `underlying`, `strike`, `premium`, `expiry`
(POSIX ms), `token_name`.

## Transactions

| Action | Redeemer | Rules |
| --- | --- | --- |
| Write | mint `Write { seed }` | Not paused; seed spent; exactly 1 token minted with the seed's name; exactly one output at the script holds it with an inline `OptionDatum` naming it; underlying, strike and premium are positive; the output holds at least the underlying; writer signs; validity range ends before expiry |
| Buy | spend `Buy` | Not paused; the option still holds its token; before expiry; exactly one continuing output at the same address with the same datum and the same value minus the token; writer receives at least the premium; fee key receives at least `premium * fee_bps / 10000` (if positive) |
| Exercise | spend `Exercise` + mint `Burn` | Option is sold (token not in the UTxO); exactly one token of this option burned; before expiry; writer receives at least the strike |
| Reclaim | spend `Reclaim` (+ mint `Burn` if unsold) | Writer signs; the whole validity range is at or after expiry; if the token is still in the UTxO it is burned |
| Cancel | spend `Cancel` + mint `Burn` | Option is unsold; writer signs; its token is burned |

Write also attaches CIP-25 (version 2) metadata under label 721 naming the option
token, e.g. "Covr Call 100 ADA @ 120 ADA", with its terms and an image, so wallets and
marketplaces display it. The metadata is informational: the validator enforces the terms
in the datum only.

Every payment to the writer and to the fee key carries the spent option's
`OutputReference` as its inline datum. This stops one payment from satisfying
two options in the same transaction (double satisfaction).

## Invariants

1. One option token per option, never re-mintable (one-shot seed).
2. Terms cannot change after Write: Buy keeps the datum byte-for-byte.
3. The underlying cannot leave the script except by Exercise (token burned,
   strike paid), Reclaim (writer, after expiry) or Cancel (writer, unsold).
4. Exercise and Reclaim never overlap in time: Exercise needs the range to end
   before `expiry`; Reclaim needs it to start at or after `expiry`.
5. The Settings pause blocks only new risk (Write, Buy). Exercise, Reclaim and
   Cancel always work, so a pause can never trap funds.

## Tests

`on-chain/validators/covr.ak` holds 44 tests: every happy path, and each
attack above failing (paused protocol, missing seed, extra mint, wrong name,
short underlying, missing signature, expired, zero premium, changed terms,
value leak, short or untagged premium, missing fee, short or wrong strike,
missing burn, double satisfaction, early reclaim, overlapping range, and more).
