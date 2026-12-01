// Server-side fetchers for the Gold Coin page's data sources.
//
// This runs on the server (via the /api/market-data route), never in the
// browser. That's the whole point: kase.kz and nationalbank.kz don't send
// CORS headers, so a browser can't read their responses — but CORS is a
// browser-enforced rule, and a server request has no origin to check. The
// page therefore calls our own /api/market-data, which is same-origin and
// never blocked, and this module does the cross-origin work behind it.
//
// Every source is independent: one failing never fails the others. Failures
// are returned as data so the page can show what went wrong per source.
import type { MarketData } from "@/lib/marketData";
import { loadKaseSnapshot, saveKaseSnapshot } from "@/lib/kaseSnapshot";
import { loadGoldPriceOverride } from "@/lib/nbkGoldOverride";
import { almatyNow, almatyTodayIso, nextBusinessDayIso, previousBusinessDayIso } from "@/lib/goldHistory";
import {
  loadForecastFixing,
  saveForecastFixingIfCloser,
  type GoldForecastFixing,
} from "@/lib/goldForecastFixing";

// Some of these sites reject requests without a browser-like User-Agent.
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

const TIMEOUT_MS = 15_000;

async function request(url: string, options: RequestInit = {}) {
  const response = await fetch(url, {
    ...options,
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { "User-Agent": UA, ...(options.headers ?? {}) },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} от ${url}`);
  }
  return response;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.name === "TimeoutError") {
    return "Источник не ответил вовремя.";
  }
  return err instanceof Error ? err.message : String(err);
}

// Strips markup so numbers can be located in readable text.
function toPlainText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&[a-z]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Two alternatives, tried in order: thousands-grouped ("61 889,33", the real
// site's format) first, then a plain contiguous run ("61889,33"). Making the
// separator optional in a single pattern was ambiguous — greedy \d{1,3}
// could eat into a plain run before a grouped match got a chance, silently
// dropping ungrouped numbers instead of matching them.
const PRICE_PATTERN_SOURCE =
  "\\d{1,3}(?:[\\s\\u00a0\\u202f]\\d{3})+(?:[.,]\\d{1,2})?|\\d{4,6}(?:[.,]\\d{1,2})?";

function toNumber(raw: string): number {
  return parseFloat(raw.replace(/[\s  ]/g, "").replace(",", "."));
}

type NumberHit = { value: number; index: number; raw: string };

function parseNumbers(text: string, min: number, max: number): NumberHit[] {
  const found: NumberHit[] = [];
  for (const match of text.matchAll(new RegExp(PRICE_PATTERN_SOURCE, "g"))) {
    const value = toNumber(match[0]);
    if (Number.isFinite(value) && value >= min && value <= max) {
      found.push({ value, index: match.index, raw: match[0] });
    }
  }
  return found;
}

// Quotes the text a number was actually read from. Re-searching for the
// digits afterwards would land on the first coincidental occurrence instead,
// making the recorded context misreport where the value came from.
function contextAround(text: string, index: number, rawLength: number): string {
  return text.slice(Math.max(0, index - 90), index + rawLength + 90).trim();
}

// --- GOLD SPOT USD (Gold-API.com) -----------------------------------------
// Exported too: the XAU/USD move alert (src/app/api/alerts/xau-move/route.ts)
// reuses this instead of duplicating the fetch.
export async function fetchGoldSpot() {
  const response = await request("https://api.gold-api.com/price/XAU", {
    headers: { Accept: "application/json" },
  });
  const data = (await response.json()) as { price?: number };
  if (typeof data?.price !== "number" || !Number.isFinite(data.price)) {
    throw new Error("В ответе Gold-API.com нет поля price.");
  }
  return { price: data.price };
}

// --- GOLD SPOT USD (Swissquote) -------------------------------------------
// Swissquote's public quote feed: live interbank bid/ask, no key needed.
// Used as a second spot source alongside Gold-API to compare which tracks
// the National Bank's price more closely; the price is the bid/ask mid.
export async function fetchSwissquoteSpot() {
  const response = await request(
    "https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/XAU/USD",
    { headers: { Accept: "application/json" } },
  );
  const data = (await response.json()) as {
    ts?: number;
    spreadProfilePrices?: { bid?: number; ask?: number }[];
  }[];
  const quote = data?.[0];
  const prices = quote?.spreadProfilePrices?.[0];
  if (typeof prices?.bid !== "number" || typeof prices?.ask !== "number") {
    throw new Error("В ответе Swissquote нет цены bid/ask.");
  }
  return {
    price: (prices.bid + prices.ask) / 2,
    asOf: new Date(quote?.ts ?? Date.now()).toISOString(),
  };
}

// --- KASE USDKZT_TOM weighted average -------------------------------------
// Two-step flow: fetch a CSRF token, then POST to the quote-monitor
// endpoint. Node's fetch has no cookie jar, so the session cookies from step
// one are forwarded to step two by hand.
async function fetchKaseLive() {
  const tokenResponse = await request("https://kase.kz/api/accounts/get_token/", {
    headers: { Accept: "application/json" },
  });

  const setCookie = tokenResponse.headers.getSetCookie?.() ?? [];
  const cookieHeader = setCookie
    .map((entry) => entry.split(";")[0])
    .filter(Boolean)
    .join("; ");

  const { csrftoken } = (await tokenResponse.json()) as { csrftoken?: string };
  if (!csrftoken) {
    throw new Error("В ответе KASE нет csrftoken.");
  }

  const watcherResponse = await request("https://kase.kz/api/trades/watcher/", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "X-CSRFToken": csrftoken,
      Referer: "https://kase.kz/ru/account/trades",
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    },
    body: new URLSearchParams({
      instruments: "USDKZT_TOM",
      fields: "averageprc,lastdp,tradestatus",
    }).toString(),
  });

  const data = (await watcherResponse.json()) as {
    is_realtime?: boolean;
    server_time?: string;
    data?: { code?: string; fields?: Record<string, { value?: unknown }> }[];
  };
  const row = data?.data?.find((item) => item.code === "USDKZT_TOM");
  if (!row) {
    throw new Error("В ответе KASE нет строки USDKZT_TOM.");
  }

  const raw = row.fields?.averageprc?.value;
  const averagePrice = typeof raw === "number" ? raw : parseFloat(String(raw));
  if (!Number.isFinite(averagePrice)) {
    throw new Error("В ответе KASE нет значения averageprc.");
  }

  return {
    averagePrice,
    isRealtime: Boolean(data.is_realtime),
    serverTime: data.server_time ?? null,
  };
}

// Wraps fetchKaseLive with a fallback to the last successfully fetched
// value (see kaseSnapshot.ts) for when KASE has nothing right now — most
// commonly outside the ~10:30+ Almaty trading session, when there's no
// average price for the day yet.
// Exported too: the /price command and scheduled price broadcast
// (src/lib/goldForecastPrice.ts) reuse this instead of duplicating it.
export async function fetchKaseAverage() {
  try {
    const live = await fetchKaseLive();
    await saveKaseSnapshot(live);
    return { ...live, stale: false, asOf: new Date().toISOString() };
  } catch (err) {
    const snapshot = await loadKaseSnapshot();
    if (snapshot) {
      return {
        averagePrice: snapshot.averagePrice,
        isRealtime: snapshot.isRealtime,
        serverTime: snapshot.serverTime,
        stale: true,
        asOf: snapshot.fetchedAt,
      };
    }
    throw new Error(
      `${errorMessage(err)} Сохранённых данных с прошлого раза тоже нет — попробуйте позже, в течение торговой сессии (с 10:30 по Алматы).`,
    );
  }
}

// --- National Bank of Kazakhstan: gold per gram, several days -------------
// The page publishes a table of recent days ("# Дата Стоимость" — row
// number, ISO date, tenge figure), so one fetch yields full history. That
// table already skips weekends on its own (a Monday row is followed by the
// prior Friday's), so no business-day filtering is needed here.
const GOLD_KZT_MIN = 5_000;
const GOLD_KZT_MAX = 500_000;
const HISTORY_ROWS_WANTED = 10;

function parseNbkHistoryRows(text: string) {
  const rowPattern = new RegExp(
    `\\b\\d{1,2}\\s+(\\d{4}-\\d{2}-\\d{2})\\s+(${PRICE_PATTERN_SOURCE})`,
    "g",
  );
  const rows: { date: string; pricePerGram: number; index: number; raw: string }[] = [];
  for (const match of text.matchAll(rowPattern)) {
    const price = toNumber(match[2]);
    if (Number.isFinite(price) && price >= GOLD_KZT_MIN && price <= GOLD_KZT_MAX) {
      rows.push({ date: match[1], pricePerGram: price, index: match.index, raw: match[0] });
    }
  }
  return rows;
}

type NbkGoldResult = {
  pricePerGram: number;
  date: string | null;
  strategy: string;
  matchedContext: string;
  history: { date: string; pricePerGram: number }[];
};

async function fetchNbkLive(): Promise<NbkGoldResult> {
  const response = await request("https://nationalbank.kz/ru/gold/zoloto");
  const text = toPlainText(await response.text());

  const tableRows = parseNbkHistoryRows(text);
  if (tableRows.length > 0) {
    const seen = new Set<string>();
    const deduped: typeof tableRows = [];
    for (const row of tableRows) {
      if (seen.has(row.date)) continue;
      seen.add(row.date);
      deduped.push(row);
    }
    deduped.sort((a, b) => b.date.localeCompare(a.date));
    const latest = deduped[0];
    const history = deduped
      .slice(0, HISTORY_ROWS_WANTED)
      .map(({ date, pricePerGram }) => ({ date, pricePerGram }))
      .sort((a, b) => a.date.localeCompare(b.date)); // oldest first, for display

    return {
      pricePerGram: latest.pricePerGram,
      date: latest.date,
      strategy: "table-rows",
      matchedContext: contextAround(text, latest.index, latest.raw.length),
      history,
    };
  }

  // Fallback: no recognizable table (layout changed?). Take the first
  // plausible number rather than fail, but be honest that its date isn't
  // confirmed and that there's no history to show.
  const [fallback] = parseNumbers(text, GOLD_KZT_MIN, GOLD_KZT_MAX);
  if (!fallback) {
    throw new Error("На странице Нацбанка не нашли правдоподобную цену.");
  }
  return {
    pricePerGram: fallback.value,
    date: null,
    strategy: "first-plausible-number",
    matchedContext: contextAround(text, fallback.index, fallback.raw.length),
    history: [] as { date: string; pricePerGram: number }[],
  };
}

// The National Bank typically publishes each day's gold price after the
// fact, so "today" is often still missing from their page during the day.
// When it is, this falls back to a manually entered value for today (see
// nbkGoldOverride.ts) — merged in alongside whatever live history was
// fetched, or used alone if the live fetch failed outright. A live value
// for today always wins over the override once the National Bank actually
// publishes it, so nothing needs to be cleared by hand.
// Exported too: the scheduled price broadcast and /price command
// (src/lib/goldForecastPrice.ts) reuse this for the "vs NBK" diff, same as
// the Gold Coin page.
export async function fetchNbkGold(): Promise<NbkGoldResult> {
  const todayIso = almatyTodayIso();

  let live: NbkGoldResult | null = null;
  let liveError: unknown = null;
  try {
    live = await fetchNbkLive();
  } catch (err) {
    liveError = err;
  }

  const hasToday = live?.history.some((entry) => entry.date === todayIso) ?? false;

  if (!hasToday) {
    const override = await loadGoldPriceOverride(todayIso);
    if (override) {
      const history = [
        ...(live?.history.filter((entry) => entry.date !== todayIso) ?? []),
        { date: todayIso, pricePerGram: override.pricePerGram },
      ].sort((a, b) => a.date.localeCompare(b.date));

      return {
        pricePerGram: override.pricePerGram,
        date: todayIso,
        strategy: "manual-override",
        matchedContext: `Введено вручную (${override.enteredBy}, ${formatAlmatyDateTime(override.enteredAt)}).`,
        history,
      };
    }
  }

  if (live) return live;
  throw liveError instanceof Error ? liveError : new Error(String(liveError));
}

function formatAlmatyDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Asia/Almaty",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

// Independent sanity check: gold spot converted through the KASE rate should
// land on the National Bank's published gram price. They come from entirely
// separate sources, so close agreement is real evidence the scrape read the
// right number, and a large gap signals it grabbed something else.
const TROY_OUNCE_GRAMS = 31.1034768;

function crossCheckGoldGram(
  nbkGold: MarketData["nbkGold"],
  goldSpot: MarketData["goldSpot"],
  kase: MarketData["kase"],
): MarketData["crossCheck"] {
  if (nbkGold.status !== "ok" || goldSpot.status !== "ok" || kase.status !== "ok") {
    return null;
  }
  const expected = (goldSpot.price / TROY_OUNCE_GRAMS) * kase.averagePrice;
  const deviationPercent = ((nbkGold.pricePerGram - expected) / expected) * 100;
  return {
    expectedFromSpot: Number(expected.toFixed(2)),
    deviationPercent: Number(deviationPercent.toFixed(2)),
    // A scrape that picked up an unrelated number would miss by far more
    // than normal spread and timing drift.
    looksConsistent: Math.abs(deviationPercent) <= 5,
  };
}

async function collect<T extends object>(
  fn: () => Promise<T>,
): Promise<({ status: "ok" } & T) | { status: "error"; message: string }> {
  try {
    return { status: "ok", ...(await fn()) };
  } catch (err) {
    return { status: "error", message: errorMessage(err) };
  }
}

// Candidates are considered from 15:00 Almaty; the one closest to the
// 15:30 target wins (see saveForecastFixingIfCloser). 15:30 Almaty is
// 10:30 UTC year-round (Kazakhstan doesn't observe DST).
const FIXING_WINDOW_START_HOUR = 15;
const FIXING_WINDOW_START_MINUTE = 0;
const FIXING_VALID_UNTIL_HOUR = 9;
const FIXING_VALID_UNTIL_MINUTE = 0;

function isInFixingWindow(almatyShifted: Date): boolean {
  return (
    almatyShifted.getUTCHours() > FIXING_WINDOW_START_HOUR ||
    (almatyShifted.getUTCHours() === FIXING_WINDOW_START_HOUR &&
      almatyShifted.getUTCMinutes() >= FIXING_WINDOW_START_MINUTE)
  );
}

function fixingTargetMs(dateIso: string): number {
  return new Date(`${dateIso}T10:30:00.000Z`).getTime();
}

// Same +5h shift almatyNow() uses, applied to an arbitrary timestamp rather
// than "now" — lets kase.asOf (which may be well in the past, from the
// snapshot fallback) be read as Almaty wall-clock time.
function toAlmatyShifted(iso: string): Date {
  return new Date(new Date(iso).getTime() + 5 * 60 * 60 * 1000);
}

// The fixing stays on screen from whenever it was captured until 9:00
// Almaty on the next business day after it — not just until midnight.
// Checks today's fixing first, then falls back to the last business day's
// if we're still inside its validity window.
async function getActiveForecastFixing(): Promise<GoldForecastFixing | null> {
  const todayFixing = await loadForecastFixing(almatyTodayIso());
  if (todayFixing) return todayFixing;

  const prevBizDay = previousBusinessDayIso(almatyNow());
  const prevFixing = await loadForecastFixing(prevBizDay);
  if (!prevFixing) return null;

  const validUntilDate = nextBusinessDayIso(new Date(`${prevBizDay}T00:00:00.000Z`));
  const nowAlmaty = almatyNow();
  const nowDateIso = nowAlmaty.toISOString().slice(0, 10);

  if (nowDateIso < validUntilDate) return prevFixing;
  if (nowDateIso === validUntilDate) {
    const minutesNow = nowAlmaty.getUTCHours() * 60 + nowAlmaty.getUTCMinutes();
    const cutoff = FIXING_VALID_UNTIL_HOUR * 60 + FIXING_VALID_UNTIL_MINUTE;
    if (minutesNow < cutoff) return prevFixing;
  }
  return null;
}

// KASE only trades live roughly 10:30-15:45 Almaty — outside that window
// every fetch falls back to the last snapshot (kase.stale = true), so
// checking kase.asOf itself (live or snapshot) rather than requiring a live
// read right now catches the value that was actually live earlier today,
// whenever someone happens to load the page afterwards, while still
// refusing a snapshot from an earlier day.
//
// Swissquote is the forecast's source; Gold-API is still captured when
// available, only to compare the two against the NBK price later.
async function saveFixingIfInWindow(
  goldSpot: MarketData["goldSpot"],
  swissquoteSpot: MarketData["swissquoteSpot"],
  kase: MarketData["kase"],
): Promise<void> {
  if (swissquoteSpot.status !== "ok" || kase.status !== "ok") return;
  const kaseAsOfAlmaty = toAlmatyShifted(kase.asOf);
  const kaseAsOfDateIso = kaseAsOfAlmaty.toISOString().slice(0, 10);
  if (kaseAsOfDateIso !== almatyTodayIso() || !isInFixingWindow(kaseAsOfAlmaty)) return;
  const distance = Math.abs(new Date(kase.asOf).getTime() - fixingTargetMs(kaseAsOfDateIso));
  await saveForecastFixingIfCloser(
    kaseAsOfDateIso,
    goldSpot.status === "ok" ? goldSpot.price : null,
    swissquoteSpot.price,
    kase.averagePrice,
    kase.asOf,
    distance,
  );
}

// Same fixing capture a page visit does, without the page's other data --
// called by the 15:30 scheduled broadcast so the fixing doesn't depend on
// someone opening the site. Never throws.
export async function captureForecastFixing(): Promise<void> {
  if (!isInFixingWindow(almatyNow())) return;
  const [goldSpot, swissquoteSpot, kase] = await Promise.all([
    collect(fetchGoldSpot),
    collect(fetchSwissquoteSpot),
    collect(fetchKaseAverage),
  ]);
  await saveFixingIfInWindow(goldSpot, swissquoteSpot, kase);
}

export async function collectMarketData(): Promise<MarketData> {
  const [goldSpot, swissquoteSpot, kase, nbkGold] = await Promise.all([
    collect(fetchGoldSpot),
    collect(fetchSwissquoteSpot),
    collect(fetchKaseAverage),
    collect(fetchNbkGold),
  ]);

  await saveFixingIfInWindow(goldSpot, swissquoteSpot, kase);
  const forecastFixing = await getActiveForecastFixing();

  return {
    generatedAt: new Date().toISOString(),
    goldSpot,
    swissquoteSpot,
    kase,
    nbkGold,
    crossCheck: crossCheckGoldGram(nbkGold, goldSpot, kase),
    forecastFixing,
  };
}
