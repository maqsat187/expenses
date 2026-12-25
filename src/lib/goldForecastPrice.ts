// Server-only. The same "forecast by current data" figure shown in the
// first box on the Gold Coin page (with its change vs the latest NBK price)
// -- reused by the scheduled Telegram broadcast
// (src/app/api/alerts/xau-price/route.ts), the /price command
// (src/app/api/telegram/webhook/route.ts) and the move alert
// (src/app/api/alerts/xau-move/route.ts) so the numbers always match
// what's on the page. Based on Swissquote only for now: Gold-API drifted
// from the interbank spot, so its forecast is temporarily hidden. When the
// next NBK price date has a fixed gold price (goldPriceOverrides.ts, for
// LBMA holidays), that replaces the live spot.
import { fetchSwissquoteSpot, fetchKaseAverage, fetchNbkGold } from "@/lib/marketSources";
import { almatyNow, buildDailyGoldCoinSeries, nextBusinessDayIso } from "@/lib/goldHistory";
import { goldPriceOverrideFor } from "@/lib/goldPriceOverrides";
import {
  formatMoneyPrecise,
  formatSignedMoneyPrecise,
  formatSignedPercentPrecise,
  formatDateWithWeekday,
  formatUsdPrecise,
} from "@/lib/format";

async function forecast(): Promise<{ price: number; fixedSpot: number | null }> {
  const fixedSpot = goldPriceOverrideFor(nextBusinessDayIso(almatyNow()));
  const [spot, kase] = await Promise.all([
    fixedSpot ?? fetchSwissquoteSpot().then((r) => r.price),
    fetchKaseAverage(),
  ]);
  return { price: (spot / 20) * kase.averagePrice, fixedSpot };
}

export async function getForecastPrice(): Promise<number> {
  return (await forecast()).price;
}

export async function buildForecastPriceMessage(): Promise<string> {
  const { price: forecastPrice, fixedSpot } = await forecast();

  let diffLine = "";
  try {
    const nbkGold = await fetchNbkGold();
    const series = buildDailyGoldCoinSeries(nbkGold.history);
    const latest = series.length > 0 ? series[series.length - 1] : null;
    if (latest) {
      const diffAmount = forecastPrice - latest.goldCoinPrice;
      const diffPercent = (diffAmount / latest.goldCoinPrice) * 100;
      diffLine = `\n${formatSignedMoneyPrecise(diffAmount)} (${formatSignedPercentPrecise(diffPercent)}) к цене Нацбанка на ${formatDateWithWeekday(latest.date)}`;
    }
  } catch {
    // NBK unavailable -- still send the forecast price alone, same as the
    // page does when its nbkGold fetch fails (it just hides the diff line).
  }

  const source =
    fixedSpot !== null
      ? `фиксированная цена золота ${formatUsdPrecise(fixedSpot)} — праздники LBMA`
      : "Swissquote";
  return `💰 Прогноз цены золота (Gold Coin) по текущим данным (${source}): ${formatMoneyPrecise(forecastPrice)}${diffLine}`;
}
