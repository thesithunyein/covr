<p align="center">
  <img src="frontend/public/logo-192.png" width="96" height="96" alt="Covr logo" />
</p>

<h1 align="center">Covr</h1>

<p align="center"><b>Peer-to-peer covered call options on Cardano.</b><br />
Lock an asset, sell the right to buy it at a set price, get paid today.<br />
No oracle. No pool. Every option is its own UTxO and its own tradable token.</p>

<p align="center">
  <a href="https://covrapp.vercel.app">Live app (preprod)</a> ·
  <a href="pitch.pdf">Pitch deck</a> ·
  <a href="spec/covr.md">Specification</a> ·
  <a href="on-chain/validators/covr.ak">Validator</a> ·
  <a href="#run-it">Run it</a>
</p>

---

## At a glance

| | |
|---|---|
| **What** | Peer-to-peer covered call options: writers earn an option price on assets they keep; buyers get capped-cost upside |
| **Status** | Complete and **live on Cardano preprod**: validator, off-chain library, CLI and web app. The full lifecycle (write → buy → use) has run there between two real wallets |
| **Contract** | One Aiken validator (mint + spend), [`on-chain/validators/covr.ak`](on-chain/validators/covr.ak), specified in [`spec/covr.md`](spec/covr.md) |
| **Tests** | 45 on-chain example tests (32 of them attacks) + 14 property tests run on random inputs (1,445 checks) · off-chain unit tests · real-transaction devnet end-to-end · two-wallet browser end-to-end |
| **Template** | Built with `cardano-init --contracts-library`; the contracts-library **Settings** pause flag gates the protocol |
| **Try it** | Open [covrapp.vercel.app](https://covrapp.vercel.app) with Eternl or Lace on Preprod, or run `just test` |

## Team

| Member | Role |
|---|---|
| **Sithu Nyein** ([@thesithunyein](https://github.com/thesithunyein)), Yangon, Myanmar | Solo builder: protocol design, Aiken validator and tests, off-chain library and CLI, web app, preprod deployment |

## How Covr meets the judging criteria

| Criterion | Evidence |
|---|---|
| **Technical execution** | A single multi-purpose validator: the option-token policy and the spend guard share one script hash, so the token can only exist inside its own option. Off-chain code derives token names byte-for-byte like the validator ([test](off-chain/src/covr.test.ts)). Every action builds with MeshJS and runs on a real devnet ([test](off-chain/src/covr.integration.test.ts)). |
| **Innovation and real-world use** | Each option is a native token with CIP-25 metadata, so it shows in any wallet as *"Covr Call 100 ADA @ 120 ADA"* and can be resold; whoever holds it can exercise. No oracle and no pool. A [worked treasury example](#who-its-for) shows the yield a DAO or stake pool can earn on assets it won't sell, and the app's **fair price guide** suggests an option price from the same model. |
| **Completion** | Contract, spec, off-chain library, CLI, web app and preprod deployment are all done ([deployment](#live-on-cardano-preprod)). Nothing in the user flow is mocked: the app signs and submits real transactions through a CIP-30 wallet. |
| **Security** | Attack tests cover [32 cases](#tests), including double satisfaction, terms changed on buy, underlying leaked on buy, and exercise/reclaim overlap. Property tests then check each rule on random inputs: any short payment, any changed term, any wrong token name, and that at every moment exactly one of exercise or reclaim is possible. Planted off-by-one bugs (1 lovelace, 1 ms) are caught. Payments are tagged with the option's `OutputReference`. The pause blocks only new risk, so funds can never be trapped. [Known limits](#limits) are listed. |
| **cardano-init + ContractsLibrary** | Scaffolded with `cardano-init`, keeps its Justfiles, devnet and test layout. Uses `contracts-library-aiken` Settings on chain ([`protocol_settings.ak`](on-chain/lib/protocol_settings.ak)) and `@contracts-library/meshjs` off chain to launch, read, pause and unpause ([`settings.ts`](off-chain/src/settings.ts)). The pause is tested on the devnet. |

## The problem

Cardano has DEXs, lending and stablecoins, but almost no way for an ordinary holder to
**earn on tokens they plan to keep**, or for a trader to **buy upside with a known, capped
cost**. On other chains, covered calls fill that gap. On Cardano the options that exist are
few, mostly pooled, and the option itself is rarely something you can hold and trade.

## What Covr does

A **writer** locks an asset (ADA or any native token) and sets three terms: a **buy price**
(the strike), an **option price** (the premium) and an **end date** (the expiry). Covr mints
exactly one **option token** into the same UTxO. A **buyer** pays the option price and takes
the token. Until the end date, whoever holds the token can **use the option**: pay the buy
price, burn the token, receive the asset. If the option is not used, the writer **takes the
asset back** after the end date. An unsold option can be **cancelled** at any time.

> Alice holds 1,000 ADA, worth 500 USD today in a dollar stablecoin. She writes an option:
> anyone may buy her 1,000 ADA for 575 of that stablecoin (15% above today's price) within
> 30 days, for an option price of 30 ADA. Bob buys it. If ADA rises past 0.575 USD, Bob uses
> the option and profits; Alice still sells at a price she chose and keeps the 30 ADA. If
> not, Alice takes her 1,000 ADA back and keeps the 30 ADA.

```mermaid
stateDiagram-v2
    [*] --> Open: Write (lock + mint option token)
    Open --> Sold: Buy (premium to writer, 1% fee)
    Open --> Cancelled: Cancel (writer, burns token)
    Sold --> Exercised: Exercise before expiry (holder pays strike, burns token)
    Sold --> Reclaimed: Reclaim after expiry (writer)
    Open --> Reclaimed: Reclaim after expiry (writer, burns token)
    Cancelled --> [*]
    Exercised --> [*]
    Reclaimed --> [*]
```

### Why it is built this way

- **One option, one UTxO.** There is no shared pool, so one bad position cannot affect anyone
  else's funds. Each option is isolated by construction.
- **No oracle.** Settlement is physical: the holder pays the strike and receives the asset.
  There is no price feed to manipulate or to go stale.
- **The option is a native token.** It sits in any wallet and can be sent or sold on any DEX.
  Whoever holds it can exercise, including a second-hand buyer.
- **A pause that never traps funds.** The protocol is gated by the contracts-library
  **Settings** `pause_protocol` flag. A pause blocks only **new risk** (Write, Buy).
  Exercise, Reclaim and Cancel always work.

## Who it's for

**Treasuries and long-term holders who won't sell.** DAOs, projects and stake pool operators
hold large amounts of their own token or ADA. With Covr they earn on it every week, without
selling it, lending it out or handing it to a pool.

| Example: 1,000,000 ADA, 2-week calls written 15% above today's price | |
|---|---|
| Fair option price per period (Black-Scholes, 70% yearly volatility) | **about 1.2%** = ~11,800 ADA |
| Chance the option is used (price ends above the buy price) | **about 14%** |
| If used | the treasury sells at +15%, a price it chose, and keeps the option price |
| If not used | it takes its ADA back, keeps the option price, and can write the next one |
| Covr's revenue from this one writer | 1% of each option price, ~118 ADA per period |

These are model fair values, not promises: real option prices are set by writers and buyers,
and in periods where the option is used the writer gives up gains above the buy price. The
point is the shape of the trade: steady income for upside the holder would not have captured.

**The app suggests a fair price.** When writing an option against a token, the writer enters
what the locked asset is worth today and picks how much prices swing; the app shows the
Black-Scholes fair price in ADA and the chance the option gets used, with one click to use it.
Covr stays oracle-free: the writer supplies the price, and buyers decide what they pay.
The model is in [`off-chain/src/pricing.ts`](off-chain/src/pricing.ts) and is tested against
textbook values and the example above.

**Traders** buy upside with a known, capped cost: the most a buyer can lose is the option price.

**Builders** get a primitive to compose: an option token is a native asset with its terms in
its CIP-25 metadata, so vaults, DEX order books and marketplaces can list and settle it.

**Every option is visible in any wallet.** Each option token carries CIP-25 metadata, so
Eternl, Lace and NFT marketplaces show it as, for example, *"Covr Call 100 ADA @ 120 ADA"*
with its terms and end date: holders always see exactly what they own.

<p align="center">
  <img src="docs/option-token-in-lace.png" width="560" alt="A Covr option token in the Lace wallet on preprod: named Covr Call 100 ADA @ 120 ADA, with the Covr logo and its expiry, strike, writer and underlying as attributes" /><br />
  <sub>A real option token bought on preprod, as the Lace wallet shows it.</sub>
</p>

## Live on Cardano preprod

| | |
|---|---|
| App | https://covrapp.vercel.app |
| `covr` policy id (= script hash) | [`de09d3ca1225493fe234fbc4e5d7f17e6a70178f8129ba4517893622`](https://preprod.cardanoscan.io/tokenPolicy/de09d3ca1225493fe234fbc4e5d7f17e6a70178f8129ba4517893622) |
| `covr` script address | [`addr_test1wr0qn572zgj5j0lzxnaufewh79lx5uqh37qjnwj9z7ynvgska2pnn`](https://preprod.cardanoscan.io/address/addr_test1wr0qn572zgj5j0lzxnaufewh79lx5uqh37qjnwj9z7ynvgska2pnn) |
| Settings launch tx | [`35e7d41a…fe82b`](https://preprod.cardanoscan.io/transaction/35e7d41afcdde745519ac991f3c23b3526524cda685e9239bd2ef9f40ddfe82b) |
| First option written | [`deeb21d0…1e28c`](https://preprod.cardanoscan.io/transaction/deeb21d0a26558bc6b9b5db3789db61ebaab8b601657473b5db35b1cf491e28c) |
| Option bought by a second wallet | [`9aa7550b…5762e`](https://preprod.cardanoscan.io/transaction/9aa7550bef1a9976a3bd18f759abc4a49fbe46debfd8e5e7cdbe499b5595762e): option stays locked, 5 ADA to the writer, fee paid, token to the buyer (shown in Lace above) |
| Option used (exercised) | [`ee9b91d9…ab732`](https://preprod.cardanoscan.io/transaction/ee9b91d91a016b37d9548bff7273383dd4f1b15a67d0027ed4492dce722ab732): the holder pays the 120 ADA buy price to the writer, burns the token, receives the 100 ADA |
| Option on a token | [`f75cc12f…c782b`](https://preprod.cardanoscan.io/transaction/f75cc12fec9b7954add4d4d1688b4cb95960d709844c4789bf8831386ddc782b): 100 ADA locked, buy price 60 tUSD (a test token minted with `mint-test-token`), 1 month, option price 4.59 ADA as suggested by the fair price guide |
| Protocol fee | 1% of the option price, to `c3350943…cb7080` |

**Used end to end on preprod.** Through the web app, one wallet wrote options and a second
wallet bought them, received the option token (shown above in Lace) and used an option:
it paid the 120 ADA buy price and received the 100 ADA. The writer received the 5 ADA option
price on the buy and the 120 ADA on exercise. Every step is a real transaction at the script
address above.

The first preprod options use ADA on both sides because it is the cheapest way to test
every path. ADA for ADA carries no price risk, so a real option names a token on one side,
as in the Alice example above and the tUSD option in the table. The validator treats every asset the same way, and its own
tests use a stablecoin-style buy price (80 tUSD for 100 ADA).

The deployment is recorded in [`off-chain/settings.json`](off-chain/settings.json) (the
Settings instance) and [`off-chain/covr.json`](off-chain/covr.json) (the fee). Both hold only
public data. The script parameters are the Settings NFT, the fee key and the fee rate, so the
address above is reproducible from those two files and the blueprint.

## How the validator works

[`on-chain/validators/covr.ak`](on-chain/validators/covr.ak) is a single multi-purpose
validator: its `mint` handler is the option-token policy and its `spend` handler guards
each option. The full rules are in [`spec/covr.md`](spec/covr.md).

| Action | Redeemer | Enforced on chain |
|---|---|---|
| **Write** | mint `Write { seed }` | Not paused · seed UTxO spent · exactly 1 token minted, name = `blake2b_256(seed tx id ++ index)` · one script output holds it with a valid inline datum · amounts positive · underlying present · writer signs · valid only before expiry |
| **Buy** | spend `Buy` | Not paused · option unsold · before expiry · one continuing output, same address, **same datum**, same value minus the token · writer paid ≥ premium · fee key paid ≥ fee |
| **Exercise** | spend `Exercise` + mint `Burn` | Option sold · exactly this token burned · validity range ends before expiry · writer paid ≥ strike |
| **Reclaim** | spend `Reclaim` (+ `Burn` if unsold) | Writer signs · validity range starts at or after expiry · token burned if still locked |
| **Cancel** | spend `Cancel` + mint `Burn` | Option unsold · writer signs · token burned |

**Double satisfaction.** Every premium, fee and strike payment carries the spent option's
`OutputReference` as its inline datum, and the validator only accepts a payment tagged for
its own option. One payment can never settle two options in the same transaction.

**Exercise and Reclaim never overlap.** Exercise needs the whole validity range before
`expiry`; Reclaim needs it at or after `expiry`. There is no moment where both are possible.

## Tests

| Layer | What | Where | Result |
|---|---|---|---|
| On-chain | **45 Aiken tests**: every happy path and every attack below | `on-chain/validators/covr.ak` | 45 / 45 pass |
| On-chain properties | **14 property tests**, 100 random inputs each (1,400 checks): exactly one of exercise / reclaim possible at any moment (half the samples within 10 ms of expiry) · any short premium, fee or strike rejected · any overpayment accepted · any changed term on buy rejected · any wrong token name rejected · a payment tagged for any other option rejected · distinct seeds give distinct 32-byte names · fee always between 0 and the premium. Checked against planted off-by-one bugs (1 lovelace, 1 ms): both caught | `on-chain/validators/covr.ak` | pass |
| Off-chain unit | Token names match the validator byte for byte, fee maths, datum round-trip, script derivation, status logic, CIP-25 metadata within ledger limits; the fair price model against textbook Black-Scholes values | `off-chain/src/covr.test.ts`, `pricing.test.ts` | pass |
| Devnet end-to-end | Real transactions on a Yaci DevKit devnet: Write (with its metadata checked on chain) → Buy → Exercise, Write → Cancel, Write → Buy → expiry → Reclaim, and the pause (Write/Buy refused, Exercise/Cancel still work) | `off-chain/src/covr.integration.test.ts` | pass |
| Browser end-to-end | Two people with separate CIP-30 wallets click through the web app: write → buy → use, write → cancel | `frontend/e2e/app.e2e.mjs` | pass |

Attacks covered by the on-chain tests: protocol paused · missing Settings reference · seed
not spent · two tokens minted · wrong token name · short underlying · missing writer
signature · already expired · zero premium · token not locked at the script · burn handler
used to mint · buy while paused · buy after expiry · short premium · missing fee · untagged
premium · **terms changed on buy** · **underlying leaked on buy** · buy of a sold option ·
exercise after expiry · short strike · wrong strike asset · exercise without burning ·
exercise of an unsold option · **double satisfaction** · reclaim before expiry · reclaim with a
range that straddles expiry · reclaim by someone else · reclaim of an unsold option without
burning · cancel after sale · cancel by someone else · cancel without burning.

## Run it

**Prerequisites:** [`just`](https://just.systems), Node.js 22+, Aiken v1.1.24
(`npm i -g @aiken-lang/aikup && aikup install v1.1.24`), and for the devnet tests
[Yaci DevKit](https://devkit.yaci.xyz) (`npm i -g @bloxbean/yaci-devkit@0.12`, Linux x64 or
macOS arm64). `cardano-init doctor` checks all of them.

```sh
just build      # compile the validator, bundle the blueprint, build the off-chain library
just test       # on-chain tests, off-chain tests, then a throwaway devnet + end-to-end run
just frontend   # the web app at http://localhost:5173
```

`just test` starts its own devnet, runs every test against it and tears it down; without
Yaci DevKit the devnet step skips and the rest still runs.

### Web app

```sh
cp frontend/.env.example frontend/.env.local   # set VITE_PROVIDER_URL (Demeter or Blockfrost, preprod)
just frontend
```

Connect a CIP-30 wallet (Eternl, Lace) set to Preprod. **Market** lists options for sale,
**Write** creates one, **Portfolio** shows options you own (use them) and options you wrote
(cancel or take back). The app reads the deployment from `off-chain/settings.json` and
`off-chain/covr.json`.

### Command line

```sh
cp off-chain/.env.example off-chain/.env.local  # MNEMONIC + DEMETER_API_KEY (never committed)
# CARDANO_NETWORK=preprod in ./.env

just -f off-chain/Justfile settings-init         # launch the Settings instance (pause control)
just -f off-chain/Justfile covr-init 100         # bind Covr to it with a 1% fee
just -f off-chain/Justfile covr-write lovelace 100000000 lovelace 120000000 5000000 10080
just -f off-chain/Justfile covr-list
just -f off-chain/Justfile covr-buy <token>      # also: covr-exercise, covr-reclaim, covr-cancel
just -f off-chain/Justfile pause                 # and unpause
just -f off-chain/Justfile mint-test-token        # 1,000,000 tUSD to write options on
```

Assets are `lovelace` or a unit (policy id + hex asset name). The last `covr-write` argument
is minutes until expiry.

## Project layout

```
on-chain/validators/covr.ak       the validator, its 45 tests and 14 property tests
on-chain/lib/protocol_settings.ak reads the contracts-library Settings pause flag
spec/covr.md                      the protocol specification
off-chain/src/covr.ts             CovrContract: write, buy, exercise, reclaim, cancel, list
off-chain/src/pricing.ts          fair price guide (Black-Scholes), used by the web app
off-chain/src/settings.ts         Settings instance: launch, read, pause, unpause
off-chain/src/cli.ts              the command line
frontend/                         the web app (Vite, TypeScript, Mesh)
devnet/                           Yaci DevKit devnet for the end-to-end tests
blueprint/plutus.json             the compiled validator (CIP-57)
```

## How Covr compares

Options already exist on Cardano. [Strike Finance](https://github.com/strike-finance) is an
open-source derivatives protocol offering options, forwards and perpetuals. Earlier options
projects such as [OptionFlow](https://u.today/cardano-ada-welcomes-first-crypto-options-exchange-what-to-know)
and a [Genius Yield prototype](https://projectcatalyst.io/funds/12/cardano-use-cases-product/genius-yield-or-options-trading-platform-on-cardano)
stayed at the testnet or prototype stage.

Covr does not try to be a trading venue. It is a small, auditable primitive: **one option,
one UTxO, one token**, written by anyone on any asset, with no oracle, no pool and no
off-chain matching. That makes it a building block. Vaults, structured products and DEX
order books can hold, list and settle Covr option tokens without asking Covr for anything.

## Business model

Covr takes a **1% fee on every option price** paid, set at deployment and enforced by the
validator. Revenue grows with the volume of options sold, with no liquidity to bootstrap
and no treasury at risk. At the fair values above, 10M ADA kept under rolling 2-week calls
pays ~3.1M ADA a year in option prices, and ~31,000 ADA a year to Covr.

Natural next steps: cash-secured puts (the mirror image), a vault that writes covered calls on deposited ADA every week, and listing option tokens on DEXs.

## FAQ

**What happens if nobody buys my option?**
Nothing is lost. Cancel it at any time to get the asset back and burn the token, or take it
back after the end date.

**What if the price rises far above the buy price?**
The holder will use the option, so the writer sells at the buy price they chose and keeps the
option price. They give up gains above the buy price. That is the trade a covered call makes:
income now in exchange for capped upside.

**What is the most a buyer can lose?**
What they paid: the option price, the 1% fee on it and the network fee. If the option is not
worth using, the buyer simply does not use it.

**Can an option be resold?**
Yes. It is a native token, so it can be sent, sold on a DEX or held in any wallet. Whoever
holds it at the time can exercise; the validator checks the token, not the original buyer.

**Who holds the locked assets?**
No one. Each option is its own UTxO at the `covr` script address. Only the validator rules
can move it; there is no admin key that can take funds.

**What if Covr is paused, or the website goes down?**
A pause blocks only Write and Buy; Exercise, Reclaim and Cancel always work. The contract
does not depend on the website: the [CLI](#command-line) and the off-chain library build every
action, and the web app can be run locally from this repository.

**Why no price oracle?**
Settlement is physical: the holder pays the buy price and receives the asset. The holder
decides whether that is worth doing, so the contract never needs to know the market price.
There is no feed to manipulate or to go stale.

**Is it audited?**
Not yet. The validator is covered by 45 tests (32 of them attacks) and 14 property tests on random inputs, plus end-to-end tests on a
devnet and in the browser. See [Limits](#limits).

## Limits

- Not audited. The contracts-library dependency is pre-release (v0.x).
- The fair price guide is a model estimate, not a market quote, and needs the writer to enter today's price (there is no oracle).
- Fees below the minimum UTxO value are rounded up to it (about 1 ADA) by the off-chain
  code; the validator only requires the fee as a minimum.
- The web app's provider key is visible to visitors (normal for a browser app on testnet).

## Built with

Generated with [cardano-init](https://github.com/input-output-hk/cardano-init) using the
contracts-library template, then the template's gift-card example was replaced by Covr.
Uses [contracts-library](https://github.com/input-output-hk/contracts-library) (Settings),
[Aiken](https://aiken-lang.org) and its stdlib, [MeshJS](https://meshjs.dev),
[Yaci DevKit](https://devkit.yaci.xyz), [Vite](https://vite.dev), the
[Geist](https://vercel.com/font) font and [Playwright](https://playwright.dev) for the
browser tests. Everything else in this repository was written for Covr.

## License

[MIT](LICENSE)
