import "./style.css";

import {
  BlockfrostProvider,
  BrowserWallet,
  type BuiltTx,
  customNetwork,
  deserializeAddress,
  type NetworkInput,
} from "@meshsdk/core";

import { findSettingsUtxo } from "../../off-chain/src/contract.js";
import {
  type CovrAsset,
  CovrContract,
  type CovrFee,
  type CovrOption,
  feeFor,
  LOVELACE,
} from "../../off-chain/src/covr.js";
import {
  decodeSettings,
  type SettingsDeployment,
  settingsRefFor,
} from "../../off-chain/src/settings.js";

// ----------------------------------------------------------------- config ---

// preprod | preview, or devnet for a local Yaci DevKit devnet (its Blockfrost-
// compatible API in VITE_PROVIDER_URL, e.g. http://localhost:8080/api/v1/).
const NETWORK = (import.meta.env.VITE_NETWORK ?? "preprod") as "preprod" | "preview" | "devnet";
const providerUrl = (import.meta.env.VITE_PROVIDER_URL ?? "").trim();
const projectId = (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
const EXPLORER =
  NETWORK === "devnet" ? "http://localhost:8080/api/v1/txs/" : `https://${NETWORK}.cardanoscan.io/transaction/`;
// How long a built transaction stays valid. A local devnet with short epochs
// needs a short window; public networks use the library default (10 min).
const ttlMs = Number(import.meta.env.VITE_TX_TTL_MS ?? "") || undefined;

// The deployment: the Settings instance (pause flag) and the protocol fee,
// written by the off-chain CLI (`just settings-init`, `just covr-init`).
const files = import.meta.glob<{ default: unknown }>("../../off-chain/{settings,covr}.json", {
  eager: true,
});
const deployment = files["../../off-chain/settings.json"]?.default as SettingsDeployment | undefined;
const fee = files["../../off-chain/covr.json"]?.default as CovrFee | undefined;

// ------------------------------------------------------------------ state ---

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const provider =
  providerUrl !== ""
    ? new BlockfrostProvider(providerUrl)
    : projectId !== ""
      ? new BlockfrostProvider(projectId)
      : null;

let wallet: BrowserWallet | null = null;
let walletName = "";
let myKeyHash = "";
let covr: CovrContract | null = null;
let options: CovrOption[] = [];
let paused: boolean | null = null;
let busy = false;
let network: NetworkInput = NETWORK === "devnet" ? "preview" : NETWORK;

/**
 * A devnet has its own slot clock: derive it from the latest block (1 s slots),
 * as the off-chain CLI does, so validity times convert to the right slots.
 */
async function resolveNetwork(): Promise<void> {
  if (NETWORK !== "devnet" || !provider) return;
  const block = (await provider.get("blocks/latest")) as { slot: number; time: number };
  network = customNetwork({
    name: "devnet",
    systemStart: block.time * 1000 - block.slot * 1000,
    slotLengthMs: 1000,
    epochLength: 432000,
  });
}

function contract(): CovrContract {
  // Without a wallet the contract can still list options; building needs one.
  return new CovrContract({
    provider: provider!,
    network,
    wallet: (wallet ?? undefined) as never,
    settings: settingsRefFor(deployment!, 0),
    fee: fee!,
    ttlMs,
  });
}

// ---------------------------------------------------------------- helpers ---

const ada = (lovelace: bigint) =>
  `${(Number(lovelace) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 6 })} ADA`;

function showAsset(a: CovrAsset): string {
  if (a.policyId === "") return ada(a.amount);
  let name = a.assetName;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(a.assetName.match(/../g) ?? [], (b) => parseInt(b, 16)),
    );
    if (/^[\x20-\x7e]+$/.test(text)) name = text;
  } catch {
    // not UTF-8: keep the hex name
  }
  return `${a.amount.toLocaleString()} ${name || a.policyId.slice(0, 8) + "…"}`;
}

function timeLeft(expiry: number): string {
  const ms = expiry - Date.now();
  if (ms <= 0) return "expired";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function toast(html: string, kind: "ok" | "err" | "info" = "info", ms = 9000) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = html;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), ms);
}

function errorText(err: unknown): string {
  const e = err as { message?: string; info?: string };
  return escape(String(e?.info ?? e?.message ?? err)).slice(0, 400);
}

async function waitFor(txHash: string): Promise<void> {
  for (let i = 0; i < 90; i++) {
    try {
      if ((await provider!.fetchUTxOs(txHash)).length > 0) return;
    } catch {
      // not indexed yet
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Build → sign in the wallet → submit → wait → refresh, with toasts. */
async function run(label: string, build: () => Promise<BuiltTx>) {
  if (busy) return;
  busy = true;
  render();
  try {
    const built = await build();
    toast(`${label}: confirm in your wallet…`);
    await built.sign();
    await built.submit();
    toast(`${label} submitted · <a href="${EXPLORER}${built.txHash}" target="_blank" rel="noreferrer">view tx</a>`, "ok", 15000);
    await waitFor(built.txHash);
    toast(`${label} confirmed`, "ok");
  } catch (err) {
    toast(`${label} failed: ${errorText(err)}`, "err", 15000);
  } finally {
    busy = false;
    await refresh();
  }
}

// ------------------------------------------------------------------- data ---

async function refresh() {
  if (!provider || !deployment || !fee) return render();
  covr = contract();
  try {
    const [list, settingsUtxo] = await Promise.all([
      covr.listOptions(),
      findSettingsUtxo(provider, settingsRefFor(deployment, 0)),
    ]);
    options = list;
    paused = settingsUtxo?.output.plutusData
      ? decodeSettings(settingsUtxo.output.plutusData).state.paused
      : null;
  } catch (err) {
    toast(`Could not read the chain: ${errorText(err)}`, "err");
  }
  render();
}

async function heldTokens(): Promise<Set<string>> {
  if (!wallet || !covr) return new Set();
  const balance = await wallet.getBalance();
  return new Set(
    balance.filter((a) => a.unit.startsWith(covr!.policyId)).map((a) => a.unit.slice(56)),
  );
}

// ----------------------------------------------------------------- wallet ---

async function connect(name: string) {
  try {
    wallet = await BrowserWallet.enable(name);
    walletName = name;
    if ((await wallet.getNetworkId()) !== 0) {
      toast("Switch your wallet to a test network (preprod).", "err");
    }
    myKeyHash = deserializeAddress(await wallet.getChangeAddress()).pubKeyHash;
    toast(`Connected ${escape(name)}`, "ok");
  } catch (err) {
    wallet = null;
    toast(`Could not connect: ${errorText(err)}`, "err");
  }
  await refresh();
}

function renderWallet() {
  const el = $("#wallet");
  if (wallet) {
    el.innerHTML = `<button class="btn" id="disconnect">${escape(walletName)} · ${myKeyHash.slice(0, 6)}…</button>`;
    $("#disconnect").onclick = () => {
      wallet = null;
      myKeyHash = "";
      refresh();
    };
    return;
  }
  el.innerHTML = `<button class="btn primary" id="connect">Connect wallet</button>`;
  $("#connect").onclick = () => {
    const installed = BrowserWallet.getInstalledWallets();
    if (installed.length === 0) {
      toast("No CIP-30 wallet found. Install Eternl or Lace and switch it to Preprod.", "err");
      return;
    }
    const menu = document.createElement("div");
    menu.className = "menu";
    for (const w of installed) {
      const b = document.createElement("button");
      b.innerHTML = `<img src="${w.icon}" alt="" /> ${escape(w.name)}`;
      b.onclick = () => {
        menu.remove();
        connect(w.id);
      };
      menu.append(b);
    }
    el.append(menu);
  };
}

// ----------------------------------------------------------------- render ---

function optionCard(o: CovrOption, actions: string): string {
  const t = o.terms;
  const yieldPct = t.underlying.policyId === "" ? (Number(t.premium) / Number(t.underlying.amount)) * 100 : null;
  return `
    <article class="card">
      <header>
        <span class="badge ${o.status}">${o.status.replace("-", " ")}</span>
        <span class="id" title="${t.tokenName}">#${t.tokenName.slice(0, 10)}</span>
      </header>
      <dl class="terms">
        <dt>Underlying</dt><dd>${showAsset(t.underlying)}</dd>
        <dt>Strike</dt><dd>${showAsset(t.strike)}</dd>
        <dt>Premium</dt><dd>${ada(t.premium)}${yieldPct !== null ? ` · ${yieldPct.toFixed(2)}%` : ""}</dd>
        <dt>Expires</dt><dd title="${new Date(t.expiry).toLocaleString()}">${timeLeft(t.expiry)}</dd>
        <dt>Writer</dt><dd class="id">${t.writer.slice(0, 10)}…${t.writer === myKeyHash ? " (you)" : ""}</dd>
      </dl>
      <div class="actions">${actions}</div>
    </article>`;
}

function renderMarket() {
  const open = options.filter((o) => o.status === "open");
  const el = $("#tab-market");
  const intro = `<h2>Open options</h2>
    <p class="lead">Buy the right to purchase the underlying at the strike before expiry.
    You pay the premium to the writer${fee ? ` plus a ${fee.bps / 100}% protocol fee` : ""}; the option token goes to your wallet and can be traded.</p>`;
  if (open.length === 0) {
    el.innerHTML = `${intro}<div class="empty">No open options right now. Write the first one.</div>`;
    return;
  }
  el.innerHTML = `${intro}<div class="grid">${open
    .map((o) => {
      const mine = o.terms.writer === myKeyHash;
      const cost = o.terms.premium + feeFor(o.terms.premium, fee!.bps);
      return optionCard(
        o,
        `<button class="btn primary" data-buy="${o.terms.tokenName}" ${!wallet || mine || paused || busy ? "disabled" : ""}>
          ${mine ? "Your option" : `Buy for ${ada(cost)}`}</button>`,
      );
    })
    .join("")}</div>`;
  el.querySelectorAll<HTMLButtonElement>("[data-buy]").forEach((b) => {
    b.onclick = () => {
      const o = options.find((x) => x.terms.tokenName === b.dataset.buy)!;
      run("Buy", () => covr!.buyOption(o));
    };
  });
}

function renderWrite() {
  const el = $("#tab-write");
  if (el.dataset.ready) return updateSummary();
  el.dataset.ready = "1";
  const soon = new Date(Date.now() + 7 * 24 * 3600_000);
  soon.setMinutes(soon.getMinutes() - soon.getTimezoneOffset());
  el.innerHTML = `
    <h2>Write a covered call</h2>
    <p class="lead">Lock an asset you hold and earn a premium. If a buyer exercises before expiry you receive the strike;
    otherwise you take your asset back after expiry. Unsold options can be cancelled at any time.</p>
    <form class="write" id="write-form">
      <label>Underlying (what you lock)
        <div class="row">
          <select name="uKind"><option value="ada">ADA</option><option value="token">Token</option></select>
          <input name="uAmount" type="number" min="0" step="any" value="100" required />
        </div>
      </label>
      <label>Underlying token unit (policy id + hex name)
        <input name="uUnit" placeholder="only for a token" />
      </label>
      <label>Strike (what the buyer pays you on exercise)
        <div class="row">
          <select name="sKind"><option value="ada">ADA</option><option value="token">Token</option></select>
          <input name="sAmount" type="number" min="0" step="any" value="120" required />
        </div>
      </label>
      <label>Strike token unit (policy id + hex name)
        <input name="sUnit" placeholder="only for a token" />
      </label>
      <label>Premium (ADA, paid to you when it sells)
        <input name="premium" type="number" min="1" step="any" value="5" required />
      </label>
      <label>Expiry
        <input name="expiry" type="datetime-local" value="${soon.toISOString().slice(0, 16)}" required />
      </label>
      <div class="summary full" id="write-summary"></div>
      <div class="full"><button class="btn primary" id="write-submit" type="submit">Write option</button></div>
    </form>`;
  const form = $<HTMLFormElement>("#write-form");
  form.oninput = updateSummary;
  form.onsubmit = (e) => {
    e.preventDefault();
    let input;
    try {
      input = readForm();
    } catch (err) {
      toast(errorText(err), "err");
      return;
    }
    run("Write", () => covr!.writeOption(input));
  };
  updateSummary();
}

function asset(kind: string, amount: string, unit: string): CovrAsset {
  if (kind === "ada") return { ...LOVELACE, amount: BigInt(Math.round(Number(amount) * 1e6)) };
  const u = unit.trim().toLowerCase();
  if (!/^[0-9a-f]{56}([0-9a-f]{2}){0,32}$/.test(u)) throw new Error("Enter a token unit: policy id (56 hex) + hex asset name");
  return { policyId: u.slice(0, 56), assetName: u.slice(56), amount: BigInt(Math.round(Number(amount))) };
}

function readForm() {
  const f = new FormData($<HTMLFormElement>("#write-form"));
  const get = (k: string) => String(f.get(k) ?? "");
  const underlying = asset(get("uKind"), get("uAmount"), get("uUnit"));
  const strike = asset(get("sKind"), get("sAmount"), get("sUnit"));
  const premium = BigInt(Math.round(Number(get("premium")) * 1e6));
  const expiry = new Date(get("expiry")).getTime();
  if (underlying.amount <= 0n || strike.amount <= 0n) throw new Error("Amounts must be positive");
  if (premium < 1_000_000n) throw new Error("The premium must be at least 1 ADA");
  if (!(expiry > Date.now() + 60_000)) throw new Error("Expiry must be in the future");
  return { underlying, strike, premium, expiry };
}

function updateSummary() {
  const s = document.querySelector<HTMLElement>("#write-summary");
  const submit = document.querySelector<HTMLButtonElement>("#write-submit");
  if (!s || !submit) return;
  try {
    const i = readForm();
    const youGet = fee ? ada(i.premium) : "";
    s.innerHTML = `You lock <b>${showAsset(i.underlying)}</b>. A buyer pays you <b>${youGet}</b> for the option.
      Until <b>${new Date(i.expiry).toLocaleString()}</b> they may buy your underlying for <b>${showAsset(i.strike)}</b>.
      If they don't, you take the underlying back after expiry.`;
  } catch (err) {
    s.innerHTML = `<span class="notice">${errorText(err)}</span>`;
  }
  submit.disabled = !wallet || busy || paused === true;
  submit.textContent = !wallet ? "Connect a wallet to write" : paused ? "Protocol paused" : busy ? "Working…" : "Write option";
}

async function renderMine() {
  const el = $("#tab-mine");
  if (!wallet) {
    el.innerHTML = `<h2>My options</h2><div class="empty">Connect a wallet to see the options you hold and the ones you wrote.</div>`;
    return;
  }
  const held = await heldTokens();
  const holding = options.filter((o) => held.has(o.terms.tokenName));
  const written = options.filter((o) => o.terms.writer === myKeyHash);

  const holdingHtml = holding.length
    ? `<div class="grid">${holding
        .map((o) =>
          optionCard(
            o,
            `<button class="btn primary" data-exercise="${o.terms.tokenName}" ${o.status !== "sold" || busy ? "disabled" : ""}>
              Exercise: pay ${showAsset(o.terms.strike)}</button>`,
          ),
        )
        .join("")}</div>`
    : `<div class="empty">You hold no option tokens.</div>`;

  const writtenHtml = written.length
    ? `<div class="grid">${written
        .map((o) => {
          const act =
            o.status === "open"
              ? `<button class="btn" data-cancel="${o.terms.tokenName}" ${busy ? "disabled" : ""}>Cancel</button>`
              : o.status.startsWith("expired")
                ? `<button class="btn primary" data-reclaim="${o.terms.tokenName}" ${busy ? "disabled" : ""}>Reclaim underlying</button>`
                : `<span class="lead">Sold; the holder may exercise until expiry.</span>`;
          return optionCard(o, act);
        })
        .join("")}</div>`
    : `<div class="empty">You have not written any options that are still locked.</div>`;

  el.innerHTML = `<h2>My options</h2>
    <p class="lead">Exercise, reclaim and cancel always work, even while the protocol is paused.</p>
    <h3>Holding (option tokens in your wallet)</h3>${holdingHtml}
    <h3>Written by you</h3>${writtenHtml}`;

  const byToken = (t: string) => options.find((o) => o.terms.tokenName === t)!;
  el.querySelectorAll<HTMLButtonElement>("[data-exercise]").forEach((b) => {
    b.onclick = () => run("Exercise", () => covr!.exerciseOption(byToken(b.dataset.exercise!)));
  });
  el.querySelectorAll<HTMLButtonElement>("[data-cancel]").forEach((b) => {
    b.onclick = () => run("Cancel", () => covr!.cancelOption(byToken(b.dataset.cancel!)));
  });
  el.querySelectorAll<HTMLButtonElement>("[data-reclaim]").forEach((b) => {
    b.onclick = () => run("Reclaim", () => covr!.reclaimOption(byToken(b.dataset.reclaim!)));
  });
}

function renderSetupProblem(): boolean {
  const problems: string[] = [];
  if (!provider) problems.push("Set VITE_PROVIDER_URL or VITE_BLOCKFROST_PROJECT_ID in frontend/.env.local (see .env.example).");
  if (!deployment) problems.push("No off-chain/settings.json: launch Settings with <code>just -f off-chain/Justfile settings-init</code>.");
  if (!fee) problems.push("No off-chain/covr.json: run <code>just -f off-chain/Justfile covr-init</code>.");
  if (problems.length === 0) return false;
  $("#tab-market").innerHTML = `<h2>Setup needed</h2><div class="empty">${problems.join("<br />")}</div>`;
  return true;
}

function render() {
  $("#network").textContent = NETWORK;
  const p = $("#protocol");
  p.textContent = paused === null ? "Protocol: …" : paused ? "Protocol paused: exits only" : "Protocol live";
  p.className = `pill ${paused === null ? "" : paused ? "paused" : "ok"}`;
  renderWallet();
  if (renderSetupProblem()) return;
  renderMarket();
  renderWrite();
  void renderMine();
}

// ------------------------------------------------------------------- tabs ---

document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll(".tabs button").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll<HTMLElement>(".tab").forEach((t) => {
      t.hidden = t.id !== `tab-${b.dataset.tab}`;
    });
  };
});

render();
await resolveNetwork().catch((err) => toast(`Could not reach the devnet: ${errorText(err)}`, "err"));
await refresh();
setInterval(() => {
  if (!busy) void refresh();
}, 30_000);
