// Server-only. The same "forecast by current data" figures shown in the
// first box on the Gold Coin page (one per gold spot source, each with its
// change vs the latest NBK price) -- reused by the scheduled Telegram
// broadcast (src/app/api/alerts/xau-price/route.ts) and the /price command
// (src/app/api/telegram/webhook/route.ts) so the numbers always match
// what's on the page. getForecastPrice() is the Gold-API figure alone, for
// the move alert (src/app/api/alerts/xau-move/route.ts).
import {
  fetchGoldSpot,
  fetchSwissquoteSpot,
  fetchKaseAverage,
  fetchNbkGold,
} from "@/lib/marketSources";
import { buildDailyGoldCoinSeries } from "@/lib/goldHistory";
import {
  formatMoneyPrecise,
  formatSignedMoneyPrecise,
  formatSignedPercentPrecise,
  formatDateWithWeekday,
} from "@/lib/format";

function coinPrice(spotUsdPerOunce: number, usdKzt: number): number {
  return (spotUsdPerOunce / 20) * usdKzt;
}

export async function getForecastPrice(): Promise<number> {
  const [goldSpot, kase] = await Promise.all([fetchGoldSpot(), fetchKaseAverage()]);
  return coinPrice(goldSpot.price, kase.averagePrice);
}

async function latestNbkCoinPrice() {
  const nbkGold = await fetchNbkGold();
  const series = buildDailyGoldCoinSeries(nbkGold.history);
  return series.length > 0 ? series[series.length - 1] : null;
}

export async function buildForecastPriceMessage(): Promise<string> {
  // Each spot source and NBK may fail independently -- the message still
  // goes out with whatever loaded, same as the page. KASE is required.
  const [goldApiSpot, swissquoteSpot, kase, latest] = await Promise.all([
    fetchGoldSpot().then((r) => r.price, () => null),
    fetchSwissquoteSpot().then((r) => r.price, () => null),
    fetchKaseAverage(),
    latestNbkCoinPrice().catch(() => null),
  ]);
  if (goldApiSpot === null && swissquoteSpot === null) {
    throw new Error("Ни Gold-API, ни Swissquote не ответили.");
  }

  function line(label: string, spot: number | null): string {
    if (spot === null) return `${label}: нет данных`;
    const price = coinPrice(spot, kase.averagePrice);
    if (!latest) return `${label}: ${formatMoneyPrecise(price)}`;
    const diff = price - latest.goldCoinPrice;
    const diffPercent = (diff / latest.goldCoinPrice) * 100;
    return `${label}: ${formatMoneyPrecise(price)} (${formatSignedMoneyPrecise(diff)}, ${formatSignedPercentPrecise(diffPercent)})`;
  }

  const lines = [
    "💰 Прогноз цены золота (Gold Coin) по текущим данным",
    line("По Gold-API", goldApiSpot),
    line("По Swissquote", swissquoteSpot),
  ];
  if (latest) lines.push(`Изменение — к цене Нацбанка на ${formatDateWithWeekday(latest.date)}`);
  return lines.join("\n");
}
