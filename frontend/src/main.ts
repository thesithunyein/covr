import "@fontsource-variable/geist";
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
import { fairCallInAda } from "../../off-chain/src/pricing.js";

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

// ------------------------------------------------------------------ icons ---
// Small line icons (24 px grid, 1.8 stroke), drawn for Covr.
const icon = (d: string) =>
  `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  wallet: icon('<path d="M19 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-3"/><path d="M21 12h-5a2 2 0 0 0 0 4h5v-4Z"/>'),
  arrow: icon('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  down: icon('<path d="M12 5v14M6 13l6 6 6-6"/>'),
  external: icon('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
  lock: icon('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
  coin: icon('<circle cx="12" cy="12" r="9"/><path d="M14.5 9.5c-.5-1-1.5-1.5-2.5-1.5-1.4 0-2.5.8-2.5 2s1.1 1.6 2.5 2 2.5.8 2.5 2-1.1 2-2.5 2c-1 0-2-.5-2.5-1.5M12 6.5v1.5M12 16v1.5"/>'),
  check: icon('<path d="M20 6 9 17l-5-5"/>'),
};

// ---------------------------------------------------------------- helpers ---


const ada = (lovelace: bigint) =>
  `${(Number(lovelace) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 6 })} ADA`;

function assetLabel(a: Pick<CovrAsset, "policyId" | "assetName">): string {
  if (a.policyId === "") return "ADA";
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(a.assetName.match(/../g) ?? [], (b) => parseInt(b, 16)),
    );
    if (/^[\x20-\x7e]{1,24}$/.test(text)) return text;
  } catch {
    // not UTF-8
  }
  return `${a.policyId.slice(0, 6)}…`;
}

const showAsset = (a: CovrAsset) =>
  a.policyId === "" ? ada(a.amount) : `${a.amount.toLocaleString()} ${assetLabel(a)}`;

function timeLeft(expiry: number): string {
  const ms = expiry - Date.now();
  if (ms <= 0) return "Ended";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

const date = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function toast(html: string, kind: "ok" | "err" | "info" = "info", ms = 8000) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = html;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), ms);
}

/** A short, plain reason for a failure, without stack traces. */
function errorText(err: unknown): string {
  const e = err as { message?: string; info?: string; code?: string };
  const raw = String(e?.info ?? e?.message ?? err);
  if (/ERR_NETWORK|Network Error|fetch failed|Failed to fetch/i.test(raw + JSON.stringify(err ?? ""))) {
    return "Check your connection and try again.";
  }
  if (raw.startsWith("{") || raw === "[object Object]") return "Please try again.";
  if (/declin|reject|cancel/i.test(raw) && /user|sign/i.test(raw)) return "You declined in your wallet.";
  if (/insufficient|not enough|INSUFFICIENT/i.test(raw)) return "Not enough funds in your wallet.";
  return escape(raw.split("\n")[0]!).slice(0, 160);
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

/** Build → sign in the wallet → submit → wait → refresh. */
async function run(label: string, build: () => Promise<BuiltTx>) {
  if (busy) return;
  busy = true;
  render();
  try {
    const built = await build();
    toast("Confirm in your wallet");
    await built.sign();
    await built.submit();
    toast(`Sent<a href="${EXPLORER}${built.txHash}" target="_blank" rel="noreferrer">View ${ICON.external}</a>`, "info", 12000);
    await waitFor(built.txHash);
    toast(`${label}: done`, "ok");
  } catch (err) {
    toast(`${label} failed. ${errorText(err)}`, "err", 12000);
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
    toast(`Can't reach the network. ${errorText(err)}`, "err");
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
      toast("Switch your wallet to Preprod.", "err");
    }
    myKeyHash = deserializeAddress(await wallet.getChangeAddress()).pubKeyHash;
  } catch (err) {
    wallet = null;
    toast(`Could not connect. ${errorText(err)}`, "err");
  }
  await refresh();
}

function openWalletMenu() {
  const el = $("#wallet");
  el.querySelector(".menu")?.remove();
  const installed = BrowserWallet.getInstalledWallets();
  if (installed.length === 0) {
    toast("No wallet found. Install Eternl or Lace.", "err");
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
}

function renderWallet() {
  const el = $("#wallet");
  if (wallet) {
    el.innerHTML = `<button class="btn" id="disconnect" title="Disconnect">${escape(walletName)} · ${myKeyHash.slice(0, 6)}</button>`;
    $("#disconnect").onclick = () => {
      wallet = null;
      myKeyHash = "";
      refresh();
    };
    return;
  }
  el.innerHTML = `<button class="btn primary" id="connect">${ICON.wallet}Connect wallet</button>`;
  $("#connect").onclick = openWalletMenu;
}

const connectButton = `<button class="btn primary" data-connect>${ICON.wallet}Connect wallet</button>`;
function wireConnect(root: HTMLElement) {
  root.querySelectorAll<HTMLButtonElement>("[data-connect]").forEach((b) => (b.onclick = openWalletMenu));
}

// ----------------------------------------------------------------- render ---

const STATUS: Record<CovrOption["status"], [string, string]> = {
  open: ["For sale", "open"],
  sold: ["Active", "sold"],
  "expired-sold": ["Ended", "ended"],
  "expired-unsold": ["Ended", "ended"],
};

function card(o: CovrOption, rows: [string, string][], action: string): string {
  const [label, cls] = STATUS[o.status];
  return `
    <article class="card">
      <div class="title">
        <span class="big">${showAsset(o.terms.underlying)}</span>
        <span class="tag ${cls}">${label}</span>
      </div>
      <dl class="rows">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
      ${action}
    </article>`;
}

const head = (title: string, sub: string) =>
  `<div class="head"><h1>${title}</h1><p class="sub">${sub}</p></div>`;

function renderMarket() {
  const el = $("#tab-market");
  const open = options.filter((o) => o.status === "open");
  const locked = options
    .filter((o) => !o.status.startsWith("expired") && o.terms.underlying.policyId === "")
    .reduce((sum, o) => sum + o.terms.underlying.amount, 0n);
  const hero = `
    <section class="hero">
      <p class="eyebrow">Covered calls on Cardano</p>
      <h1>Earn on what you <span class="glow">hold.</span></h1>
      <div class="hero-row">
        <p class="sub">Sell the right to buy your tokens at a set price. Get paid today. Keep them if the option is not used.</p>
        <div class="cta">
          <button class="btn primary" data-goto="write">Write an option${ICON.arrow}</button>
          <button class="btn" data-scroll>Browse options${ICON.down}</button>
        </div>
      </div>
      <div class="stats">
        <div><b>${open.length}</b><span>Options for sale</span></div>
        <div><b>${(Number(locked) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 0 })} ADA</b><span>Locked in options</span></div>
        <div><b>${fee ? fee.bps / 100 : 0}%</b><span>Fee on the option price</span></div>
      </div>
    </section>
    <section class="steps">
      <div class="step"><span class="step-icon">${ICON.lock}</span><i>01</i><h3>Lock</h3><p>Lock ADA or a token and set your prices.</p></div>
      <div class="step"><span class="step-icon">${ICON.coin}</span><i>02</i><h3>Earn</h3><p>Get the option price as soon as someone buys.</p></div>
      <div class="step"><span class="step-icon">${ICON.check}</span><i>03</i><h3>Settle</h3><p>They buy at your price, or you take it back.</p></div>
    </section>
    <h2 id="for-sale">For sale</h2>`;
  if (open.length === 0) {
    el.innerHTML = `${hero}<div class="empty">No options for sale right now.<br />
      <button class="btn" data-goto="write">Write the first one</button></div>`;
  } else {
    el.innerHTML = `${hero}<div class="grid">${open
      .map((o) => {
        const t = o.terms;
        const cost = t.premium + feeFor(t.premium, fee!.bps);
        const mine = t.writer === myKeyHash;
        const action = !wallet
          ? connectButton.replace('class="btn primary"', 'class="btn primary wide"')
          : `<button class="btn primary wide" data-buy="${t.tokenName}" ${mine || paused || busy ? "disabled" : ""}>
              ${mine ? "Your option" : paused ? "Paused" : `Buy for ${ada(cost)}`}</button>`;
        return card(
          o,
          [
            ["Buy price", showAsset(t.strike)],
            ["Option price", ada(cost)],
            ["Ends in", `<span title="${date(t.expiry)}">${timeLeft(t.expiry)}</span>`],
          ],
          action,
        );
      })
      .join("")}</div>`;
  }
  el.insertAdjacentHTML("beforeend", faq());
  wireConnect(el);
  el.querySelectorAll<HTMLButtonElement>("[data-goto]").forEach((b) => (b.onclick = () => showTab("write")));
  el.querySelector<HTMLButtonElement>("[data-scroll]")!.onclick = () =>
    document.getElementById("for-sale")?.scrollIntoView({ behavior: "smooth" });
  el.querySelectorAll<HTMLButtonElement>("[data-buy]").forEach((b) => {
    b.onclick = () => {
      const o = options.find((x) => x.terms.tokenName === b.dataset.buy)!;
      run("Buy", () => covr!.buyOption(o));
    };
  });
}

function faq(): string {
  const pct = fee ? fee.bps / 100 : 1;
  const qa: [string, string][] = [
    ["What do I get when I write an option?",
      "The option price, sent to your wallet the moment someone buys. It is yours to keep, whatever happens next."],
    ["What can I lose when I buy one?",
      `Only what you paid: the option price, plus a ${pct}% fee on it and the network fee. Use the option only if it is worth it.`],
    ["When do I get my asset back?",
      "Cancel any time before someone buys. After a sale, take it back once the end date passes, if the option was not used."],
    ["Can I sell my option to someone else?",
      "Yes. The option is a token in your wallet. Send it or sell it like any other token: whoever holds it can use it."],
    ["Who holds the locked assets?",
      "No company does. Each option sits in its own smart contract output on Cardano, and only the rules can move it."],
    ["What if Covr is paused?",
      "A pause only stops new options and new buys. Using, cancelling and taking back always work."],
  ];
  return `<h2 id="faq">Questions</h2><div class="faq">${qa
    .map(([q, a]) => `<details><summary>${q}</summary><p>${a}</p></details>`)
    .join("")}</div>`;
}

// Yearly volatility presets for the fair price guide.
const VOLS: [string, number][] = [
  ["Calm · 40%", 0.4],
  ["Normal · 70%", 0.7],
  ["Wild · 100%", 1.0],
];
let vol = 0.7;

/**
 * Suggest a fair option price (Black-Scholes, no interest rate). Covr has no
 * oracle, so the writer enters today's value of what they lock. Needs a token
 * on one side: ADA locked for ADA never changes in value, so it has no fair price.
 */
function updateSuggest() {
  const form = document.querySelector<HTMLFormElement>("#write-form");
  const box = document.querySelector<HTMLElement>("#suggest");
  if (!form || !box) return;
  const f = new FormData(form);
  const get = (k: string) => String(f.get(k) ?? "");
  const uAda = get("uKind") === "ada";
  const sAda = get("sKind") === "ada";
  box.hidden = uAda && sAda;
  if (box.hidden) return;
  const out = $("#suggest-out");
  const sUnit = get("sUnit").trim().toLowerCase();
  box.querySelector<HTMLElement>("[data-spot-unit]")!.textContent = sAda
    ? "ADA"
    : /^[0-9a-f]{56}/.test(sUnit)
      ? assetLabel({ policyId: sUnit.slice(0, 56), assetName: sUnit.slice(56) })
      : "the buy-price token";
  if (!uAda && !sAda) {
    out.innerHTML = `<p>Put ADA on one side to get a suggestion: option prices are paid in ADA.</p>`;
    return;
  }
  const spot = Number(get("spot"));
  // Token amounts are whole units (see asset()), so price the strike that will be used.
  const strike = sAda ? Number(get("sAmount")) : Math.round(Number(get("sAmount")));
  const years = (new Date(get("expiry")).getTime() - Date.now()) / (365 * 86_400_000);
  const fair = fairCallInAda(
    { spot, strike, years, vol },
    { strikeIsAda: sAda, lockedAda: uAda ? Number(get("uAmount")) : undefined },
  );
  if (!fair) {
    out.innerHTML = `<p>Enter what you lock is worth today to see a fair price.</p>`;
    return;
  }
  const price = Math.max(1, Math.ceil(fair.price * 100) / 100);
  const below = fair.price < 1;
  out.innerHTML = `
    <div class="fair"><b>${fair.price.toLocaleString(undefined, { maximumFractionDigits: 2 })} ADA</b>
      <span>Fair price · about ${Math.round(fair.useChance * 100)}% chance it gets used</span></div>
    <button type="button" class="btn" id="use-fair">Use ${price.toLocaleString()} ADA</button>
    <p>${below ? "Below the 1 ADA minimum, so the suggestion is rounded up. " : ""}A model estimate (Black-Scholes), not a quote. Buyers decide what they pay.</p>`;
  $<HTMLButtonElement>("#use-fair").onclick = () => {
    form.premium.value = String(price);
    updateSummary();
  };
}

const PRESETS: [string, number][] = [
  ["1 day", 1],
  ["1 week", 7],
  ["1 month", 30],
];

function renderWrite() {
  const el = $("#tab-write");
  if (el.dataset.ready) return updateSummary();
  el.dataset.ready = "1";
  el.innerHTML = `
    ${head("Write an option", "Lock an asset. Get paid now. Take it back if the option is not used.")}
    <form class="write" id="write-form" novalidate>
      <div class="fields">
        <label>You lock
          <div class="amount">
            <input name="uAmount" type="number" min="0" step="any" value="100" inputmode="decimal" />
            <select name="uKind"><option value="ada">ADA</option><option value="token">Token</option></select>
          </div>
        </label>
        <label data-for="uKind" hidden>Token ID <small>Policy ID + asset name, in hex</small>
          <input name="uUnit" autocomplete="off" spellcheck="false" />
        </label>
        <label>Buy price <small>The buyer pays you this to take what you lock</small>
          <div class="amount">
            <input name="sAmount" type="number" min="0" step="any" value="120" inputmode="decimal" />
            <select name="sKind"><option value="ada">ADA</option><option value="token">Token</option></select>
          </div>
        </label>
        <label data-for="sKind" hidden>Token ID <small>Policy ID + asset name, in hex</small>
          <input name="sUnit" autocomplete="off" spellcheck="false" />
        </label>
        <label>Option price <small>You get this in ADA when someone buys the option</small>
          <input name="premium" type="number" min="1" step="any" value="5" inputmode="decimal" />
        </label>
        <div class="suggest" id="suggest" hidden>
          <div class="suggest-head">${ICON.coin}<b>Fair price guide</b></div>
          <label>Worth today <small>What you lock is worth this much in <span data-spot-unit></span></small>
            <input name="spot" type="number" min="0" step="any" inputmode="decimal" placeholder="e.g. 100" />
          </label>
          <div class="vols"><span>Price swings</span>${VOLS.map(([l, v]) => `<button type="button" data-vol="${v}"${v === 0.7 ? ' class="on"' : ""}>${l}</button>`).join("")}</div>
          <div class="suggest-out" id="suggest-out"></div>
        </div>
        <label>Ends
          <div class="presets">${PRESETS.map(([l, d]) => `<button type="button" data-days="${d}"${d === 7 ? ' class="on"' : ""}>${l}</button>`).join("")}</div>
          <input name="expiry" type="datetime-local" />
        </label>
      </div>
      <aside class="summary" id="write-summary"></aside>
    </form>`;
  const form = $<HTMLFormElement>("#write-form");
  const setDays = (days: number) => {
    const d = new Date(Date.now() + days * 86_400_000);
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    form.expiry.value = d.toISOString().slice(0, 16);
    form.querySelectorAll<HTMLButtonElement>("[data-days]").forEach((b) => b.classList.toggle("on", Number(b.dataset.days) === days));
  };
  setDays(7);
  form.querySelectorAll<HTMLButtonElement>("[data-days]").forEach((b) => {
    b.onclick = () => {
      setDays(Number(b.dataset.days));
      updateSummary();
      updateSuggest();
    };
  });
  form.querySelectorAll<HTMLButtonElement>("[data-vol]").forEach((b) => {
    b.onclick = () => {
      vol = Number(b.dataset.vol);
      form.querySelectorAll<HTMLButtonElement>("[data-vol]").forEach((x) => x.classList.toggle("on", x === b));
      updateSuggest();
    };
  });
  form.oninput = (e) => {
    if ((e.target as HTMLElement).getAttribute("name") === "expiry") {
      form.querySelectorAll("[data-days]").forEach((b) => b.classList.remove("on"));
    }
    form.querySelectorAll<HTMLElement>("[data-for]").forEach((l) => {
      l.hidden = (form.elements.namedItem(l.dataset.for!) as HTMLSelectElement).value !== "token";
    });
    updateSummary();
    updateSuggest();
  };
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
  updateSuggest();
}

function asset(kind: string, amount: string, unit: string): CovrAsset {
  const n = Number(amount);
  if (!(n > 0)) throw new Error("Enter an amount above 0.");
  if (kind === "ada") return { ...LOVELACE, amount: BigInt(Math.round(n * 1e6)) };
  const u = unit.trim().toLowerCase();
  if (!/^[0-9a-f]{56}([0-9a-f]{2}){0,32}$/.test(u)) throw new Error("Enter a valid token ID.");
  return { policyId: u.slice(0, 56), assetName: u.slice(56), amount: BigInt(Math.round(n)) };
}

function readForm() {
  const f = new FormData($<HTMLFormElement>("#write-form"));
  const get = (k: string) => String(f.get(k) ?? "");
  const underlying = asset(get("uKind"), get("uAmount"), get("uUnit"));
  const strike = asset(get("sKind"), get("sAmount"), get("sUnit"));
  const premium = BigInt(Math.round(Number(get("premium")) * 1e6));
  const expiry = new Date(get("expiry")).getTime();
  if (premium < 1_000_000n) throw new Error("The option price must be at least 1 ADA.");
  if (!(expiry > Date.now() + 60_000)) throw new Error("Pick an end date in the future.");
  return { underlying, strike, premium, expiry };
}

function updateSummary() {
  const s = document.querySelector<HTMLElement>("#write-summary");
  if (!s) return;
  let body: string;
  let ok = true;
  try {
    const i = readForm();
    body = `<div class="earn">${ada(i.premium)}<span>You earn this when it sells</span></div>
      <ul>
        <li>You lock <b>${showAsset(i.underlying)}</b> now.</li>
        <li>If the buyer uses it by <b>${date(i.expiry)}</b>, you get <b>${showAsset(i.strike)}</b>.</li>
        <li>If not, you take back your <b>${showAsset(i.underlying)}</b>.</li>
      </ul>`;
  } catch (err) {
    ok = false;
    body = `<p class="warn">${errorText(err)}</p>`;
  }
  const label = paused ? "Paused" : busy ? "Working…" : "Write option";
  s.innerHTML = `<h3>Summary</h3>${body}
    ${!wallet ? connectButton.replace('class="btn primary"', 'class="btn primary wide"') : `<button class="btn primary wide" id="write-submit" type="submit" ${!ok || busy || paused ? "disabled" : ""}>${label}</button>`}
    <p class="note">You can cancel any time before it sells.</p>`;
  wireConnect(s);
}

async function renderMine() {
  const el = $("#tab-mine");
  const intro = head("Portfolio", "Options you own and options you wrote.");
  if (!wallet) {
    el.innerHTML = `${intro}<div class="empty">Connect a wallet to see your options.<br />${connectButton}</div>`;
    wireConnect(el);
    return;
  }
  const held = await heldTokens();
  const owned = options.filter((o) => held.has(o.terms.tokenName));
  const written = options.filter((o) => o.terms.writer === myKeyHash);

  const ownedHtml = owned.length
    ? `<div class="grid">${owned
        .map((o) => {
          const t = o.terms;
          const live = o.status === "sold";
          return card(
            o,
            [
              ["You pay", showAsset(t.strike)],
              ["You get", showAsset(t.underlying)],
              ["Ends in", `<span title="${date(t.expiry)}">${timeLeft(t.expiry)}</span>`],
            ],
            `<button class="btn primary wide" data-exercise="${t.tokenName}" ${!live || busy ? "disabled" : ""}>
              ${live ? "Use option" : "Ended"}</button>`,
          );
        })
        .join("")}</div>`
    : `<div class="empty">You don't own any options yet.</div>`;

  const writtenHtml = written.length
    ? `<div class="grid">${written
        .map((o) => {
          const t = o.terms;
          const action =
            o.status === "open"
              ? `<button class="btn wide" data-cancel="${t.tokenName}" ${busy ? "disabled" : ""}>Cancel</button>`
              : o.status === "sold"
                ? `<p class="note">Sold. The buyer can use it until ${date(t.expiry)}.</p>`
                : `<button class="btn primary wide" data-reclaim="${t.tokenName}" ${busy ? "disabled" : ""}>Take back ${showAsset(t.underlying)}</button>`;
          return card(
            o,
            [
              ["Buy price", showAsset(t.strike)],
              ["Option price", ada(t.premium)],
              ["Ends in", `<span title="${date(t.expiry)}">${timeLeft(t.expiry)}</span>`],
            ],
            action,
          );
        })
        .join("")}</div>`
    : `<div class="empty">You haven't written any options.</div>`;

  el.innerHTML = `${intro}<h2>You own</h2>${ownedHtml}<h2>You wrote</h2>${writtenHtml}`;

  const byToken = (t: string) => options.find((o) => o.terms.tokenName === t)!;
  el.querySelectorAll<HTMLButtonElement>("[data-exercise]").forEach((b) => {
    b.onclick = () => run("Use option", () => covr!.exerciseOption(byToken(b.dataset.exercise!)));
  });
  el.querySelectorAll<HTMLButtonElement>("[data-cancel]").forEach((b) => {
    b.onclick = () => run("Cancel", () => covr!.cancelOption(byToken(b.dataset.cancel!)));
  });
  el.querySelectorAll<HTMLButtonElement>("[data-reclaim]").forEach((b) => {
    b.onclick = () => run("Take back", () => covr!.reclaimOption(byToken(b.dataset.reclaim!)));
  });
}

function renderUnavailable(): boolean {
  if (provider && deployment && fee) return false;
  // Setup details go to the console for whoever runs the site.
  if (!provider) console.warn("Covr: set VITE_PROVIDER_URL or VITE_BLOCKFROST_PROJECT_ID (frontend/.env.example).");
  if (!deployment) console.warn("Covr: off-chain/settings.json is missing (just -f off-chain/Justfile settings-init).");
  if (!fee) console.warn("Covr: off-chain/covr.json is missing (just -f off-chain/Justfile covr-init).");
  const note = head("Opening soon", "Covr is not live on this network yet.");
  for (const id of ["#tab-market", "#tab-write", "#tab-mine"]) $(id).innerHTML = note;
  return true;
}

function render() {
  const label = NETWORK === "devnet" ? "Local" : NETWORK[0]!.toUpperCase() + NETWORK.slice(1);
  $("#network").textContent = label;
  $("#foot-network").textContent = label.toLowerCase();
  const p = $("#protocol");
  p.textContent = paused === null ? "" : paused ? "Paused" : "Live";
  p.className = `dot ${paused === null ? "" : paused ? "paused" : "ok"}`;
  p.title = paused ? "New options and purchases are paused. Using, cancelling and taking back still work." : "";
  renderWallet();
  if (renderUnavailable()) return;
  renderMarket();
  renderWrite();
  void renderMine();
}

// ------------------------------------------------------------------- tabs ---

function showTab(name: string) {
  document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((x) => x.classList.toggle("active", x.dataset.tab === name));
  document.querySelectorAll<HTMLElement>(".tab").forEach((t) => {
    t.hidden = t.id !== `tab-${name}`;
  });
}

document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) => {
  b.onclick = () => showTab(b.dataset.tab!);
});
document.addEventListener("click", (e) => {
  if (!(e.target as HTMLElement).closest("#wallet, [data-connect]")) document.querySelector(".menu")?.remove();
});

render();
await resolveNetwork().catch((err) => toast(`Can't reach the network. ${errorText(err)}`, "err"));
await refresh();
setInterval(() => {
  if (!busy) void refresh();
}, 30_000);
