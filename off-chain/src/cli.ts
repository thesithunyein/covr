import { getBundledValidators, hasBundledBlueprint } from "./contract.js";
import {
  createGiftCardContractFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  type GiftCardEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { launchSettings } from "./settings.js";
import { type CovrAsset, type CovrOption, LOVELACE } from "./covr.js";
import { COVR_FILE, createCovrContractFromEnv, loadCovrFee, saveCovrFee } from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the Settings and gift
// card commands. It submits real transactions when the blueprint is bundled and
// the required environment variables are present, and degrades to guidance
// otherwise. The blueprint is bundled from ../blueprint/plutus.json before this
// runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                 # status: blueprint + env + settings
//   npx tsx src/cli.ts settings-init [delayMs] # launch the Settings instance
//   npx tsx src/cli.ts pause | unpause         # propose + apply the pause flag
//   npx tsx src/cli.ts create <name> <lovelace>
//   npx tsx src/cli.ts redeem <createTxHash>
//
// Covr options (see ../spec/covr.md):
//   npx tsx src/cli.ts covr-init [feeBps]     # fee to your wallet's key; saves covr.json
//   npx tsx src/cli.ts covr-info               # policy id, script address, fee
//   npx tsx src/cli.ts covr-write <underlying> <amount> <strike> <amount> <premiumLovelace> <minutes>
//   npx tsx src/cli.ts covr-list
//   npx tsx src/cli.ts covr-buy|covr-exercise|covr-reclaim|covr-cancel <tokenName>
//
// An asset is `lovelace` or a unit (policy id + hex asset name).

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const { giftCard, redeem } = getBundledValidators();
  console.log("Bundled on-chain blueprint:");
  console.log(`  gift_card (mint):  ${giftCard.length} hex chars`);
  console.log(`  redeem    (spend): ${redeem.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. No Settings instance yet; launch one with:");
    console.log("  npx tsx src/cli.ts settings-init");
    return;
  }
  const { settings } = await createGiftCardContractFromEnv({ env: env.env, deployment });
  try {
    const state = await settings.read();
    console.log(`Settings: pause_protocol = ${state.paused}`);
    if (state.pending) {
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(`  pending: pause_protocol = ${state.pending.paused} (apply after ${at})`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): GiftCardEnv {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  return createGiftCardContractFromEnv({ env, deployment });
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);
  saveDeployment(deployment);

  console.log("Settings launched with pause_protocol = false.");
  console.log(`  tx: ${txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}; gift cards are bound to it.`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();

  // The settings validator rejects a proposal that doesn't change the value.
  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already pause_protocol = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`pause_protocol = ${paused} is already proposed; applying it.`);
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    const proposeTx = proposal.built.txHash;
    console.log(`Proposed pause_protocol = ${paused}.`);
    console.log(`  tx: ${proposeTx}`);
    await waitForTx(provider, proposeTx, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  const applyTx = apply.txHash;
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: pause_protocol = ${paused}.`);
  console.log(`  tx: ${applyTx}`);
}

async function create(tokenName: string, lovelace: string): Promise<void> {
  const { contract, wallet, provider } = await connect();

  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);

  const built = await contract.createGiftCard(tokenName, { lovelace: BigInt(lovelace) });
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);

  console.log(`Gift card "${tokenName}" created.`);
  console.log(`  tx: ${txHash}`);
  console.log("Redeem it with:");
  console.log(`  npx tsx src/cli.ts redeem ${txHash}`);
}

async function redeem(createTxHash: string): Promise<void> {
  const { contract, provider, wallet } = await connect();

  const giftCardUtxo = await contract.getGiftCardUtxo(createTxHash);
  if (giftCardUtxo === undefined) {
    throw new Error(
      `No gift-card UTxO (output with an inline datum) found in tx ${createTxHash}.`,
    );
  }

  const built = await contract.redeemGiftCard(giftCardUtxo);
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, await wallet.getChangeAddress());

  console.log("Gift card redeemed; assets released to your wallet.");
  console.log(`  tx: ${txHash}`);
}


async function connectCovr() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  const fee = loadCovrFee();
  if (fee === null) {
    throw new Error(`No Covr deployment (${COVR_FILE} missing). Run: npx tsx src/cli.ts covr-init`);
  }
  return createCovrContractFromEnv({ env, deployment, fee });
}

function parseAsset(unit: string, amount: string): CovrAsset {
  const value = BigInt(amount);
  if (unit === "lovelace") return { ...LOVELACE, amount: value };
  if (!/^[0-9a-f]{56}([0-9a-f]{2}){0,32}$/.test(unit)) {
    throw new Error(`"${unit}" is neither lovelace nor a policy id + hex asset name`);
  }
  return { policyId: unit.slice(0, 56), assetName: unit.slice(56), amount: value };
}

const showAsset = (a: CovrAsset) =>
  a.policyId === "" ? `${Number(a.amount) / 1e6} ADA` : `${a.amount} × ${a.policyId.slice(0, 8)}…${a.assetName}`;

function describeOption(o: CovrOption): string {
  const t = o.terms;
  return [
    `${t.tokenName}  [${o.status}]`,
    `  underlying ${showAsset(t.underlying)} · strike ${showAsset(t.strike)} · premium ${Number(t.premium) / 1e6} ADA`,
    `  expiry ${new Date(t.expiry).toISOString()} · writer ${t.writer.slice(0, 10)}…`,
  ].join("\n");
}

async function covrInit(feeBps: number): Promise<void> {
  const env = requireEnv();
  const { wallet } = await createWalletFromEnv(env);
  const { deserializeAddress } = await import("@meshsdk/core");
  const keyHash = deserializeAddress(await wallet.getChangeAddress()).pubKeyHash;
  saveCovrFee({ keyHash, bps: feeBps });
  console.log(`Saved ${COVR_FILE}: fee ${feeBps / 100}% of each premium to ${keyHash}.`);
  await covrInfo();
}

async function covrInfo(): Promise<void> {
  const { covr } = await connectCovr();
  console.log(`Covr policy id:      ${covr.policyId}`);
  console.log(`Covr script address: ${covr.scriptAddress}`);
  console.log(`Protocol fee:        ${covr.fee.bps / 100}% to ${covr.fee.keyHash}`);
}

async function covrWrite(args: string[]): Promise<void> {
  if (args.length < 6) {
    throw new Error(
      "usage: covr-write <underlying> <amount> <strike> <amount> <premiumLovelace> <minutesToExpiry>",
    );
  }
  const { covr, provider, wallet } = await connectCovr();
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }
  const built = await covr.writeOption({
    underlying: parseAsset(args[0]!, args[1]!),
    strike: parseAsset(args[2]!, args[3]!),
    premium: BigInt(args[4]!),
    expiry: Date.now() + Number(args[5]!) * 60_000,
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  const option = await covr.getOption(built.txHash);
  console.log("Option written.");
  console.log(`  tx: ${built.txHash}`);
  if (option) console.log(describeOption(option));
}

async function covrList(): Promise<void> {
  const { covr } = await connectCovr();
  const options = await covr.listOptions();
  if (options.length === 0) console.log("No options at the Covr script address.");
  for (const o of options) console.log(describeOption(o));
}

type CovrAction = "buy" | "exercise" | "reclaim" | "cancel";

async function covrAct(action: CovrAction, tokenName: string | undefined): Promise<void> {
  if (tokenName === undefined) throw new Error(`usage: covr-${action} <tokenName>`);
  const { covr, provider, wallet } = await connectCovr();
  const option = await covr.findOption(tokenName);
  if (option === undefined) throw new Error(`No locked option with token ${tokenName}`);
  const build = {
    buy: covr.buyOption,
    exercise: covr.exerciseOption,
    reclaim: covr.reclaimOption,
    cancel: covr.cancelOption,
  }[action];
  const built = await build(option);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
  console.log(`Option ${action} done.`);
  console.log(`  tx: ${built.txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init [applyDelayMs]");
      }
      await settingsInit(delay);
      break;
    }
    case "pause":
      await setPaused(true);
      break;
    case "unpause":
      await setPaused(false);
      break;
    case "create":
      if (args.length < 2) {
        throw new Error("usage: create <tokenName> <lovelace>");
      }
      await create(args[0]!, args[1]!);
      break;
    case "redeem":
      if (args.length < 1) {
        throw new Error("usage: redeem <createTxHash>");
      }
      await redeem(args[0]!);
      break;
    case "covr-init": {
      const bps = Number(args[0] ?? "100");
      if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10_000) {
        throw new Error("usage: covr-init [feeBps 0..10000]");
      }
      await covrInit(bps);
      break;
    }
    case "covr-info":
      await covrInfo();
      break;
    case "covr-write":
      await covrWrite(args);
      break;
    case "covr-list":
      await covrList();
      break;
    case "covr-buy":
    case "covr-exercise":
    case "covr-reclaim":
    case "covr-cancel":
      await covrAct(command.slice(5) as CovrAction, args[0]);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". ` +
          "Use: status | settings-init | pause | unpause | create | redeem | " +
          "covr-init | covr-info | covr-write | covr-list | covr-buy | covr-exercise | " +
          "covr-reclaim | covr-cancel",
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
