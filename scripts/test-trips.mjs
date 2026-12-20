import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import test from "node:test";

const srcRoot = path.join(process.cwd(), "src");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(srcRoot, specifier.slice(2));
      const withExt = path.extname(target) === "" ? `${target}.ts` : target;
      return nextResolve(pathToFileURL(withExt).href, context);
    }
    if (
      specifier.startsWith(".") &&
      path.extname(specifier) === "" &&
      context.parentURL?.includes("/src/")
    ) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { normalizeCurrency, countryForCurrency, getForeignOriginal } = await import(
  "../src/lib/currency.ts"
);
const { isOnlineTransaction } = await import(
  "../src/lib/trips/online-merchants.ts"
);

test("normalizeCurrency maps symbols and Hebrew names to ISO codes", () => {
  const cases = [
    ["₪", "ILS"],
    ['ש"ח', "ILS"],
    ["ש״ח", "ILS"],
    ["NIS", "ILS"],
    ["nis", "ILS"],
    ["$", "USD"],
    ["€", "EUR"],
    ["£", "GBP"],
    ["¥", "JPY"],
    ["Ft", "HUF"],
    ["₩", "KRW"],
    ["฿", "THB"],
    ["zł", "PLN"],
    ["Kč", "CZK"],
    ["₺", "TRY"],
  ];
  for (const [raw, iso] of cases) {
    assert.equal(normalizeCurrency(raw), iso, `raw ${raw}`);
  }
});

test("getForeignOriginal returns the original amount only for foreign currencies", () => {
  assert.deepEqual(getForeignOriginal(-42.5, "€"), { amount: -42.5, currency: "EUR" });
  assert.deepEqual(getForeignOriginal(-12, "usd"), { amount: -12, currency: "USD" });
  assert.equal(getForeignOriginal(-150, "ILS"), null);
  assert.equal(getForeignOriginal(-150, "ש\"ח"), null);
  assert.equal(getForeignOriginal(-150, ""), null);
  assert.equal(getForeignOriginal(0, "EUR"), null);
  assert.equal(getForeignOriginal(Number.NaN, "EUR"), null);
});

test("normalizeCurrency uppercases codes and strips bidi marks and spaces", () => {
  assert.equal(normalizeCurrency("usd"), "USD");
  assert.equal(normalizeCurrency("CZK"), "CZK");
  assert.equal(normalizeCurrency("\u200F Kč \u200E"), "CZK");
  assert.equal(normalizeCurrency(" ש״ח "), "ILS");
  assert.equal(normalizeCurrency(""), "ILS");
  assert.equal(normalizeCurrency(null), "ILS");
  assert.equal(normalizeCurrency(undefined), "ILS");
});

test("countryForCurrency gives a default country and stays empty for shared currencies", () => {
  assert.equal(countryForCurrency("CZK"), "Czechia");
  assert.equal(countryForCurrency("JPY"), "Japan");
  assert.equal(countryForCurrency("GBP"), "United Kingdom");
  assert.equal(countryForCurrency("THB"), "Thailand");
  assert.equal(countryForCurrency("USD"), "United States");
  assert.equal(countryForCurrency("Kč"), "Czechia");
  assert.equal(countryForCurrency("EUR"), "");
  assert.equal(countryForCurrency("ILS"), "");
  assert.equal(countryForCurrency("XYZ"), "");
});

test("online detection matches the merchant list and the Subscriptions category", () => {
  assert.equal(isOnlineTransaction("SHEIN.COM DEMO", null), true);
  assert.equal(isOnlineTransaction("Netflix.com Demo", null), true);
  assert.equal(isOnlineTransaction("ADOBE *DEMO", null), true);
  assert.equal(isOnlineTransaction("SPOTIFY *DEMO", null), true);
  assert.equal(isOnlineTransaction("אמזון דמו", null), true);
  assert.equal(isOnlineTransaction("Demo App", "Subscriptions"), true);
  assert.equal(isOnlineTransaction("Demo Kavarna", "Restaurants"), false);
  assert.equal(isOnlineTransaction("Demo Kavarna", null), false);
});

const { resolveTripMembership } = await import(
  "../src/lib/trips/membership.ts"
);

let nextTxnId = 1;
function txn(overrides) {
  return {
    id: nextTxnId++,
    date: "2026-01-01",
    originalCurrency: "ILS",
    kind: "expense",
    description: "Demo merchant",
    categoryName: null,
    isTravelCategory: false,
    ...overrides,
  };
}

const czkTrip = {
  id: 1,
  currency: "CZK",
  startDate: "2026-04-10",
  endDate: "2026-04-15",
  status: "confirmed",
};
const jpyTrip = {
  id: 2,
  currency: "JPY",
  startDate: "2026-08-01",
  endDate: "2026-08-10",
  status: "confirmed",
};

test("rule 2: foreign spending during a trip joins it, even in a second currency", () => {
  const restaurant = txn({ date: "2026-04-11", originalCurrency: "Kč", description: "Demo Kavarna", categoryName: "Travel" });
  const exchange = txn({ date: "2026-04-12", originalCurrency: "€", description: "Demo Exchange" });
  const bufferStart = txn({ date: "2026-04-08", originalCurrency: "€" });
  const bufferEnd = txn({ date: "2026-04-17", originalCurrency: "€" });
  const afterBuffer = txn({ date: "2026-04-18", originalCurrency: "€" });
  const scraperDate = txn({ date: "2026-04-11T21:00:00.000Z", originalCurrency: "Kč" });
  const localApp = txn({ date: "2026-04-12", originalCurrency: "ILS", description: "Demo Ride App" });
  const online = txn({ date: "2026-04-13", originalCurrency: "$", description: "SHEIN.COM DEMO" });
  const subscription = txn({ date: "2026-04-13", originalCurrency: "$", description: "Demo App", categoryName: "Subscriptions" });

  const result = resolveTripMembership(
    [restaurant, exchange, bufferStart, bufferEnd, afterBuffer, scraperDate, localApp, online, subscription],
    [czkTrip],
    []
  );

  const during = { kind: "member", tripId: 1, reason: "during" };
  assert.deepEqual(result.get(restaurant.id), during);
  assert.deepEqual(result.get(exchange.id), during);
  assert.deepEqual(result.get(bufferStart.id), during);
  assert.deepEqual(result.get(bufferEnd.id), during);
  assert.deepEqual(result.get(scraperDate.id), during);
  const none = { kind: "none", manualNoTrip: false };
  assert.deepEqual(result.get(afterBuffer.id), none);
  assert.deepEqual(result.get(localApp.id), none);
  assert.deepEqual(result.get(online.id), none);
  assert.deepEqual(result.get(subscription.id), none);
});

test("rule 3: same-currency prepayments up to 180 days before join the trip, never USD", () => {
  const hotelPrepay = txn({ date: "2026-04-05", originalCurrency: "¥", description: "Demo Ryokan", categoryName: "Travel" });
  const tooEarly = txn({ date: "2026-01-31", originalCurrency: "¥" });
  const czkTwoDaysBefore = txn({ date: "2026-04-07", originalCurrency: "Kč" });
  const usdTour = txn({ date: "2026-08-04", originalCurrency: "$", description: "Demo City Tour" });
  const usdBefore = txn({ date: "2026-07-01", originalCurrency: "$", description: "Demo Gear Shop" });

  const result = resolveTripMembership(
    [hotelPrepay, tooEarly, czkTwoDaysBefore, usdTour, usdBefore],
    [czkTrip, jpyTrip],
    []
  );

  assert.deepEqual(result.get(hotelPrepay.id), { kind: "member", tripId: 2, reason: "pre" });
  assert.deepEqual(result.get(tooEarly.id), { kind: "none", manualNoTrip: false });
  assert.deepEqual(result.get(czkTwoDaysBefore.id), { kind: "member", tripId: 1, reason: "pre" });
  assert.deepEqual(result.get(usdTour.id), { kind: "member", tripId: 2, reason: "during" });
  assert.deepEqual(result.get(usdBefore.id), { kind: "none", manualNoTrip: false });
});

test("rule 4: travel categories without a trip go to the queue with ranked suggestions", () => {
  const usdTrip = { id: 30, currency: "USD", startDate: "2026-07-15", endDate: "2026-07-20", status: "confirmed" };
  const flight = txn({ date: "2026-06-20", originalCurrency: "$", description: "Demo Airways", categoryName: "Flights", isTravelCategory: true });
  const insurance = txn({ date: "2026-06-21", originalCurrency: "ILS", description: "Demo Travel Cover", categoryName: "Travel Insurance", isTravelCategory: true });

  const onlyJapan = resolveTripMembership([flight], [jpyTrip], []);
  assert.deepEqual(onlyJapan.get(flight.id), { kind: "queue", cause: "travel-category", suggestedTripIds: [2] });

  const both = resolveTripMembership([flight, insurance], [jpyTrip, usdTrip], []);
  assert.deepEqual(both.get(flight.id), { kind: "queue", cause: "travel-category", suggestedTripIds: [30, 2] });
  assert.deepEqual(both.get(insurance.id), { kind: "queue", cause: "travel-category", suggestedTripIds: [30, 2] });
});

test("rule 4 reads the travel flag, not the category name", () => {
  // A trip version (any leaf under Trips & Travel) queues; a travel-sounding name elsewhere does not.
  const tripVersion = txn({ date: "2026-06-20", originalCurrency: "ILS", categoryName: "Trip Synthetic Dining", isTravelCategory: true });
  const lookalike = txn({ date: "2026-06-20", originalCurrency: "ILS", categoryName: "Flights", isTravelCategory: false });
  const result = resolveTripMembership([tripVersion, lookalike], [jpyTrip], []);
  assert.deepEqual(result.get(tripVersion.id), { kind: "queue", cause: "travel-category", suggestedTripIds: [2] });
  assert.deepEqual(result.get(lookalike.id), { kind: "none", manualNoTrip: false });
});

test("rule 1: manual assignments win, null means not a trip, non-confirmed targets are ignored", () => {
  const dismissedTrip = { id: 9, currency: "CZK", startDate: "2026-04-01", endDate: "2026-04-20", status: "dismissed" };
  const localDinner = txn({ date: "2026-04-12", originalCurrency: "ILS", description: "Demo Bistro" });
  const flight = txn({ date: "2026-06-20", originalCurrency: "$", categoryName: "Flights", isTravelCategory: true });
  const pointsAtDismissed = txn({ date: "2026-04-11", originalCurrency: "Kč" });

  const result = resolveTripMembership(
    [localDinner, flight, pointsAtDismissed],
    [czkTrip, jpyTrip, dismissedTrip],
    [
      { transactionId: localDinner.id, tripId: 1 },
      { transactionId: flight.id, tripId: null },
      { transactionId: pointsAtDismissed.id, tripId: 9 },
    ]
  );

  assert.deepEqual(result.get(localDinner.id), { kind: "member", tripId: 1, reason: "manual" });
  assert.deepEqual(result.get(flight.id), { kind: "none", manualNoTrip: true });
  assert.deepEqual(result.get(pointsAtDismissed.id), { kind: "member", tripId: 1, reason: "during" });
});

test("transfers and unconfirmed trips take no part", () => {
  const suggestedTrip = { id: 40, currency: "PLN", startDate: "2026-05-01", endDate: "2026-05-05", status: "suggested" };
  const transfer = txn({ date: "2026-04-11", originalCurrency: "Kč", kind: "transfer" });
  const pln = txn({ date: "2026-05-02", originalCurrency: "zł" });

  const result = resolveTripMembership([transfer, pln], [czkTrip, suggestedTrip], []);

  assert.equal(result.has(transfer.id), false);
  assert.deepEqual(result.get(pln.id), { kind: "none", manualNoTrip: false });
});

test("rule 2 tie-breaks: same currency wins, otherwise the queue", () => {
  const eurA = { id: 10, currency: "EUR", startDate: "2026-06-01", endDate: "2026-06-10", status: "confirmed" };
  const gbpC = { id: 11, currency: "GBP", startDate: "2026-06-08", endDate: "2026-06-15", status: "confirmed" };
  const eurB = { id: 12, currency: "EUR", startDate: "2026-06-05", endDate: "2026-06-12", status: "confirmed" };
  const gbp = txn({ date: "2026-06-09", originalCurrency: "£" });
  const eur = txn({ date: "2026-06-09", originalCurrency: "€" });
  const chf = txn({ date: "2026-06-09", originalCurrency: "CHF" });

  const result = resolveTripMembership([gbp, eur, chf], [eurA, gbpC, eurB], []);

  assert.deepEqual(result.get(gbp.id), { kind: "member", tripId: 11, reason: "during" });
  assert.deepEqual(result.get(eur.id), { kind: "queue", cause: "ambiguous", suggestedTripIds: [12, 10, 11] });
  assert.deepEqual(result.get(chf.id), { kind: "queue", cause: "ambiguous", suggestedTripIds: [11, 12, 10] });
});

test("rule 3 tie-breaks: nearest upcoming start wins, equal starts go to the queue", () => {
  const thbD = { id: 20, currency: "THB", startDate: "2026-12-01", endDate: "2026-12-10", status: "confirmed" };
  const thbE = { id: 21, currency: "THB", startDate: "2027-01-20", endDate: "2027-01-30", status: "confirmed" };
  const thbF = { id: 22, currency: "THB", startDate: "2027-03-01", endDate: "2027-03-05", status: "confirmed" };
  const thbG = { id: 23, currency: "THB", startDate: "2027-03-01", endDate: "2027-03-10", status: "confirmed" };
  const early = txn({ date: "2026-10-01", originalCurrency: "฿" });
  const tied = txn({ date: "2027-02-15", originalCurrency: "฿" });

  const result = resolveTripMembership([early, tied], [thbD, thbE, thbF, thbG], []);

  assert.deepEqual(result.get(early.id), { kind: "member", tripId: 20, reason: "pre" });
  assert.deepEqual(result.get(tied.id), { kind: "queue", cause: "ambiguous", suggestedTripIds: [22, 23] });
});

const {
  selectDetectionCandidates,
  clusterTripCandidates,
  suggestedTripName,
} = await import("../src/lib/trips/detection.ts");

const detectionCandidates = [
  { id: 101, date: "2026-04-01", currency: "CZK" },
  { id: 102, date: "2026-04-02", currency: "CZK" },
  { id: 103, date: "2026-04-03", currency: "CZK" },
  { id: 104, date: "2026-04-10", currency: "CZK" },
  { id: 105, date: "2026-04-12", currency: "CZK" },
  { id: 106, date: "2026-04-15", currency: "CZK" },
  { id: 107, date: "2026-05-01", currency: "CZK" },
  { id: 108, date: "2026-04-02", currency: "PLN" },
  { id: 109, date: "2026-04-03", currency: "PLN" },
];

test("detection splits on gaps over 3 days and needs 3 transactions", () => {
  assert.deepEqual(clusterTripCandidates(detectionCandidates, []), [
    { currency: "CZK", startDate: "2026-04-01", endDate: "2026-04-03", transactionIds: [101, 102, 103] },
    { currency: "CZK", startDate: "2026-04-10", endDate: "2026-04-15", transactionIds: [104, 105, 106] },
  ]);
});

test("detection skips clusters overlapping any same-currency trip, including dismissed ones", () => {
  const existing = [
    { currency: "CZK", startDate: "2026-04-01", endDate: "2026-04-03" },
    { currency: "PLN", startDate: "2026-04-10", endDate: "2026-04-20" },
  ];
  assert.deepEqual(clusterTripCandidates(detectionCandidates, existing), [
    { currency: "CZK", startDate: "2026-04-10", endDate: "2026-04-15", transactionIds: [104, 105, 106] },
  ]);
});

test("detection candidates exclude ILS, online, non-expense, members and manual no-trip rows", () => {
  const rows = [
    { id: 201, date: "2026-04-10", originalCurrency: "Kč", kind: "expense", description: "Demo Kavarna", categoryName: null },
    { id: 202, date: "2026-04-10", originalCurrency: "ILS", kind: "expense", description: "Demo Ride App", categoryName: null },
    { id: 203, date: "2026-04-10", originalCurrency: "$", kind: "expense", description: "SHEIN.COM DEMO", categoryName: null },
    { id: 204, date: "2026-04-10", originalCurrency: "Kč", kind: "income", description: "Demo Refund", categoryName: null },
    { id: 205, date: "2026-04-10", originalCurrency: "Kč", kind: "expense", description: "Demo Member", categoryName: null },
    { id: 206, date: "2026-04-10", originalCurrency: "Kč", kind: "expense", description: "Demo Not Trip", categoryName: null },
    { id: 207, date: "2026-04-11", originalCurrency: "€", kind: "expense", description: "Demo Ambiguous", categoryName: null },
    { id: 208, date: "2026-04-11T21:00:00.000Z", originalCurrency: "Kč", kind: "expense", description: "Demo Late Night", categoryName: null },
  ];
  const memberships = new Map([
    [205, { kind: "member", tripId: 1, reason: "during" }],
    [206, { kind: "none", manualNoTrip: true }],
    [207, { kind: "queue", cause: "ambiguous", suggestedTripIds: [1, 2] }],
  ]);
  assert.deepEqual(selectDetectionCandidates(rows, memberships), [
    { id: 201, date: "2026-04-10", currency: "CZK" },
    { id: 207, date: "2026-04-11", currency: "EUR" },
    { id: 208, date: "2026-04-11", currency: "CZK" },
  ]);
});

test("suggested trip names use the country, falling back to the currency", () => {
  assert.deepEqual(suggestedTripName({ currency: "CZK", startDate: "2026-04-10" }), {
    name: "Czechia Apr 2026",
    country: "Czechia",
  });
  assert.deepEqual(suggestedTripName({ currency: "EUR", startDate: "2026-06-01" }), {
    name: "EUR Jun 2026",
    country: "",
  });
});

test("categorization prompts tell the AI to categorize spending abroad by what it is", async () => {
  const { buildCategorizationPrompt } = await import("../src/server/ai/prompts.ts");
  for (const allowProposals of [false, true]) {
    const prompt = buildCategorizationPrompt(
      [{ description: "Demo Kavarna", amount: -120, currency: "CZK" }],
      [{ name: "Restaurants", description: "Restaurants", parentName: "Food" }],
      allowProposals
    );
    assert.match(
      prompt,
      /Spending abroad is categorized by what it is \(Restaurants, Groceries, Transport, Shopping\)\. Use Hotels for any lodging .*Use Activities for tours, attractions and excursions on a trip\. Use Travel only for car rentals and travel agencies\./
    );
  }
});

const { summarizeTrip, tripPhase } = await import("../src/lib/trips/summary.ts");
const {
  parseTripInput,
  parseTripPatch,
  parseTransactionIds,
  parseAssignmentBody,
} = await import("../src/lib/trips/validation.ts");

function member(id, date, chargedAmount, status, category) {
  return {
    id,
    date,
    chargedAmount,
    status,
    categoryId: category?.id ?? null,
    categoryName: category?.name ?? null,
    categoryColor: category?.color ?? null,
    parentName: category?.parentName ?? null,
    parentColor: category?.parentColor ?? null,
  };
}

const travelCat = { id: 5, name: "Travel", color: "#64B8D2", parentName: "Trips & Travel", parentColor: "#4FA3A5" };
const restaurantsCat = { id: 2, name: "Restaurants", color: "#E89B80", parentName: "Food", parentColor: "#E7A875" };
const groceriesCat = { id: 1, name: "Groceries", color: "#81B482", parentName: "Food", parentColor: "#E7A875" };

test("summarizeTrip counts completed members, splits before and during, and builds a daily series", () => {
  const totals = summarizeTrip({ startDate: "2026-04-10", endDate: "2026-04-15" }, [
    member(1, "2026-02-01", -900, "completed", travelCat),
    member(2, "2026-04-10", -200, "completed", restaurantsCat),
    member(3, "2026-04-10", -100, "completed", groceriesCat),
    member(4, "2026-04-12", -300, "completed", restaurantsCat),
    member(5, "2026-04-12", 50, "completed", restaurantsCat),
    member(6, "2026-04-13", -400, "pending", restaurantsCat),
    member(7, "2026-04-16T09:00:00.000Z", -60, "completed", null),
  ]);

  assert.equal(totals.total, 1510);
  assert.equal(totals.days, 6);
  assert.equal(totals.perDay, 251.67);
  assert.equal(totals.before, 900);
  assert.equal(totals.during, 610);
  assert.equal(totals.memberCount, 7);
  assert.equal(totals.pendingCount, 1);
  assert.deepEqual(
    totals.breakdown.map((s) => [s.name, s.amount, s.share, s.count, s.parentColor]),
    [
      ["Travel", 900, 0.596, 1, "#4FA3A5"],
      ["Restaurants", 450, 0.298, 3, "#E7A875"],
      ["Groceries", 100, 0.0662, 1, "#E7A875"],
      [null, 60, 0.0397, 1, null],
    ]
  );
  assert.deepEqual(totals.daily, [
    { date: "2026-04-10", amount: 300 },
    { date: "2026-04-11", amount: 0 },
    { date: "2026-04-12", amount: 250 },
    { date: "2026-04-13", amount: 0 },
    { date: "2026-04-14", amount: 0 },
    { date: "2026-04-15", amount: 0 },
    { date: "2026-04-16", amount: 60 },
  ]);
  assert.equal(tripPhase("2026-04-09", "2026-04-10"), "before");
  assert.equal(tripPhase("2026-04-10T00:00:00.000Z", "2026-04-10"), "during");
});

test("summarizeTrip puts buffer-day during members in the During phase", () => {
  const early = { ...member(1, "2026-04-09", -120, "completed", restaurantsCat), reason: "during" };
  const prepaid = { ...member(2, "2026-04-09", -500, "completed", travelCat), reason: "pre" };
  const manual = { ...member(3, "2026-04-08", -40, "completed", null), reason: "manual" };
  const totals = summarizeTrip({ startDate: "2026-04-10", endDate: "2026-04-11" }, [early, prepaid, manual]);

  assert.equal(totals.total, 660);
  assert.equal(totals.during, 120);
  assert.equal(totals.before, 540);
  assert.deepEqual(totals.daily, [
    { date: "2026-04-09", amount: 120 },
    { date: "2026-04-10", amount: 0 },
    { date: "2026-04-11", amount: 0 },
  ]);
  assert.equal(tripPhase("2026-04-09", "2026-04-10", "during"), "during");
  assert.equal(tripPhase("2026-04-11", "2026-04-10", "pre"), "before");
  assert.equal(tripPhase("2026-04-09", "2026-04-10", "manual"), "before");
});

test("summarizeTrip stays finite when everything is pending or refunded", () => {
  const pendingOnly = summarizeTrip({ startDate: "2026-05-01", endDate: "2026-05-02" }, [
    member(1, "2026-05-01", -100, "pending", restaurantsCat),
  ]);
  assert.equal(pendingOnly.total, 0);
  assert.equal(pendingOnly.perDay, 0);
  assert.deepEqual(pendingOnly.breakdown, []);
  assert.deepEqual(pendingOnly.daily, [
    { date: "2026-05-01", amount: 0 },
    { date: "2026-05-02", amount: 0 },
  ]);

  const refundOnly = summarizeTrip({ startDate: "2026-05-01", endDate: "2026-05-01" }, [
    member(2, "2026-05-01", 50, "completed", restaurantsCat),
  ]);
  assert.equal(refundOnly.total, -50);
  assert.equal(refundOnly.perDay, -50);
  assert.equal(refundOnly.breakdown[0].share, 0);
  assert.equal(Number.isFinite(refundOnly.perDay), true);
});

test("parseTripInput normalizes input and reports the first problem", () => {
  assert.deepEqual(
    parseTripInput({ name: " Prague ", country: "Czechia", currency: "Kč", startDate: "2026-04-10", endDate: "2026-04-15" }),
    {
      ok: true,
      value: {
        input: { name: "Prague", country: "Czechia", currency: "CZK", startDate: "2026-04-10", endDate: "2026-04-15" },
        status: "confirmed",
      },
    }
  );
  assert.deepEqual(
    parseTripInput({ name: "Weekend", country: "", currency: "ILS", startDate: "2026-05-01", endDate: "2026-05-02" }).value.input.country,
    null
  );
  assert.deepEqual(parseTripInput(null), { ok: false, error: "invalidBody" });
  assert.deepEqual(parseTripInput({ name: " ", currency: "CZK", startDate: "2026-04-10", endDate: "2026-04-15" }), { ok: false, error: "nameRequired" });
  assert.deepEqual(parseTripInput({ name: "x".repeat(81), currency: "CZK", startDate: "2026-04-10", endDate: "2026-04-15" }), { ok: false, error: "nameTooLong" });
  assert.deepEqual(parseTripInput({ name: "Trip", currency: "€uro", startDate: "2026-04-10", endDate: "2026-04-15" }), { ok: false, error: "currencyInvalid" });
  assert.deepEqual(parseTripInput({ name: "Trip", currency: "CZK", startDate: "2026-02-30", endDate: "2026-04-15" }), { ok: false, error: "dateInvalid" });
  assert.deepEqual(parseTripInput({ name: "Trip", currency: "CZK", startDate: "2026-04-15", endDate: "2026-04-10" }), { ok: false, error: "dateOrder" });
  assert.deepEqual(parseTripInput({ name: "Trip", currency: "CZK", startDate: "2026-04-10", endDate: "2026-04-15", status: "bogus" }), { ok: false, error: "statusInvalid" });
});

test("parseTripPatch validates partial edits against the stored dates", () => {
  const current = { startDate: "2026-04-10", endDate: "2026-04-15" };
  assert.deepEqual(parseTripPatch({ endDate: "2026-04-01" }, current), { ok: false, error: "dateOrder" });
  assert.deepEqual(parseTripPatch({ startDate: "2026-04-20" }, current), { ok: false, error: "dateOrder" });
  assert.deepEqual(parseTripPatch({ startDate: "2026-04-10T00:00:00.000Z" }, current), { ok: false, error: "dateInvalid" });
  assert.deepEqual(parseTripPatch({ status: "dismissed" }, current), { ok: true, value: { status: "dismissed" } });
  assert.deepEqual(parseTripPatch({ currency: "¥", country: " " }, current), { ok: true, value: { currency: "JPY", country: null } });
  assert.deepEqual(parseTripPatch({}, current), { ok: false, error: "empty" });
});

test("assignment bodies accept positive integer ids and a trip id or null", () => {
  assert.deepEqual(parseTransactionIds([3, 1, 3]), [3, 1]);
  assert.equal(parseTransactionIds([]), null);
  assert.equal(parseTransactionIds([1, "2"]), null);
  assert.equal(parseTransactionIds([0]), null);
  assert.equal(parseTransactionIds(Array.from({ length: 1001 }, (_, i) => i + 1)), null);
  assert.deepEqual(parseAssignmentBody({ transactionIds: [1, 2], tripId: 7 }), { transactionIds: [1, 2], tripId: 7 });
  assert.deepEqual(parseAssignmentBody({ transactionIds: [1], tripId: null }), { transactionIds: [1], tripId: null });
  assert.equal(parseAssignmentBody({ transactionIds: [1] }), null);
  assert.equal(parseAssignmentBody({ transactionIds: [1], tripId: -2 }), null);
});

const transfersCat = { id: 9, name: "Transfers", color: "#999999", parentName: "Money Movement", parentColor: "#888888" };

test("summarizeTrip lists Transfers members but leaves them out of every figure", () => {
  // Same rule as Home: a row categorized Transfers is money movement, not trip spend.
  const totals = summarizeTrip({ startDate: "2026-07-01", endDate: "2026-07-02" }, [
    member(1, "2026-07-01", -100, "completed", restaurantsCat),
    member(2, "2026-07-01", -500, "completed", transfersCat),
    member(3, "2026-06-01", -300, "completed", transfersCat),
  ]);
  assert.equal(totals.total, 100);
  assert.equal(totals.perDay, 50);
  assert.equal(totals.before, 0);
  assert.equal(totals.during, 100);
  assert.equal(totals.memberCount, 3);
  assert.equal(totals.pendingCount, 0);
  assert.deepEqual(totals.breakdown.map((s) => [s.name, s.amount, s.share]), [["Restaurants", 100, 1]]);
  assert.deepEqual(totals.daily, [
    { date: "2026-07-01", amount: 100 },
    { date: "2026-07-02", amount: 0 },
  ]);
});

const { buildTripTransactionsHref, parseTransactionsRange } = await import(
  "../src/lib/trips/range-link.ts"
);

test("trip transactions link round-trips through the URL", async () => {
  const href = buildTripTransactionsHref({ startDate: "2026-04-10", endDate: "2026-04-15" });
  assert.equal(href, "/transactions?from=2026-04-10&to=2026-04-15&source=all");
  const params = new URL(href, "http://localhost").searchParams;
  assert.deepEqual(parseTransactionsRange(params), { from: "2026-04-10", to: "2026-04-15" });
  // The shared /transactions URL parser picks up the source the link sets.
  const { parseTransactionsUrlState } = await import("../src/lib/transactions-url.ts");
  assert.equal(parseTransactionsUrlState(params).source, "all");
  assert.deepEqual(
    parseTransactionsRange(new URLSearchParams("from=2026-04-10&to=2026-04-15")),
    { from: "2026-04-10", to: "2026-04-15" }
  );
  assert.equal(parseTransactionsRange(new URLSearchParams("from=2026-04-15&to=2026-04-10")), null);
  assert.equal(parseTransactionsRange(new URLSearchParams("from=2026-13-01&to=2026-04-10")), null);
  assert.equal(parseTransactionsRange(new URLSearchParams("")), null);
});

const { draftTripFromTransactions } = await import("../src/lib/trips/draft.ts");

test("draft trips take the span, the most common foreign currency and its country", () => {
  assert.deepEqual(
    draftTripFromTransactions(
      [
        { date: "2026-04-12", originalCurrency: "Kč" },
        { date: "2026-04-10T21:00:00.000Z", originalCurrency: "€" },
        { date: "2026-04-11", originalCurrency: "Kč" },
        { date: "2026-04-11", originalCurrency: "ILS" },
      ],
      { locale: "en", fallbackName: "Trip" }
    ),
    { name: "Czechia Apr 2026", country: "Czechia", currency: "CZK", startDate: "2026-04-10", endDate: "2026-04-12" }
  );
  assert.deepEqual(
    draftTripFromTransactions([{ date: "2026-05-02", originalCurrency: "ILS" }], { locale: "en", fallbackName: "Trip" }),
    { name: "Trip May 2026", country: null, currency: "ILS", startDate: "2026-05-02", endDate: "2026-05-02" }
  );
});

const { isTravelCategory, tripPromptSuggestions } = await import("../src/lib/trips/prompt.ts");

test("the category prompt opens only for travel categories still waiting for a trip", () => {
  const japanRef = { id: 2, name: "Japan", country: "Japan", currency: "JPY", startDate: "2026-08-01", endDate: "2026-08-10" };
  const queued = { kind: "queue", suggestions: [japanRef] };
  const categories = [
    { id: 1, name: "Trips & Travel", parentId: null, kind: "expense" },
    { id: 2, name: "Flights", parentId: 1, kind: "expense" },
    { id: 3, name: "Trip Synthetic Dining", parentId: 1, kind: "expense" },
    { id: 4, name: "Food", parentId: null, kind: "expense" },
    { id: 5, name: "Restaurants", parentId: 4, kind: "expense" },
    // A travel name outside the group is not a travel category.
    { id: 6, name: "Hotels", parentId: 4, kind: "expense" },
    // A nested group named like the travel parent does not count.
    { id: 7, name: "trips & travel", parentId: 4, kind: "expense" },
    { id: 8, name: "Synthetic Nested", parentId: 7, kind: "expense" },
  ];
  assert.equal(isTravelCategory(2, categories), true);
  assert.equal(isTravelCategory(3, categories), true);
  assert.equal(isTravelCategory(1, categories), false);
  assert.equal(isTravelCategory(5, categories), false);
  assert.equal(isTravelCategory(6, categories), false);
  assert.equal(isTravelCategory(8, categories), false);
  assert.equal(isTravelCategory(null, categories), false);
  assert.equal(isTravelCategory(99, categories), false);
  assert.deepEqual(tripPromptSuggestions(true, queued), [japanRef]);
  assert.deepEqual(tripPromptSuggestions(true, { kind: "queue", suggestions: [] }), []);
  assert.equal(tripPromptSuggestions(false, queued), null);
  assert.equal(tripPromptSuggestions(true, { kind: "member", tripId: 2, tripName: "Japan", reason: "during" }), null);
  assert.equal(tripPromptSuggestions(true, { kind: "none", manualNoTrip: true }), null);
  assert.equal(tripPromptSuggestions(true, undefined), null);
});

function flattenKeys(obj, prefix = "") {
  return Object.entries(obj).flatMap(([key, value]) =>
    value && typeof value === "object"
      ? flattenKeys(value, `${prefix}${key}.`)
      : [`${prefix}${key}`]
  );
}

test("trip strings exist in English and Hebrew with the same keys and no em dashes", () => {
  const en = JSON.parse(readFileSync("src/i18n/messages/en.json", "utf8"));
  const he = JSON.parse(readFileSync("src/i18n/messages/he.json", "utf8"));
  assert.deepEqual(flattenKeys(he.trips).sort(), flattenKeys(en.trips).sort());
  for (const key of ["Trips & Travel", "Activities", "Flights", "Hotels", "Travel Insurance"]) {
    assert.ok(en.categoriesSeeded[key], `en categoriesSeeded.${key}`);
    assert.ok(he.categoriesSeeded[key], `he categoriesSeeded.${key}`);
  }
  assert.ok(en.nav.trips && he.nav.trips);
  assert.ok(en.home.needsAttentionNeedsTrip && he.home.needsAttentionNeedsTrip);
  const text = JSON.stringify([en.trips, he.trips]);
  assert.equal(text.includes("\u2014"), false);
});

test("foreign amounts lead with the symbol and carry no bidi marks", async () => {
  const { formatOriginalAmount } = await import("../src/lib/trips/format.ts");
  const yen = formatOriginalAmount(-48000, "JPY");
  assert.equal(yen, "¥48,000");
  assert.equal(formatOriginalAmount(12.5, "EUR"), "€12.50");
  const bidiMarks = new RegExp(`[${String.fromCharCode(0x200e, 0x200f, 0x61c)}]`);
  assert.doesNotMatch(yen, bidiMarks);
});

test("trip category picker groups leaves under parents and never offers a parent", async () => {
  const { groupCategoryOptions } = await import("../src/lib/category-options.ts");
  const cat = (id, name, parentId = null) => ({
    id, name, parentId, color: "#000000", icon: null, kind: "expense",
    budgetMode: "budgeted", description: null,
  });
  const groups = groupCategoryOptions([
    cat(1, "Trips & Travel"),
    cat(2, "Flights", 1),
    cat(3, "Food"),
    cat(4, "Hotels", 1),
    cat(5, "Restaurants", 3),
    cat(6, "Loose"),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.parentName, g.options.map((o) => o.name)]),
    [
      ["Food", ["Restaurants"]],
      ["Trips & Travel", ["Flights", "Hotels"]],
      [null, ["Loose"]],
    ]
  );
});

const { buildTripVersionIndex, everydayCategoryId, mappedCategoryId } = await import(
  "../src/lib/trips/trip-versions.ts"
);

// Synthetic ids: 10 everyday leaf with version 20, 11 unrelated leaf.
const tripVersionIndex = () =>
  buildTripVersionIndex([
    { id: 10, tripVersionOf: null },
    { id: 11, tripVersionOf: null },
    { id: 20, tripVersionOf: 10 },
  ]);

test("mappedCategoryId moves members to the trip version and non-members back", () => {
  const index = tripVersionIndex();
  assert.equal(mappedCategoryId(10, true, index), 20);
  assert.equal(mappedCategoryId(20, false, index), 10);
  assert.equal(mappedCategoryId(20, true, index), 20);
  assert.equal(mappedCategoryId(10, false, index), 10);
  assert.equal(mappedCategoryId(11, true, index), 11);
  assert.equal(mappedCategoryId(11, false, index), 11);
});

test("everydayCategoryId maps a trip version to its everyday leaf only", () => {
  const index = tripVersionIndex();
  assert.equal(everydayCategoryId(20, index), 10);
  assert.equal(everydayCategoryId(10, index), 10);
  assert.equal(everydayCategoryId(11, index), 11);
  assert.equal(everydayCategoryId(999, index), 999);
});

test("buildTripVersionIndex keeps the first of two versions of one everyday leaf", () => {
  const index = buildTripVersionIndex([
    { id: 10, tripVersionOf: null },
    { id: 21, tripVersionOf: 10 },
    { id: 20, tripVersionOf: 10 },
  ]);
  assert.deepEqual([...index.everydayToVersion], [[10, 21]]);
  assert.deepEqual([...index.versionOf], [[21, 10]]);
  assert.equal(mappedCategoryId(10, true, index), 21);
  assert.equal(mappedCategoryId(20, false, index), 20);
  assert.equal(everydayCategoryId(20, index), 20);
});

test("canOfferTripVersion: only expense leaves in the travel group that are not an everyday target", async () => {
  const { canOfferTripVersion } = await import("../src/lib/trips/trip-versions.ts");
  // Synthetic ids: 1 travel group, 2 food group, 3 to 8 leaves, 9 income.
  const cat = (id, name, parentId = null, extra = {}) => ({
    id, name, kind: "expense", parentId, tripVersionOf: null, ...extra,
  });
  const all = [
    cat(1, "Trips & Travel"),
    cat(2, "Food"),
    cat(3, "Trip Diners", 1),
    cat(4, "Diners", 2),
    cat(5, "Loose"),
    cat(6, "Trip Linked", 1, { tripVersionOf: 4 }),
    cat(7, "Trip Target", 1),
    cat(8, "Trip Other", 1, { tripVersionOf: 7 }),
    cat(9, "Synthetic Income", null, { kind: "income" }),
    cat(10, "Stale Link", 2, { tripVersionOf: 5 }),
  ];
  const offer = (id) => canOfferTripVersion(all.find((c) => c.id === id), all);
  assert.equal(offer(3), true, "a travel-group leaf");
  assert.equal(offer(6), true, "a linked trip version keeps the control");
  assert.equal(offer(4), false, "a leaf outside the travel group");
  assert.equal(offer(5), false, "a top-level leaf");
  assert.equal(offer(1), false, "the travel group itself");
  assert.equal(offer(7), false, "the everyday target of another trip version");
  assert.equal(offer(9), false, "an income category");
  // A link made before this rule can still be cleared.
  assert.equal(offer(10), true);
  // Group name match ignores case, as isTravelParentName does.
  const lower = all.map((c) => (c.id === 1 ? { ...c, name: "trips & travel" } : c));
  assert.equal(canOfferTripVersion(lower[2], lower), true);
});
