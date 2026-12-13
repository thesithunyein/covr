use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash, blake2b_256}
use aiken/fuzz
use aiken/interval
use cardano/address.{Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId, from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use helpers.{
  mock_input, mock_output_reference, test_settings_policy,
  test_settings_token_name, with_settings,
}
use protocol_settings

// Covr: peer-to-peer covered call options on Cardano.
//
// One multi-purpose validator is both the option-token minting policy and the
// spending script that holds each option's locked tokens, so the policy id and
// the script hash are the same value.
//
// Lifecycle (see spec/covr.md):
//   Write    writer locks the underlying, mints one option token kept in the UTxO
//   Buy      buyer pays the premium (+ protocol fee) and takes the option token
//   Exercise token holder burns the token, pays the strike, takes the underlying
//   Reclaim  after expiry, the writer takes the underlying back
//   Cancel   while unsold, the writer burns the token and takes everything back
//
// The contracts-library Settings `pause_protocol` flag blocks Write and Buy
// only. Exercise, Reclaim and Cancel always work, so a pause can never trap
// anyone's funds.

// --------------------------------- TYPES --------------------------------------

/// An amount of one asset. Lovelace is policy_id "" and asset_name "".
pub type Asset {
  policy_id: PolicyId,
  asset_name: AssetName,
  amount: Int,
}

/// The terms of one option, stored inline in its UTxO.
pub type OptionDatum {
  /// Who wrote the option; receives the premium and the strike.
  writer: VerificationKeyHash,
  /// What is locked and delivered on exercise.
  underlying: Asset,
  /// What the holder pays the writer to exercise.
  strike: Asset,
  /// Lovelace the buyer pays the writer for the option token.
  premium: Int,
  /// POSIX time (ms). Exercise must happen strictly before it; Reclaim at or after.
  expiry: Int,
  /// The option token's asset name under this script's policy.
  token_name: AssetName,
}

pub type MintAction {
  /// Write a new option, seeded by a UTxO the transaction spends.
  Write { seed: OutputReference }
  /// Burn option tokens (Exercise, Reclaim or Cancel enforce the context).
  Burn
}

pub type SpendAction {
  Buy
  Exercise
  Reclaim
  Cancel
}

// -------------------------------- HELPERS -------------------------------------

/// The unique option-token name for a seed UTxO:
/// blake2b_256(seed transaction id ++ seed output index as 8 big-endian bytes).
pub fn token_name_for(seed: OutputReference) -> AssetName {
  builtin.append_bytearray(
    seed.transaction_id,
    builtin.integer_to_bytearray(True, 8, seed.output_index),
  )
    |> blake2b_256
}

fn quantity(value: Assets, asset: Asset) -> Int {
  assets.quantity_of(value, asset.policy_id, asset.asset_name)
}

fn pays_to_key(output: Output, key: VerificationKeyHash) -> Bool {
  output.address.payment_credential == VerificationKey(key)
}

/// True when some output pays `key` at least `amount` of `asset`, tagged with
/// `tag` as its inline datum. The tag stops one payment from satisfying two
/// options at once (double satisfaction).
fn paid(
  outputs: List<Output>,
  key: VerificationKeyHash,
  asset: Asset,
  tag: OutputReference,
) -> Bool {
  let tag_data: Data = tag
  list.any(
    outputs,
    fn(o) {
      pays_to_key(o, key) && quantity(o.value, asset) >= asset.amount && o.datum == InlineDatum(
        tag_data,
      )
    },
  )
}

fn lovelace(amount: Int) -> Asset {
  Asset { policy_id: assets.ada_policy_id, asset_name: assets.ada_asset_name, amount }
}

/// The protocol fee on a premium, in lovelace.
pub fn fee_for(premium: Int, fee_bps: Int) -> Int {
  premium * fee_bps / 10_000
}

fn signed_by(tx: Transaction, key: VerificationKeyHash) -> Bool {
  list.has(tx.extra_signatories, key)
}

fn burns_one(tx: Transaction, policy_id: PolicyId, name: AssetName) -> Bool {
  assets.quantity_of(tx.mint, policy_id, name) == -1
}

// ------------------------------- VALIDATOR ------------------------------------

/// Parameters:
/// - settings_policy / settings_token_name: the contracts-library Settings NFT
///   whose `pause_protocol` flag gates Write and Buy.
/// - fee_key: who receives the protocol fee.
/// - fee_bps: the protocol fee in basis points of the premium (100 = 1%).
validator covr(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  fee_key: VerificationKeyHash,
  fee_bps: Int,
) {
  mint(action: MintAction, policy_id: PolicyId, tx: Transaction) {
    when action is {
      Write { seed } -> {
        let settings =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let name = token_name_for(seed)
        // Exactly one token of this policy is minted, with the seed's name.
        expect [Pair(minted_name, 1)] =
          tx.mint |> assets.tokens(policy_id) |> dict.to_pairs()
        // The seed is spent, so this name can never be minted again.
        expect Some(_) =
          list.find(tx.inputs, fn(i) { i.output_reference == seed })
        // Exactly one output at this script holds the new token.
        expect [option_output] =
          list.filter(
            tx.outputs,
            fn(o) {
              o.address.payment_credential == Script(policy_id) && assets.quantity_of(
                o.value,
                policy_id,
                name,
              ) == 1
            },
          )
        expect InlineDatum(raw) = option_output.datum
        expect datum: OptionDatum = raw
        and {
          !settings.pause_protocol,
          minted_name == name,
          datum.token_name == name,
          datum.underlying.amount > 0,
          datum.strike.amount > 0,
          datum.premium > 0,
          quantity(option_output.value, datum.underlying) >= datum.underlying.amount,
          signed_by(tx, datum.writer),
          interval.is_entirely_before(tx.validity_range, datum.expiry),
        }
      }
      // Burning is only ever a reduction; the spend side checks the context.
      Burn ->
        tx.mint
          |> assets.tokens(policy_id)
          |> dict.values()
          |> list.all(fn(q) { q < 0 })
    }
  }

  spend(
    datum: Option<OptionDatum>,
    action: SpendAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(d) = datum
    expect Some(own_input) =
      list.find(tx.inputs, fn(i) { i.output_reference == own_ref })
    let own_address = own_input.output.address
    expect Script(own_hash) = own_address.payment_credential
    let holds_token =
      assets.quantity_of(own_input.output.value, own_hash, d.token_name) == 1
    when action is {
      Buy -> {
        let settings =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let d_data: Data = d
        // The option stays locked, unchanged except that the token leaves.
        expect [continuing] =
          list.filter(
            tx.outputs,
            fn(o) { o.address == own_address && o.datum == InlineDatum(d_data) },
          )
        let expected_value =
          assets.merge(
            own_input.output.value,
            assets.from_asset(own_hash, d.token_name, -1),
          )
        let fee = fee_for(d.premium, fee_bps)
        and {
          !settings.pause_protocol,
          holds_token,
          interval.is_entirely_before(tx.validity_range, d.expiry),
          continuing.value == expected_value,
          paid(tx.outputs, d.writer, lovelace(d.premium), own_ref),
          or {
            fee <= 0,
            paid(tx.outputs, fee_key, lovelace(fee), own_ref),
          },
        }
      }
      Exercise -> and {
          !holds_token,
          burns_one(tx, own_hash, d.token_name),
          interval.is_entirely_before(tx.validity_range, d.expiry),
          paid(tx.outputs, d.writer, d.strike, own_ref),
        }
      Reclaim -> and {
          signed_by(tx, d.writer),
          // At or after expiry: the whole validity range starts at or after it.
          interval.is_entirely_after(tx.validity_range, d.expiry - 1),
          or {
            !holds_token,
            burns_one(tx, own_hash, d.token_name),
          },
        }
      Cancel -> and {
          holds_token,
          signed_by(tx, d.writer),
          burns_one(tx, own_hash, d.token_name),
        }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// Fixtures: 100 ADA locked, strike 80 tUSD, premium 5 ADA, 1% fee, expiry t=1_000_000.


const writer: ByteArray =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const buyer: ByteArray =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const fee_key: ByteArray =
  #"fefefefefefefefefefefefefefefefefefefefefefefefefefefefe"

const own: ByteArray =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const tusd: ByteArray =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const fee_bps = 100

const expiry = 1_000_000

const seed = OutputReference {
  transaction_id: #"0101010101010101010101010101010101010101010101010101010101010101",
  output_index: 0,
}

const option_ref = OutputReference {
  transaction_id: #"0202020202020202020202020202020202020202020202020202020202020202",
  output_index: 0,
}

fn name() -> AssetName {
  token_name_for(seed)
}

fn terms() -> OptionDatum {
  OptionDatum {
    writer,
    underlying: lovelace(100_000_000),
    strike: Asset { policy_id: tusd, asset_name: "tUSD", amount: 80 },
    premium: 5_000_000,
    expiry,
    token_name: name(),
  }
}

fn script_address() -> address.Address {
  address.from_script(own)
}

fn locked(with_token: Bool) -> Assets {
  let base = from_lovelace(100_000_000)
  if with_token {
    assets.add(base, own, name(), 1)
  } else {
    base
  }
}

fn option_output(value: Assets, d: OptionDatum) -> Output {
  let raw: Data = d
  Output {
    address: script_address(),
    value,
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

fn option_input(with_token: Bool) -> transaction.Input {
  transaction.Input {
    output_reference: option_ref,
    output: option_output(locked(with_token), terms()),
  }
}

fn pay(key: ByteArray, value: Assets, tag: OutputReference) -> Output {
  let raw: Data = tag
  Output {
    address: address.from_verification_key(key),
    value,
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

fn before_expiry() -> interval.Interval {
  interval.between(0, expiry - 1_000)
}

fn after_expiry() -> interval.Interval {
  interval.after(expiry)
}

fn run_mint(action: MintAction, tx: Transaction) -> Bool {
  covr.mint(
    test_settings_policy,
    test_settings_token_name,
    fee_key,
    fee_bps,
    action,
    own,
    tx,
  )
}

fn run_spend(action: SpendAction, tx: Transaction) -> Bool {
  covr.spend(
    test_settings_policy,
    test_settings_token_name,
    fee_key,
    fee_bps,
    Some(terms()),
    action,
    option_ref,
    tx,
  )
}

// ---- Write ----

fn write_tx(
  minted: Assets,
  out: Output,
  signers: List<ByteArray>,
  range: interval.Interval,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_input(seed)],
    outputs: [out],
    mint: minted,
    extra_signatories: signers,
    validity_range: range,
  }
}

fn good_write() -> Transaction {
  write_tx(
    from_asset(own, name(), 1),
    option_output(locked(True), terms()),
    [writer],
    before_expiry(),
  )
    |> with_settings(False)
}

test write_succeeds() {
  run_mint(Write { seed }, good_write())
}

test write_fails_when_paused() fail {
  run_mint(
    Write { seed },
    write_tx(
      from_asset(own, name(), 1),
      option_output(locked(True), terms()),
      [writer],
      before_expiry(),
    )
      |> with_settings(True),
  )
}

test write_fails_without_settings_reference() fail {
  run_mint(
    Write { seed },
    write_tx(
      from_asset(own, name(), 1),
      option_output(locked(True), terms()),
      [writer],
      before_expiry(),
    ),
  )
}

test write_fails_without_spending_seed() fail {
  run_mint(
    Write { seed },
    Transaction { ..good_write(), inputs: [mock_input(mock_output_reference(7))] },
  )
}

test write_fails_minting_two_tokens() fail {
  run_mint(
    Write { seed },
    Transaction { ..good_write(), mint: from_asset(own, name(), 2) },
  )
}

test write_fails_with_wrong_token_name() fail {
  run_mint(
    Write { seed },
    Transaction { ..good_write(), mint: from_asset(own, "fake", 1) },
  )
}

test write_fails_when_underlying_is_short() fail {
  let short = assets.add(from_lovelace(99_000_000), own, name(), 1)
  run_mint(
    Write { seed },
    Transaction { ..good_write(), outputs: [option_output(short, terms())] },
  )
}

test write_fails_without_writer_signature() fail {
  run_mint(
    Write { seed },
    Transaction { ..good_write(), extra_signatories: [buyer] },
  )
}

test write_fails_when_already_expired() fail {
  run_mint(
    Write { seed },
    Transaction { ..good_write(), validity_range: after_expiry() },
  )
}

test write_fails_with_zero_premium() fail {
  let bad = OptionDatum { ..terms(), premium: 0 }
  run_mint(
    Write { seed },
    Transaction { ..good_write(), outputs: [option_output(locked(True), bad)] },
  )
}

test write_fails_when_token_not_locked_at_script() fail {
  let elsewhere =
    Output {
      ..option_output(locked(True), terms()),
      address: address.from_verification_key(writer),
    }
  run_mint(Write { seed }, Transaction { ..good_write(), outputs: [elsewhere] })
}

test burn_succeeds() {
  run_mint(Burn, Transaction { ..placeholder, mint: from_asset(own, name(), -1) })
}

test burn_fails_when_minting() fail {
  run_mint(Burn, Transaction { ..placeholder, mint: from_asset(own, name(), 1) })
}

// ---- Buy ----

fn good_buy() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [option_input(True)],
    outputs: [
      option_output(locked(False), terms()),
      pay(writer, from_lovelace(5_000_000), option_ref),
      pay(fee_key, from_lovelace(50_000), option_ref),
      Output {
        address: address.from_verification_key(buyer),
        value: assets.add(from_lovelace(2_000_000), own, name(), 1),
        datum: NoDatum,
        reference_script: None,
      },
    ],
    validity_range: before_expiry(),
  }
    |> with_settings(False)
}

fn buy_with_outputs(outputs: List<Output>) -> Transaction {
  Transaction { ..good_buy(), outputs: outputs }
}

test buy_succeeds() {
  run_spend(Buy, good_buy())
}

test buy_fails_when_paused() fail {
  run_spend(Buy, good_buy() |> with_settings(True))
}

test buy_fails_after_expiry() fail {
  run_spend(Buy, Transaction { ..good_buy(), validity_range: after_expiry() })
}

test buy_fails_when_premium_is_short() fail {
  run_spend(
    Buy,
    buy_with_outputs(
      [
        option_output(locked(False), terms()),
        pay(writer, from_lovelace(4_999_999), option_ref),
        pay(fee_key, from_lovelace(50_000), option_ref),
      ],
    ),
  )
}

test buy_fails_without_protocol_fee() fail {
  run_spend(
    Buy,
    buy_with_outputs(
      [
        option_output(locked(False), terms()),
        pay(writer, from_lovelace(5_000_000), option_ref),
      ],
    ),
  )
}

test buy_fails_when_premium_is_untagged() fail {
  run_spend(
    Buy,
    buy_with_outputs(
      [
        option_output(locked(False), terms()),
        pay(writer, from_lovelace(5_000_000), mock_output_reference(5)),
        pay(fee_key, from_lovelace(50_000), option_ref),
      ],
    ),
  )
}

test buy_fails_when_terms_are_changed() fail {
  let cheaper =
    OptionDatum {
      ..terms(),
      strike: Asset { policy_id: tusd, asset_name: "tUSD", amount: 1 },
    }
  run_spend(
    Buy,
    buy_with_outputs(
      [
        option_output(locked(False), cheaper),
        pay(writer, from_lovelace(5_000_000), option_ref),
        pay(fee_key, from_lovelace(50_000), option_ref),
      ],
    ),
  )
}

test buy_fails_when_underlying_leaks() fail {
  run_spend(
    Buy,
    buy_with_outputs(
      [
        option_output(from_lovelace(90_000_000), terms()),
        pay(writer, from_lovelace(5_000_000), option_ref),
        pay(fee_key, from_lovelace(50_000), option_ref),
      ],
    ),
  )
}

test buy_fails_when_already_sold() fail {
  run_spend(Buy, Transaction { ..good_buy(), inputs: [option_input(False)] })
}

// ---- Exercise ----

fn good_exercise() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [option_input(False)],
    outputs: [pay(writer, from_asset(tusd, "tUSD", 80), option_ref)],
    mint: from_asset(own, name(), -1),
    validity_range: before_expiry(),
  }
}

test exercise_succeeds() {
  run_spend(Exercise, good_exercise())
}

test exercise_succeeds_while_paused() {
  run_spend(Exercise, good_exercise() |> with_settings(True))
}

test exercise_fails_after_expiry() fail {
  run_spend(
    Exercise,
    Transaction { ..good_exercise(), validity_range: after_expiry() },
  )
}

test exercise_fails_when_strike_is_short() fail {
  run_spend(
    Exercise,
    Transaction {
      ..good_exercise(),
      outputs: [pay(writer, from_asset(tusd, "tUSD", 79), option_ref)],
    },
  )
}

test exercise_fails_with_wrong_strike_asset() fail {
  run_spend(
    Exercise,
    Transaction {
      ..good_exercise(),
      outputs: [pay(writer, from_asset(own, "tUSD", 80), option_ref)],
    },
  )
}

test exercise_fails_without_burning_token() fail {
  run_spend(Exercise, Transaction { ..good_exercise(), mint: assets.zero })
}

test exercise_fails_while_unsold() fail {
  run_spend(Exercise, Transaction { ..good_exercise(), inputs: [option_input(True)] })
}

test exercise_fails_when_payment_belongs_to_another_option() fail {
  // Double satisfaction: a strike payment tagged for a different option.
  run_spend(
    Exercise,
    Transaction {
      ..good_exercise(),
      outputs: [
        pay(writer, from_asset(tusd, "tUSD", 80), mock_output_reference(3)),
      ],
    },
  )
}

// ---- Reclaim ----

fn good_reclaim() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [option_input(False)],
    extra_signatories: [writer],
    validity_range: after_expiry(),
  }
}

test reclaim_succeeds_after_expiry() {
  run_spend(Reclaim, good_reclaim())
}

test reclaim_succeeds_while_paused() {
  run_spend(Reclaim, good_reclaim() |> with_settings(True))
}

test reclaim_fails_before_expiry() fail {
  run_spend(
    Reclaim,
    Transaction { ..good_reclaim(), validity_range: before_expiry() },
  )
}

test reclaim_fails_when_range_overlaps_expiry() fail {
  run_spend(
    Reclaim,
    Transaction {
      ..good_reclaim(),
      validity_range: interval.between(expiry - 1, expiry + 1_000),
    },
  )
}

test reclaim_fails_without_writer_signature() fail {
  run_spend(Reclaim, Transaction { ..good_reclaim(), extra_signatories: [buyer] })
}

test reclaim_of_unsold_option_requires_burn() fail {
  run_spend(Reclaim, Transaction { ..good_reclaim(), inputs: [option_input(True)] })
}

test reclaim_of_unsold_option_succeeds_with_burn() {
  run_spend(
    Reclaim,
    Transaction {
      ..good_reclaim(),
      inputs: [option_input(True)],
      mint: from_asset(own, name(), -1),
    },
  )
}

// ---- Cancel ----

fn good_cancel() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [option_input(True)],
    mint: from_asset(own, name(), -1),
    extra_signatories: [writer],
  }
}

test cancel_succeeds() {
  run_spend(Cancel, good_cancel())
}

test cancel_succeeds_while_paused() {
  run_spend(Cancel, good_cancel() |> with_settings(True))
}

test cancel_fails_after_sold() fail {
  run_spend(Cancel, Transaction { ..good_cancel(), inputs: [option_input(False)] })
}

test cancel_fails_without_writer_signature() fail {
  run_spend(Cancel, Transaction { ..good_cancel(), extra_signatories: [buyer] })
}

test cancel_fails_without_burning_token() fail {
  run_spend(Cancel, Transaction { ..good_cancel(), mint: assets.zero })
}

// ---- Helpers ----

test token_name_is_unique_per_output_index() {
  token_name_for(seed) != token_name_for(OutputReference { ..seed, output_index: 1 })
}

test fee_is_one_percent_of_premium() {
  fee_for(5_000_000, 100) == 50_000
}

// The off-chain code (off-chain/src/covr.test.ts) checks the same two values.
test token_name_matches_off_chain_derivation() {
  and {
    token_name_for(seed) == #"beacea6e06f26720f76773dad2c9ef2cace2b8914c6bdd4b6ec956a527f817f9",
    token_name_for(
      OutputReference {
        transaction_id: #"abababababababababababababababababababababababababababababababab",
        output_index: 7,
      },
    ) == #"9abebc9dfb5819fc04fdc74cef430436ec9a1ba841ceec1dabc63615714c6778",
  }
}

// ---- Property tests ----
// Each runs against 100 random inputs (aiken check --max-success raises it).
// Where an example test above checks one bad value, these check them all.

fn any_seed() -> Fuzzer<OutputReference> {
  fuzz.map2(
    fuzz.bytearray_fixed(32),
    fuzz.int_between(0, 65_535),
    fn(transaction_id, output_index) {
      OutputReference { transaction_id, output_index }
    },
  )
}

/// Half the samples land within 10 ms of expiry, where off-by-one bugs live.
fn near_expiry(lo: Int, hi: Int, wide: Fuzzer<Int>) -> Fuzzer<Int> {
  fuzz.either(fuzz.int_between(lo, hi), wide)
}

fn exercise_at(t: Int) -> Transaction {
  Transaction { ..good_exercise(), validity_range: interval.between(t, t) }
}

fn reclaim_at(t: Int) -> Transaction {
  Transaction { ..good_reclaim(), validity_range: interval.between(t, t) }
}

/// At every moment exactly one of Exercise and Reclaim is possible: the
/// holder's window ends where the writer's begins, with no gap and no overlap.
test prop_exercise_xor_reclaim_at_any_time(
  t via near_expiry(999_990, 1_000_010, fuzz.int_between(0, 2_000_000)),
) {
  run_spend(Exercise, exercise_at(t)) != run_spend(Reclaim, reclaim_at(t))
}

test prop_exercise_any_time_before_expiry(
  end via near_expiry(999_990, 999_999, fuzz.int_between(0, 999_999)),
) {
  run_spend(
    Exercise,
    Transaction { ..good_exercise(), validity_range: interval.between(0, end) },
  )
}

test prop_exercise_rejected_if_range_reaches_expiry(
  end via near_expiry(
    1_000_000,
    1_000_010,
    fuzz.int_between(1_000_000, 100_000_000),
  ),
) fail {
  run_spend(
    Exercise,
    Transaction { ..good_exercise(), validity_range: interval.between(0, end) },
  )
}

test prop_reclaim_rejected_if_range_starts_before_expiry(
  start via near_expiry(999_990, 999_999, fuzz.int_between(0, 999_999)),
) fail {
  run_spend(
    Reclaim,
    Transaction { ..good_reclaim(), validity_range: interval.after(start) },
  )
}

test prop_buy_rejects_any_short_premium(
  short via fuzz.int_between(1, 5_000_000),
) fail {
  run_spend(
    Buy,
    buy_with_outputs(
      [
        option_output(locked(False), terms()),
        pay(writer, from_lovelace(5_000_000 - short), option_ref),
        pay(fee_key, from_lovelace(50_000), option_ref),
      ],
    ),
  )
}

test prop_buy_rejects_any_short_fee(short via fuzz.int_between(1, 50_000)) fail {
  run_spend(
    Buy,
    buy_with_outputs(
      [
        option_output(locked(False), terms()),
        pay(writer, from_lovelace(5_000_000), option_ref),
        pay(fee_key, from_lovelace(50_000 - short), option_ref),
      ],
    ),
  )
}

test prop_buy_accepts_any_overpayment(
  extra via fuzz.int_between(0, 1_000_000_000),
) {
  run_spend(
    Buy,
    buy_with_outputs(
      [
        option_output(locked(False), terms()),
        pay(writer, from_lovelace(5_000_000 + extra), option_ref),
        pay(fee_key, from_lovelace(50_000 + extra), option_ref),
      ],
    ),
  )
}

/// The buyer cannot rewrite any term of the option it leaves behind.
test prop_buy_rejects_any_changed_term(
  changed via fuzz.tuple(
    fuzz.int_between(0, 3),
    fuzz.int_between(0, 1_000_000_000_000),
  ),
) fail {
  let (field, n) = changed
  let t = terms()
  let edited = when field is {
    0 -> OptionDatum { ..t, premium: n }
    1 -> OptionDatum { ..t, expiry: n }
    2 -> OptionDatum { ..t, strike: Asset { ..t.strike, amount: n } }
    _ -> OptionDatum { ..t, underlying: Asset { ..t.underlying, amount: n } }
  }
  expect edited != t
  run_spend(
    Buy,
    buy_with_outputs(
      [
        option_output(locked(False), edited),
        pay(writer, from_lovelace(5_000_000), option_ref),
        pay(fee_key, from_lovelace(50_000), option_ref),
      ],
    ),
  )
}

test prop_exercise_rejects_any_short_strike(
  short via fuzz.int_between(1, 80),
) fail {
  run_spend(
    Exercise,
    Transaction {
      ..good_exercise(),
      outputs: [pay(writer, from_asset(tusd, "tUSD", 80 - short), option_ref)],
    },
  )
}

/// A strike payment tagged for any other option never settles this one.
test prop_exercise_rejects_payment_for_any_other_option(
  other via any_seed(),
) fail {
  expect other != option_ref
  run_spend(
    Exercise,
    Transaction {
      ..good_exercise(),
      outputs: [pay(writer, from_asset(tusd, "tUSD", 80), other)],
    },
  )
}

test prop_write_rejects_any_other_token_name(
  other via fuzz.bytearray_fixed(32),
) fail {
  expect other != name()
  let t = OptionDatum { ..terms(), token_name: other }
  run_mint(
    Write { seed },
    write_tx(
      from_asset(own, other, 1),
      option_output(assets.add(from_lovelace(100_000_000), own, other, 1), t),
      [writer],
      before_expiry(),
    )
      |> with_settings(False),
  )
}

test prop_token_names_differ_for_different_seeds(
  seeds via fuzz.tuple(any_seed(), any_seed()),
) {
  let (a, b) = seeds
  a == b || token_name_for(a) != token_name_for(b)
}

test prop_token_name_is_32_bytes(s via any_seed()) {
  builtin.length_of_bytearray(token_name_for(s)) == 32
}

test prop_fee_between_zero_and_premium(
  input via fuzz.tuple(
    fuzz.int_between(0, 1_000_000_000_000),
    fuzz.int_between(0, 10_000),
  ),
) {
  let (premium, bps) = input
  let fee = fee_for(premium, bps)
  fee >= 0 && fee <= premium && fee_for(premium + 1, bps) >= fee
}
