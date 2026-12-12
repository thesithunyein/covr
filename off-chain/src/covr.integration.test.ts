import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import { type CovrContract as Covr, CovrContract, LOVELACE } from "./covr.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end test of Covr against a real local devnet (Yaci DevKit): every
// option action, the protocol fee, expiry, and the Settings pause gating
// (Write and Buy blocked, exits always open). It runs only when INDEXER_URL is
// set (by the devnet component's `just test`, or `just dev` in ../.env) and the
// blueprint is bundled, and skips otherwise, so `just test` stays green with no
// devnet. This file ends in `.test.ts`, so it never reaches the library build.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// Under CARDANO_INIT_REQUIRE_DEVNET (the end-to-end CI smoke test), a skip is a
// failure once a devnet is actually live.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Covr options on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

const ADA = 1_000_000n;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function submit(built: BuiltTx, provider: YaciProvider): Promise<string> {
  await built.sign();
  try {
    await built.submit();
  } catch (err) {
    const e = err as { cause?: unknown; details?: unknown };
    console.error("submit failed:", JSON.stringify(e.details ?? null, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)?.slice(0, 3000));
    console.error("cause:", String((e.cause as Error)?.message ?? e.cause).slice(0, 3000));
    throw err;
  }
  await waitForTx(provider, built.txHash);
  return built.txHash;
}

async function lovelaceAt(provider: YaciProvider, address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce(
    (sum, u) =>
      sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );
}

async function freshWallet(provider: YaciProvider): Promise<MeshWallet> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await provider.addressTopup(address, "10"); // collateral
  await provider.addressTopup(address, "5000");
  for (let i = 0; i < 60; i++) {
    if ((await provider.fetchAddressUTxOs(address)).length >= 2) return wallet;
    await wait(1000);
  }
  throw new Error("faucet did not fund the wallet");
}

(canRun ? describe : describe.skip)("Covr options on a Yaci devnet", () => {
  it("writes, sells, exercises, cancels and reclaims options; pause blocks only new risk", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const writerWallet = await freshWallet(provider);
    const buyerWallet = await freshWallet(provider);
    const feeWallet = await freshWallet(provider);
    const feeKey = deserializeAddress(await feeWallet.getChangeAddress()).pubKeyHash;

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );

    // The protocol operator (here the writer's wallet) launches Settings.
    const launch = await launchSettings({ provider, wallet: writerWallet, network, applyDelay: 0 });
    await submit(launch.built, provider);
    const settings = new ProtocolSettings({
      provider,
      wallet: writerWallet,
      network,
      deployment: launch.deployment,
    });
    const setPaused = async (paused: boolean) => {
      const proposal = await settings.proposePaused(paused);
      await submit(proposal.built, provider);
      await waitUntil(provider, proposal.applyAfter);
      await submit(await settings.apply(), provider);
      expect((await settings.read()).paused).toBe(paused);
    };

    const fee = { keyHash: feeKey, bps: 100 };
    const make = (wallet: MeshWallet): Covr =>
      new CovrContract({ provider, network, wallet, settings: settings.ref, fee, ttlMs: 60_000 });
    const writer = make(writerWallet);
    const buyer = make(buyerWallet);
    expect(buyer.policyId).toBe(writer.policyId);

    const terms = (expiry: number) => ({
      underlying: { ...LOVELACE, amount: 100n * ADA },
      strike: { ...LOVELACE, amount: 80n * ADA },
      premium: 10n * ADA,
      expiry,
    });
    const writeOne = async (expiry: number) => {
      const tx = await submit(await writer.writeOption(terms(expiry)), provider);
      const option = await writer.getOption(tx);
      expect(option?.status).toBe("open");
      // The option token carries CIP-25 metadata, as indexed on chain.
      const res = await fetch(`${indexerUrl.replace(/\/$/, "")}/txs/${tx}/metadata`);
      const entries = (await res.json()) as { label: string; json_metadata: Record<string, unknown> }[];
      const nft = entries.find((e) => e.label === "721");
      expect(JSON.stringify(nft?.json_metadata)).toContain("Covr Call 100 ADA @ 80 ADA");
      return option!;
    };

    // 1. Write → Buy → Exercise.
    const a = await writeOne(Date.now() + 30 * 60_000);
    expect((await writer.listOptions()).map((o) => o.unit)).toContain(a.unit);

    const writerAddress = writer.addressOfKey(a.terms.writer);
    const feeAddress = writer.addressOfKey(feeKey);
    const writerBefore = await lovelaceAt(provider, writerAddress);
    const feeBefore = await lovelaceAt(provider, feeAddress);
    await submit(await buyer.buyOption(a), provider);
    const aSold = await buyer.findOption(a.terms.tokenName);
    expect(aSold?.status).toBe("sold");
    // Premium to the writer, 1% fee (topped up to the min UTxO) to the protocol.
    expect((await lovelaceAt(provider, writerAddress)) - writerBefore).toBe(10n * ADA);
    expect((await lovelaceAt(provider, feeAddress)) - feeBefore).toBeGreaterThanOrEqual(100_000n);
    const buyerAssets = await buyerWallet.getBalance();
    expect(buyerAssets.some((x) => x.unit === a.unit && x.quantity === "1")).toBe(true);

    // The writer cannot cancel a sold option.
    await expect(writer.cancelOption(aSold!)).rejects.toThrow();

    const strikeBefore = await lovelaceAt(provider, writerAddress);
    await submit(await buyer.exerciseOption(aSold!), provider);
    expect(await buyer.findOption(a.terms.tokenName)).toBeUndefined();
    expect((await lovelaceAt(provider, writerAddress)) - strikeBefore).toBe(80n * ADA);
    expect(
      (await buyerWallet.getBalance()).some((x) => x.unit === a.unit),
    ).toBe(false);

    // 2. Write → Cancel (unsold).
    const b = await writeOne(Date.now() + 30 * 60_000);
    await submit(await writer.cancelOption(b), provider);
    expect(await writer.findOption(b.terms.tokenName)).toBeUndefined();

    // 3. Write → Buy → expiry → Reclaim; exercise after expiry is refused.
    const c = await writeOne(Date.now() + 90_000);
    await submit(await buyer.buyOption(c), provider);
    const cSold = (await buyer.findOption(c.terms.tokenName))!;
    await expect(writer.reclaimOption(cSold)).rejects.toThrow(); // not yet expired
    await waitUntil(provider, c.terms.expiry + 2_000);
    await expect(buyer.exerciseOption(cSold)).rejects.toThrow(); // expired
    await submit(await writer.reclaimOption(cSold), provider);
    expect(await writer.findOption(c.terms.tokenName)).toBeUndefined();

    // 4. Pause: Write and Buy are refused, Exercise and Cancel still work.
    const d = await writeOne(Date.now() + 30 * 60_000); // will be sold
    const e = await writeOne(Date.now() + 30 * 60_000); // stays unsold
    await submit(await buyer.buyOption(d), provider);
    await setPaused(true);
    await expect(writer.writeOption(terms(Date.now() + 30 * 60_000))).rejects.toThrow();
    await expect(buyer.buyOption(e)).rejects.toThrow();
    await submit(await buyer.exerciseOption((await buyer.findOption(d.terms.tokenName))!), provider);
    await submit(await writer.cancelOption(e), provider);
    await setPaused(false);

    // Unpaused: writing works again.
    await writeOne(Date.now() + 30 * 60_000);
  }, 900_000);
});
