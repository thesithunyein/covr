// Browser end-to-end test of the Covr web app against a local devnet.
// A writer and a buyer, each with a test CIP-30 wallet, click through the UI:
// write → buy → exercise, and write → cancel. Screenshots go to e2e/shots/.
//
//   VITE_NETWORK=devnet VITE_PROVIDER_URL=http://localhost:8080/api/v1/ npx vite &
//   node e2e/app.e2e.mjs
import { mkdirSync } from "node:fs";

import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { chromium } from "playwright";

import { installWallet } from "./cip30-shim.mjs";

const APP = process.env.APP_URL ?? "http://localhost:5173/";
const INDEXER = process.env.INDEXER_URL ?? "http://localhost:8080/api/v1/";
const ADMIN = process.env.YACI_ADMIN_URL ?? "http://localhost:10000";
const SHOTS = new URL("./shots/", import.meta.url).pathname;
mkdirSync(SHOTS, { recursive: true });

const provider = new YaciProvider(INDEXER, ADMIN);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fundedWallet() {
  const words = MeshWallet.brew();
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: Array.isArray(words) ? words : words.split(" ") },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await provider.addressTopup(address, "10");
  await provider.addressTopup(address, "5000");
  for (let i = 0; i < 60 && (await provider.fetchAddressUTxOs(address)).length < 2; i++) await sleep(1000);
  return wallet;
}

async function openApp(browser, wallet, label) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log(`[${label} pageerror]`, e.message));
  await installWallet(page, wallet);
  await page.goto(APP);
  await page.click("#connect");
  await page.click(".menu button");
  await page.waitForSelector("#disconnect");
  return page;
}

async function act(page, selector, label) {
  await page.click(selector);
  await page.waitForSelector(`.toast.ok:has-text("${label} confirmed")`, { timeout: 180_000 });
  const err = await page.$(".toast.err");
  if (err) throw new Error(await err.innerText());
  await sleep(2500); // let the app refresh its view
}

const tab = (page, name) => page.click(`.tabs button[data-tab="${name}"]`);

const browser = await chromium.launch();
try {
  const writer = await fundedWallet();
  const buyer = await fundedWallet(); // one at a time: the faucet refuses concurrent top-ups
  const w = await openApp(browser, writer, "writer");
  const b = await openApp(browser, buyer, "buyer");

  // Writer: write a covered call (100 ADA, strike 120 ADA, premium 5 ADA).
  await tab(w, "write");
  await w.screenshot({ path: `${SHOTS}1-write.png` });
  await act(w, "#write-submit", "Write");

  // Buyer: sees it in the market and buys it.
  await b.reload();
  await b.click("#connect");
  await b.click(".menu button");
  await b.waitForSelector("[data-buy]:not([disabled])", { timeout: 60_000 });
  await b.screenshot({ path: `${SHOTS}2-market.png` });
  await act(b, "[data-buy]", "Buy");

  // Buyer: holds the option token and exercises it.
  await tab(b, "mine");
  await b.waitForSelector("[data-exercise]:not([disabled])", { timeout: 60_000 });
  await b.screenshot({ path: `${SHOTS}3-holding.png` });
  await act(b, "[data-exercise]", "Exercise");

  // Writer: writes another and cancels it while unsold.
  await tab(w, "write");
  await act(w, "#write-submit", "Write");
  await tab(w, "mine");
  await w.waitForSelector("[data-cancel]:not([disabled])", { timeout: 60_000 });
  await w.screenshot({ path: `${SHOTS}4-written.png` });
  await act(w, "[data-cancel]", "Cancel");
  await tab(w, "market");
  await w.screenshot({ path: `${SHOTS}5-market-empty.png` });

  console.log("✓ Browser end-to-end: write → buy → exercise, write → cancel");
} finally {
  await browser.close();
}
