// Fair option price for a covered call, as a guide for writers.
//
// Covr has no oracle, so the writer supplies today's value of what they lock,
// measured in the buy-price asset. The model is Black-Scholes with no interest
// rate: a reasonable first guess, not a market quote.

/** Standard normal cumulative distribution (Abramowitz-Stegun 26.2.17, error < 7.5e-8). */
export function normCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

export interface CallInput {
  /** Value today of everything locked, in the buy-price asset. */
  spot: number;
  /** Total buy price, in the same asset. */
  strike: number;
  /** Time to the end date, in years. */
  years: number;
  /** Yearly volatility, e.g. 0.7 for 70%. */
  vol: number;
}

export interface CallPrice {
  /** Fair option price, in the buy-price asset. */
  price: number;
  /** Chance the option ends up worth using (price above the buy price). */
  useChance: number;
}

export function fairCall({ spot, strike, years, vol }: CallInput): CallPrice | null {
  if (!(spot > 0 && strike > 0 && years > 0 && vol > 0)) return null;
  const sd = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + (sd * sd) / 2) / sd;
  const d2 = d1 - sd;
  return { price: spot * normCdf(d1) - strike * normCdf(d2), useChance: normCdf(d2) };
}

/**
 * The fair price in ADA, which is how Covr option prices are paid.
 * Needs ADA on one side: either the buy price is in ADA, or the locked asset
 * is ADA (then ADA's price follows from the value the writer entered).
 */
export function fairCallInAda(
  input: CallInput,
  sides: { strikeIsAda: boolean; lockedAda?: number },
): CallPrice | null {
  const fair = fairCall(input);
  if (!fair) return null;
  if (sides.strikeIsAda) return fair;
  if (sides.lockedAda && sides.lockedAda > 0) {
    const adaPrice = input.spot / sides.lockedAda; // buy-price units per ADA
    return { price: fair.price / adaPrice, useChance: fair.useChance };
  }
  return null;
}
