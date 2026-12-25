// Fixed gold prices (USD per troy ounce) to forecast with instead of the
// live spot, keyed by the National Bank price date being forecast. For LBMA
// holidays: the NBK keeps pricing off the last LBMA fixing, so the live
// spot says nothing about those dates. Entered by hand; temporary.
const GOLD_PRICE_OVERRIDES: Record<string, number> = {
  "2026-12-25": 3643.5,
  "2026-12-28": 3643.5,
  "2026-12-29": 3643.5,
};

export function goldPriceOverrideFor(nbkDateIso: string): number | null {
  return GOLD_PRICE_OVERRIDES[nbkDateIso] ?? null;
}
