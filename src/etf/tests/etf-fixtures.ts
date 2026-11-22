import { addCalendarDays } from "../../util/ist.js";
import type { DailyBar, EtfRecord } from "../etf.types.js";

/** Real NSE eq_etfseclist.csv header with representative rows (NOKEYETF has a blank Underlying Key). */
export const NSE_ETF_CSV_SAMPLE = [
  "Symbol,Underlying Asset,SecurityName,DateofListing,MarketLot,ISINNumber,FaceValue,ETF Underlying,Underlying Key",
  "NIFTYBEES,Nifty 50,NIPINDETFNIFTYBEES,08-Jan-02,1,INF204KB14I2,1,EQUITY,Nifty 50",
  "LIQUIDBEES,Government Securities,NIPINDETFLIQUIDBEES,16-Jul-03,1,INF732E01037,1000,DEBT,Overnight ETFs and Liquid ETF",
  "GOLDBEES,Gold,NIPINDETFGOLDBEES,19-Mar-07,1,INF204KB17I5,1,COMMODITY,GOLD",
  "MID150BEES,Nifty Midcap 150,NIPPON INDIA ETF NIFTY MIDCAP 150,31-Jan-19,1,INF204KB1882,1,EQUITY,Nifty Midcap 150",
  "NOKEYETF,Nifty Midcap 150,SOME ETF,01-Apr-24,1,INF000000000,10,EQUITY,",
].join("\n");

export function makeEtf(overrides: Partial<EtfRecord> = {}): EtfRecord {
  const symbol = overrides.symbol ?? "NIFTYBEES";
  return {
    symbol,
    securityName: `${symbol} ETF`,
    underlyingAsset: "Nifty 50",
    underlyingIndex: "Nifty 50",
    assetClass: "EQUITY",
    listingDate: "2002-01-08",
    isin: "INF204KB14I2",
    tradingSymbol: `${symbol}-EQ`,
    symboltoken: "10576",
    category: "large_cap",
    ...overrides,
  };
}

/** Bars on every weekday from `fromDate` to `toDate`; close and volume come from the day index. */
export function makeWeekdayBars(
  fromDate: string,
  toDate: string,
  closeForDay: (dayIndex: number, date: string) => number,
  volumeForDay: (dayIndex: number) => number = () => 1000,
): DailyBar[] {
  const bars: DailyBar[] = [];
  let dayIndex = 0;
  for (let date = fromDate; date <= toDate; date = addCalendarDays(date, 1)) {
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) {
      continue;
    }
    bars.push({ date, close: closeForDay(dayIndex, date), volume: volumeForDay(dayIndex) });
    dayIndex++;
  }
  return bars;
}
