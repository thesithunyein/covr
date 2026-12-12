// A test CIP-30 wallet for end-to-end tests: the page sees window.cardano.covrtest,
// and every call goes to a MeshWallet on the Node side through Playwright.
import { toValue } from "@meshsdk/core-cst";

export async function installWallet(page, wallet, name = "covrtest") {
  const api = {
    getNetworkId: () => wallet.getNetworkId(),
    getUtxos: () => wallet.getUtxosHex(),
    getCollateral: () => wallet.getCollateralHex(),
    getBalance: async () => toValue(await wallet.getBalance()).toCbor(),
    getChangeAddress: () => wallet.getChangeAddressHex(),
    getUsedAddresses: () => wallet.getUsedAddressesHex(),
    getUnusedAddresses: () => wallet.getUnusedAddressesHex(),
    getRewardAddresses: () => wallet.getRewardAddressesHex(),
    signTx: (tx, partial) => wallet.signTx(tx, partial, false),
    submitTx: (tx) => wallet.submitTx(tx),
    getExtensions: async () => [],
  };
  for (const [method, fn] of Object.entries(api)) {
    await page.exposeFunction(`__cip30_${method}`, fn);
  }
  await page.addInitScript((walletName) => {
    const methods = [
      "getNetworkId", "getUtxos", "getCollateral", "getBalance", "getChangeAddress",
      "getUsedAddresses", "getUnusedAddresses", "getRewardAddresses", "signTx", "submitTx",
      "getExtensions",
    ];
    const enabled = Object.fromEntries(methods.map((m) => [m, (...a) => window[`__cip30_${m}`](...a)]));
    enabled.experimental = {};
    window.cardano = window.cardano ?? {};
    window.cardano[walletName] = {
      name: "Covr Test Wallet",
      apiVersion: "1.0.0",
      icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>",
      enable: async () => enabled,
      isEnabled: async () => true,
      supportedExtensions: [],
    };
  }, name);
}
