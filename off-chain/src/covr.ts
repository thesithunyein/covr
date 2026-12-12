import { blake2b } from "@noble/hashes/blake2b";
import {
  applyParamsToScript,
  BuiltTx,
  deserializeAddress,
  deserializeDatum,
  guard,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
  minCoin,
  metadata,
  mint,
  NetworkInput,
  output,
  pubKeyAddress,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  TxBuilder,
  TxWallet,
  UTxO,
  validity,
} from "@meshsdk/core";

import {
  bundledBlueprint,
  findSettingsUtxo,
  findValidator,
  CovrProvider,
  LANGUAGE_VERSION,
  SettingsRef,
} from "./contract.js";

// Off-chain bindings for Covr: peer-to-peer covered call options, gated by the
// contracts-library Settings protocol (beta). Like ./contract.ts this module
// has no Node-only dependencies, so a browser frontend can import it.
//
// One multi-purpose validator (`covr`) is both the option-token minting policy
// and the spending script that holds each option, so the policy id equals the
// script hash. See ../../spec/covr.md for the rules each transaction meets.

/** An amount of one asset. Lovelace is policyId "" and assetName "". */
export type CovrAsset = {
  policyId: string;
  /** Hex asset name */
  assetName: string;
  amount: bigint;
};

/** The terms of one option, as stored in its inline datum. */
export type OptionTerms = {
  /** Payment key hash of the writer (receives premium and strike) */
  writer: string;
  underlying: CovrAsset;
  strike: CovrAsset;
  /** Lovelace */
  premium: bigint;
  /** POSIX ms: exercise strictly before, reclaim at or after */
  expiry: number;
  /** Hex name of the option token under the covr policy */
  tokenName: string;
};

/** The protocol fee: who receives it and its rate in basis points of the premium. */
export type CovrFee = {
  keyHash: string;
  bps: number;
};

export type OptionStatus = "open" | "sold" | "expired-unsold" | "expired-sold";

/** An option found on chain: its UTxO, decoded terms and status. */
export type CovrOption = {
  utxo: UTxO;
  terms: OptionTerms;
  /** policy id + token name */
  unit: string;
  status: OptionStatus;
};

export const LOVELACE: Pick<CovrAsset, "policyId" | "assetName"> = {
  policyId: "",
  assetName: "",
};

/** Protocol fee on a premium, rounded down, as the validator computes it. */
export function feeFor(premium: bigint, bps: number): bigint {
  return (premium * BigInt(bps)) / 10_000n;
}

const hexToBytes = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
const bytesToHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The option-token name for a seed UTxO, exactly as the validator derives it:
 * blake2b_256(seed tx hash ++ output index as 8 big-endian bytes).
 */
export function tokenNameFor(seed: { txHash: string; outputIndex: number }): string {
  const index = BigInt(seed.outputIndex).toString(16).padStart(16, "0");
  return bytesToHex(blake2b(hexToBytes(seed.txHash + index), { dkLen: 32 }));
}

/** The unit (policy id + asset name) of an asset, or "lovelace". */
export function unitOf(asset: Pick<CovrAsset, "policyId" | "assetName">): string {
  return asset.policyId === "" ? "lovelace" : asset.policyId + asset.assetName;
}

function assetData(a: CovrAsset) {
  return mConStr0([a.policyId, a.assetName, a.amount]);
}

/** The inline datum of an option, in Mesh data form. */
export function optionDatum(terms: OptionTerms) {
  return mConStr0([
    terms.writer,
    assetData(terms.underlying),
    assetData(terms.strike),
    terms.premium,
    terms.expiry,
    terms.tokenName,
  ]);
}

/** The tag every premium, fee and strike payment carries: the option's out ref. */
function paymentTag(utxo: UTxO) {
  return mConStr0([utxo.input.txHash, utxo.input.outputIndex]);
}

type JsonData = {
  constructor?: number | bigint;
  fields?: JsonData[];
  bytes?: string;
  int?: number | bigint;
};

function decodeAsset(d: JsonData): CovrAsset {
  const [p, n, a] = d.fields!;
  return { policyId: p!.bytes!, assetName: n!.bytes!, amount: BigInt(a!.int!) };
}

/** Decode an option's inline datum (CBOR hex). Throws if it is not an OptionDatum. */
export function decodeOptionDatum(cbor: string): OptionTerms {
  const d = deserializeDatum<JsonData>(cbor);
  const f = d.fields;
  if (Number(d.constructor) !== 0 || f === undefined || f.length !== 6) {
    throw new Error("not an OptionDatum");
  }
  return {
    writer: f[0]!.bytes!,
    underlying: decodeAsset(f[1]!),
    strike: decodeAsset(f[2]!),
    premium: BigInt(f[3]!.int!),
    expiry: Number(f[4]!.int!),
    tokenName: f[5]!.bytes!,
  };
}

// ------------------------------------------------------- token metadata ---

/** Where wallets fetch the option token's image (CIP-25 `image`). */
export const DEFAULT_TOKEN_IMAGE = "https://covr-zeta.vercel.app/logo-512.png";

/** A short, human label for an asset amount: "100 ADA", "1,500 SNEK". */
export function formatAsset(a: CovrAsset): string {
  if (a.policyId === "") {
    const ada = Number(a.amount) / 1e6;
    return `${ada.toLocaleString("en-US", { maximumFractionDigits: 6 })} ADA`;
  }
  let name = "";
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(hexToBytes(a.assetName));
    if (/^[\x20-\x7e]{1,16}$/.test(text)) name = text;
  } catch {
    // not UTF-8: fall back to the policy prefix
  }
  return `${a.amount.toLocaleString("en-US")} ${name || a.policyId.slice(0, 8)}`;
}

/** Every CIP-25 text value is at most 64 bytes: cut longer ones. */
function cut(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return bytes.length <= 64 ? text : new TextDecoder().decode(bytes.slice(0, 61)) + "...";
}

/**
 * CIP-25 (version 2) metadata for an option token, under label 721: wallets
 * and marketplaces show the option by name, with its terms and the Covr logo.
 * Informational only; the validator enforces the terms from the datum.
 */
export function optionTokenMetadata(
  policyId: string,
  terms: OptionTerms,
  image = DEFAULT_TOKEN_IMAGE,
): Map<string | Uint8Array, unknown> {
  const ends = new Date(terms.expiry).toISOString().slice(0, 10);
  const fields = {
    name: cut(`Covr Call ${formatAsset(terms.underlying)} @ ${formatAsset(terms.strike)}`),
    image,
    mediaType: "image/png",
    description: [
      cut(`Right to buy ${formatAsset(terms.underlying)} for ${formatAsset(terms.strike)}.`),
      cut(`Use it before ${new Date(terms.expiry).toISOString().slice(0, 16).replace("T", " ")} UTC.`),
    ],
    underlying: cut(formatAsset(terms.underlying)),
    strike: cut(formatAsset(terms.strike)),
    expiry: ends,
    writer: terms.writer,
  };
  // Version 2: policy id and asset name keys are raw bytes, not text.
  const assets = new Map<Uint8Array, unknown>([[hexToBytes(terms.tokenName), fields]]);
  return new Map<string | Uint8Array, unknown>([
    [hexToBytes(policyId), assets],
    ["version", 2],
  ]);
}

/** The compiled `covr` validator bundled at build time. */
export function getCovrValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component, " +
        "then the off-chain `just build`.",
    );
  }
  return findValidator(bundledBlueprint, "covr.mint");
}

// SpendAction and MintAction constructors, in declaration order on chain.
const BUY = mConStr0([]);
const EXERCISE = mConStr1([]);
const RECLAIM = mConStr2([]);
const CANCEL = mConStr3([]);
const BURN = mConStr1([]);
const write = (seed: { txHash: string; outputIndex: number }) =>
  mConStr0([mConStr0([seed.txHash, seed.outputIndex])]);

/** How long a built transaction stays valid, by default. */
export const DEFAULT_TTL_MS = 10 * 60_000;
/** Lovelace per byte of an output: the preview, preprod and mainnet value. */
const COINS_PER_UTXO_SIZE = 4310;

export type CovrContractInput = {
  provider: CovrProvider;
  network: NetworkInput;
  /** The wallet that pays, gets the change, and signs. */
  wallet: TxWallet;
  /** The Settings instance whose pause flag gates Write and Buy. */
  settings: SettingsRef;
  fee: CovrFee;
  /**
   * How long a built transaction stays valid, in ms (default 10 minutes). A
   * local devnet with short epochs needs less: the ledger refuses a bound past
   * its time horizon (PastHorizon).
   */
  ttlMs?: number;
  /** The image URL in each option token's CIP-25 metadata. */
  tokenImage?: string;
};

export class CovrContract {
  readonly policyId: string;
  readonly scriptAddress: string;
  readonly fee: CovrFee;
  private readonly provider: CovrProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly script: { code: string; version: typeof LANGUAGE_VERSION };
  private readonly networkId: number;
  private readonly ttlMs: number;
  private readonly tokenImage: string;

  constructor(input: CovrContractInput) {
    this.ttlMs = input.ttlMs ?? DEFAULT_TTL_MS;
    this.tokenImage = input.tokenImage ?? DEFAULT_TOKEN_IMAGE;
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.fee = input.fee;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const code = applyParamsToScript(getCovrValidator(), [
      input.settings.policyId,
      input.settings.tokenName,
      input.fee.keyHash,
      input.fee.bps,
    ]);
    this.script = { code, version: LANGUAGE_VERSION };
    this.policyId = resolveScriptHash(code, LANGUAGE_VERSION);
    this.scriptAddress = this.builder.scriptAddress(this.script);
    this.networkId = input.network === "mainnet" ? 1 : 0;
  }

  /** The enterprise address of a payment key hash, where payments are sent. */
  addressOfKey(keyHash: string): string {
    return serializeAddressObj(pubKeyAddress(keyHash), this.networkId);
  }

  /** The payment key hash of the connected wallet. */
  async walletKeyHash(): Promise<string> {
    const address = await this.wallet.getChangeAddress();
    return deserializeAddress(address).pubKeyHash;
  }

  private async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (utxo === undefined) {
      throw new Error(`Settings UTxO not found at ${this.settings.address}`);
    }
    return utxo;
  }

  /** A payment of `asset` to `keyHash`, tagged with the option's out ref. */
  private payment(keyHash: string, asset: CovrAsset, tag: UTxO, label: string) {
    const datum = { type: "inline" as const, data: paymentTag(tag) };
    const address = this.addressOfKey(keyHash);
    if (asset.policyId === "") {
      // Lovelace: at least the amount, and at least what the output needs.
      const draft = output({ address, value: {}, datum });
      const min = minCoin(draft, { coinsPerUtxoSize: COINS_PER_UTXO_SIZE });
      const lovelace = asset.amount > min ? asset.amount : min;
      return output({ address, value: { lovelace }, datum, label });
    }
    return output({ address, value: { [unitOf(asset)]: asset.amount }, datum, label });
  }

  /** Latest validity end for a transaction that must land before `expiry`. */
  private until(expiry?: number): number {
    const latest = Date.now() + this.ttlMs;
    return expiry === undefined ? latest : Math.min(latest, expiry - 1);
  }

  /**
   * Write an option: lock the underlying, mint its option token into the
   * same UTxO. The wallet's payment key is the writer. Fails while paused.
   */
  writeOption = async (input: {
    underlying: CovrAsset;
    strike: CovrAsset;
    premium: bigint;
    expiry: number;
  }): Promise<BuiltTx> => {
    if (input.expiry <= Date.now()) throw new Error("Expiry must be in the future");
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const writer = await this.walletKeyHash();
    const tokenName = tokenNameFor(seed);
    const terms: OptionTerms = { writer, tokenName, ...input };
    const unit = this.policyId + tokenName;
    const locked =
      input.underlying.policyId === ""
        ? { lovelace: input.underlying.amount, [unit]: 1n }
        : { [unitOf(input.underlying)]: input.underlying.amount, [unit]: 1n };

    return this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: this.script,
          redeemer: { data: write(seed) },
          assets: { [tokenName]: 1n },
          label: "option token",
        }),
        output({
          address: this.scriptAddress,
          value: locked,
          datum: { type: "inline", data: optionDatum(terms) },
          label: "option",
        }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        guard.pubKey({ keyHash: writer }),
        validity({ until: this.until(input.expiry) }),
        metadata({
          metadataLabel: 721,
          value: optionTokenMetadata(this.policyId, terms, this.tokenImage) as never,
          label: "option token metadata",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Buy an option: pay the premium to the writer and the fee to the protocol,
   * take the option token. The terms and the underlying stay locked. Fails
   * while paused or after expiry.
   */
  buyOption = async (option: CovrOption): Promise<BuiltTx> => {
    const { utxo, terms, unit } = option;
    if (Date.now() >= terms.expiry) throw new Error("This option has expired");
    if (!utxo.output.amount.some((a) => a.unit === unit)) {
      throw new Error("This option is already sold");
    }
    const continuing: Record<string, bigint> = {};
    for (const { unit: u, quantity } of utxo.output.amount) {
      if (u !== unit) continuing[u] = BigInt(quantity);
    }
    const fee = feeFor(terms.premium, this.fee.bps);
    return this.builder.build(
      [
        spend.plutus({
          utxo,
          script: this.script,
          redeemer: { data: BUY },
          label: "option",
        }),
        output({
          address: utxo.output.address,
          value: continuing,
          datum: { type: "inline", data: { type: "CBOR", content: utxo.output.plutusData! } },
          label: "option (sold)",
        }),
        this.payment(terms.writer, { ...LOVELACE, amount: terms.premium }, utxo, "premium"),
        ...(fee > 0n
          ? [this.payment(this.fee.keyHash, { ...LOVELACE, amount: fee }, utxo, "fee")]
          : []),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        validity({ until: this.until(terms.expiry) }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Exercise an option the wallet holds the token of: burn the token, pay the
   * strike to the writer, receive the underlying. Works while paused.
   */
  exerciseOption = async (option: CovrOption): Promise<BuiltTx> => {
    const { utxo, terms } = option;
    if (Date.now() >= terms.expiry) throw new Error("This option has expired");
    return this.builder.build(
      [
        spend.plutus({
          utxo,
          script: this.script,
          redeemer: { data: EXERCISE },
          label: "option",
        }),
        mint.plutus({
          script: this.script,
          redeemer: { data: BURN },
          assets: { [terms.tokenName]: -1n },
          label: "burn option token",
        }),
        this.payment(terms.writer, terms.strike, utxo, "strike"),
        validity({ until: this.until(terms.expiry) }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Reclaim an expired option as its writer: take the underlying back, burning
   * the option token if it was never sold. Works while paused.
   */
  reclaimOption = async (option: CovrOption): Promise<BuiltTx> => {
    const { utxo, terms, unit } = option;
    if (Date.now() < terms.expiry) {
      throw new Error(`This option can be reclaimed from ${new Date(terms.expiry).toISOString()}`);
    }
    const unsold = utxo.output.amount.some((a) => a.unit === unit);
    return this.builder.build(
      [
        spend.plutus({
          utxo,
          script: this.script,
          redeemer: { data: RECLAIM },
          label: "option",
        }),
        ...(unsold
          ? [
              mint.plutus({
                script: this.script,
                redeemer: { data: BURN },
                assets: { [terms.tokenName]: -1n },
                label: "burn option token",
              }),
            ]
          : []),
        guard.pubKey({ keyHash: terms.writer }),
        validity({ from: terms.expiry, until: Math.max(Date.now(), terms.expiry) + this.ttlMs }),
      ],
      { payer: this.wallet },
    );
  };

  /** Cancel an unsold option as its writer: burn the token, take everything back. */
  cancelOption = async (option: CovrOption): Promise<BuiltTx> => {
    const { utxo, terms } = option;
    return this.builder.build(
      [
        spend.plutus({
          utxo,
          script: this.script,
          redeemer: { data: CANCEL },
          label: "option",
        }),
        mint.plutus({
          script: this.script,
          redeemer: { data: BURN },
          assets: { [terms.tokenName]: -1n },
          label: "burn option token",
        }),
        guard.pubKey({ keyHash: terms.writer }),
      ],
      { payer: this.wallet },
    );
  };

  /** Turn a UTxO at the script address into a CovrOption, or undefined. */
  toOption(utxo: UTxO, now = Date.now()): CovrOption | undefined {
    if (utxo.output.plutusData === undefined) return undefined;
    let terms: OptionTerms;
    try {
      terms = decodeOptionDatum(utxo.output.plutusData);
    } catch {
      return undefined;
    }
    const unit = this.policyId + terms.tokenName;
    const unsold = utxo.output.amount.some((a) => a.unit === unit && a.quantity === "1");
    const expired = now >= terms.expiry;
    const status: OptionStatus = expired
      ? unsold
        ? "expired-unsold"
        : "expired-sold"
      : unsold
        ? "open"
        : "sold";
    return { utxo, terms, unit, status };
  }

  /** Every option currently locked at the script address. */
  listOptions = async (): Promise<CovrOption[]> => {
    const utxos = await this.provider.fetchAddressUTxOs(this.scriptAddress);
    const now = Date.now();
    return utxos
      .map((u) => this.toOption(u, now))
      .filter((o): o is CovrOption => o !== undefined)
      .sort((a, b) => a.terms.expiry - b.terms.expiry);
  };

  /** The option written in transaction `txHash`, once it is on chain. */
  getOption = async (txHash: string): Promise<CovrOption | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    for (const u of utxos) {
      if (u.output.address !== this.scriptAddress) continue;
      const option = this.toOption(u);
      if (option !== undefined) return option;
    }
    return undefined;
  };

  /** The option whose token is `tokenName`, if it is still locked. */
  findOption = async (tokenName: string): Promise<CovrOption | undefined> =>
    (await this.listOptions()).find((o) => o.terms.tokenName === tokenName);
}
