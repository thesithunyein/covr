import { describe, expect, it } from "vitest";
import { fairCall, fairCallInAda, normCdf } from "./pricing.js";

describe("fair price guide", () => {
  it("normal distribution matches known values", () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 6);
    expect(normCdf(1.96)).toBeCloseTo(0.975, 3);
    expect(normCdf(-1)).toBeCloseTo(0.1587, 4);
  });

  it("matches the textbook Black-Scholes value", () => {
    // S = K = 100, one year, 20% volatility, no interest: 7.9656
    expect(fairCall({ spot: 100, strike: 100, years: 1, vol: 0.2 })!.price).toBeCloseTo(7.9656, 3);
  });

  it("reproduces the README treasury example", () => {
    // 2-week call, 15% above today's price, 70% volatility: ~1.18%, ~14% chance of use
    const r = fairCall({ spot: 1, strike: 1.15, years: 14 / 365, vol: 0.7 })!;
    expect(r.price).toBeCloseTo(0.0118, 3);
    expect(r.useChance).toBeCloseTo(0.138, 2);
  });

  it("converts to ADA when ADA is the locked asset", () => {
    // 1,000,000 ADA worth 500,000 tUSD, strike 575,000 tUSD: ~11,800 ADA
    const r = fairCallInAda(
      { spot: 500_000, strike: 575_000, years: 14 / 365, vol: 0.7 },
      { strikeIsAda: false, lockedAda: 1_000_000 },
    )!;
    expect(r.price).toBeGreaterThan(11_700);
    expect(r.price).toBeLessThan(11_900);
  });

  it("returns nothing without ADA on a side or with bad input", () => {
    expect(fairCallInAda({ spot: 1, strike: 1, years: 1, vol: 0.5 }, { strikeIsAda: false })).toBeNull();
    expect(fairCall({ spot: 0, strike: 1, years: 1, vol: 0.5 })).toBeNull();
    expect(fairCall({ spot: 1, strike: 1, years: -1, vol: 0.5 })).toBeNull();
  });
});
