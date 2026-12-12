import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import {
  CovrContract,
  decodeOptionDatum,
  feeFor,
  formatAsset,
  LOVELACE,
  optionTokenMetadata,
  optionDatum,
  type OptionTerms,
  tokenNameFor,
} from "./covr.js";
import { settingsRefFor } from "./settings.js";
import { serializeData } from "@meshsdk/core";

// Offline tests: script derivation, datum encoding and token names are pure,
// so they need no wallet or network.
const bundled = hasBundledBlueprint();

const SETTINGS = settingsRefFor(
  {
    seedUtxo: { txHash: "00".repeat(32), outputIndex: 0 },
    authKeyHash: "00".repeat(28),
    applyDelay: 0,
  },
  0,
);

function offline(bps = 100): CovrContract {
  return new CovrContract({
    provider: undefined as never,
    wallet: undefined as never,
    network: "preprod",
    settings: SETTINGS,
    fee: { keyHash: "fe".repeat(28), bps },
  });
}

const TERMS: OptionTerms = {
  writer: "aa".repeat(28),
  underlying: { ...LOVELACE, amount: 100_000_000n },
  strike: { policyId: "dd".repeat(28), assetName: "74555344", amount: 80n },
  premium: 5_000_000n,
  expiry: 1_000_000,
  tokenName: tokenNameFor({ txHash: "01".repeat(32), outputIndex: 0 }),
};

describe("Covr off-chain", () => {
  it("derives option-token names exactly as the validator does", () => {
    // Same values as the Aiken test token_name_matches_off_chain_derivation.
    expect(tokenNameFor({ txHash: "01".repeat(32), outputIndex: 0 })).toBe(
      "beacea6e06f26720f76773dad2c9ef2cace2b8914c6bdd4b6ec956a527f817f9",
    );
    expect(tokenNameFor({ txHash: "ab".repeat(32), outputIndex: 7 })).toBe(
      "9abebc9dfb5819fc04fdc74cef430436ec9a1ba841ceec1dabc63615714c6778",
    );
  });

  it("computes the protocol fee as the validator does", () => {
    expect(feeFor(5_000_000n, 100)).toBe(50_000n);
    expect(feeFor(99n, 100)).toBe(0n);
  });

  it("round-trips an option datum", () => {
    const cbor = serializeData(optionDatum(TERMS));
    expect(decodeOptionDatum(cbor)).toEqual(TERMS);
  });

  it.runIf(bundled)("derives one policy id that is also the script hash", () => {
    const c = offline();
    expect(c.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(c.scriptAddress.startsWith("addr_test")).toBe(true);
  });

  it.runIf(bundled)("binds the script to its fee parameters", () => {
    expect(offline(100).policyId).not.toBe(offline(200).policyId);
  });

  it.runIf(bundled)("classifies option status from token and expiry", () => {
    const c = offline();
    const datum = serializeData(optionDatum(TERMS));
    const utxo = (withToken: boolean) => ({
      input: { txHash: "02".repeat(32), outputIndex: 0 },
      output: {
        address: c.scriptAddress,
        amount: [
          { unit: "lovelace", quantity: "100000000" },
          ...(withToken ? [{ unit: c.policyId + TERMS.tokenName, quantity: "1" }] : []),
        ],
        plutusData: datum,
      },
    });
    expect(c.toOption(utxo(true), 0)?.status).toBe("open");
    expect(c.toOption(utxo(false), 0)?.status).toBe("sold");
    expect(c.toOption(utxo(true), TERMS.expiry)?.status).toBe("expired-unsold");
    expect(c.toOption(utxo(false), TERMS.expiry)?.status).toBe("expired-sold");
  });

  it("describes each option token in CIP-25 metadata that wallets can show", () => {
    const md = optionTokenMetadata("cc".repeat(28), TERMS);
    expect(md.get("version")).toBe(2);
    const [policyKey, assets] = [...md.entries()][0]! as [Uint8Array, Map<Uint8Array, Record<string, unknown>>];
    expect(Buffer.from(policyKey).toString("hex")).toBe("cc".repeat(28));
    const [assetKey, fields] = [...assets.entries()][0]!;
    expect(Buffer.from(assetKey).toString("hex")).toBe(TERMS.tokenName);
    expect(fields.name).toBe("Covr Call 100 ADA @ 80 tUSD");
    expect(fields.image).toMatch(/^https:\/\//);
    // The ledger refuses any metadata text over 64 bytes.
    const texts = Object.values(fields).flat().filter((v) => typeof v === "string") as string[];
    for (const t of texts) expect(new TextEncoder().encode(t).length).toBeLessThanOrEqual(64);
  });

  it("keeps long metadata text within 64 bytes", () => {
    const huge = { ...TERMS, strike: { policyId: "dd".repeat(28), assetName: "41".repeat(32), amount: 10n ** 30n } };
    const fields = [...([...optionTokenMetadata("cc".repeat(28), huge).values()][0] as Map<Uint8Array, Record<string, unknown>>).values()][0]!;
    for (const t of Object.values(fields).flat().filter((v) => typeof v === "string") as string[]) {
      expect(new TextEncoder().encode(t).length).toBeLessThanOrEqual(64);
    }
    expect(formatAsset({ ...LOVELACE, amount: 1_500_000n })).toBe("1.5 ADA");
  });
});
