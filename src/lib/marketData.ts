// Client-side reader for /api/market-data — our own server route, which
// fetches Gold-API, Swissquote, KASE and the National Bank server-side (see
// marketSources.ts). Because the request goes to our own origin there's no
// cross-origin call from the browser and nothing for CORS to block, which is
// what makes KASE and the National Bank reachable at all.
//
// Every value is therefore live as of the click, not a snapshot baked in at
// deploy time; generatedAt records the moment the server did the fetching.
export type SnapshotEntry<T> = ({ status: "ok" } & T) | { status: "error"; message: string };

export type MarketData = {
  generatedAt: string;
  goldSpot: SnapshotEntry<{ price: number }>;
  // A second gold spot source, shown alongside Gold-API to compare which
  // one tracks the National Bank's price more closely. asOf is the quote's
  // own timestamp (on weekends, the last quote before the market closed).
  swissquoteSpot: SnapshotEntry<{ price: number; asOf: string }>;
  kase: SnapshotEntry<{
    averagePrice: number;
    isRealtime: boolean;
    serverTime: string | null;
    // true when KASE had nothing to report right now (e.g. outside the
    // trading session) and this is the last successfully fetched value
    // instead — asOf is when that value actually came from KASE.
    stale: boolean;
    asOf: string;
  }>;
  nbkGold: SnapshotEntry<{
    pricePerGram: number;
    date: string | null;
    strategy: string;
    matchedContext: string;
    // Several recent days parsed from the National Bank's own page in the
    // same fetch, oldest first. Empty when the page's table wasn't found.
    history: { date: string; pricePerGram: number }[];
  }>;
  // Present only when all three sources loaded: compares the National Bank's
  // published gram price against the same figure derived from spot price and
  // the KASE rate. Null when it couldn't be computed.
  crossCheck: {
    expectedFromSpot: number;
    deviationPercent: number;
    looksConsistent: boolean;
  } | null;
  // The gold spot price and KASE rate captured from whichever reading
  // landed closest to 15:30 Almaty (candidates considered from 15:00) —
  // used for the "forecast for tomorrow" box. Stays set from capture until
  // 9:00 Almaty on the next business day, not just until midnight; null
  // when nothing is currently valid.
  forecastFixing: {
    date: string;
    goldSpotPrice: number | null;
    swissquotePrice: number | null;
    kaseRate: number;
    kaseAsOf: string;
    capturedAt: string;
  } | null;
};

export type MarketDataResult =
  | { status: "ok"; data: MarketData }
  | { status: "error"; message: string };

export async function fetchMarketData(): Promise<MarketDataResult> {
  try {
    const response = await fetch("/api/market-data", { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`Не удалось загрузить данные: HTTP ${response.status}`);
    }
    return { status: "ok", data: (await response.json()) as MarketData };
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Неизвестная ошибка",
    };
  }
}

export function formatSnapshotTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
