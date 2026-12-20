import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { registerSrcAliases } from "./phone-sync-test-helpers.mjs";

registerSrcAliases();

const tmpRoot = path.join(process.cwd(), ".tmp-tests");
mkdirSync(tmpRoot, { recursive: true });
const dataDir = mkdtempSync(path.join(tmpRoot, "spent-trips-"));
process.env.SPENT_DATA_DIR = dataDir;

test.after(() => {
  globalThis._db?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const { getDb } = await import("../src/server/db/index.ts");
const { createWorkspace } = await import("../src/server/db/queries/workspaces.ts");
const { getCategoryByName, SEEDED_CATEGORY_PARENTS } = await import(
  "../src/server/db/queries/categories.ts"
);

const migrationsDir = path.join(process.cwd(), "src", "server", "db", "migrations");

function childrenOf(db, workspaceId, parentName) {
  return db
    .prepare(
      `SELECT c.name, c.budget_mode AS budgetMode
       FROM categories c
       JOIN categories p ON p.id = c.parent_id
       WHERE c.workspace_id = ? AND p.name = ? AND p.parent_id IS NULL
       ORDER BY c.name`
    )
    .all(workspaceId, parentName);
}

test("migrations 025 to 027 group the travel leaves under Trips & Travel", () => {
  const db = getDb();
  assert.deepEqual(childrenOf(db, 1, "Trips & Travel"), [
    { name: "Activities", budgetMode: "tracking" },
    { name: "Flights", budgetMode: "tracking" },
    { name: "Hotels", budgetMode: "tracking" },
    { name: "Travel", budgetMode: "budgeted" },
    { name: "Travel Insurance", budgetMode: "tracking" },
  ]);
  const travel = getCategoryByName(1, "Travel", "expense");
  assert.match(travel.description, /^Car rental and travel agencies .*NOT tours or attractions \(Activities\), NOT lodging \(Hotels\)/);
  const hotels = getCategoryByName(1, "Hotels", "expense");
  assert.match(hotels.description, /^Lodging: hotels, hostels/);
  assert.match(hotels.description, /NOT tours or attractions \(Activities\)/);
  assert.equal(hotels.icon, "hotel");
  const activities = getCategoryByName(1, "Activities", "expense");
  assert.match(activities.description, /^Things to do on a trip: guided tours/);
  assert.equal(activities.icon, "compass");
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'trip%' ORDER BY name")
    .all()
    .map((row) => row.name);
  assert.deepEqual(tables, ["trip_assignments", "trips"]);
});

test("new workspaces get the Trips & Travel group", () => {
  const db = getDb();
  const ws = createWorkspace("Trips seed test");
  assert.deepEqual(childrenOf(db, ws.id, "Trips & Travel"), [
    { name: "Activities", budgetMode: "tracking" },
    { name: "Flights", budgetMode: "tracking" },
    { name: "Hotels", budgetMode: "tracking" },
    { name: "Travel", budgetMode: "budgeted" },
    { name: "Travel Insurance", budgetMode: "tracking" },
  ]);
});

test("seeded parent map routes the travel leaves to Trips & Travel", () => {
  assert.equal(SEEDED_CATEGORY_PARENTS.Flights, "Trips & Travel");
  assert.equal(SEEDED_CATEGORY_PARENTS.Hotels, "Trips & Travel");
  assert.equal(SEEDED_CATEGORY_PARENTS.Activities, "Trips & Travel");
  assert.equal(SEEDED_CATEGORY_PARENTS.Travel, "Trips & Travel");
  assert.equal(SEEDED_CATEGORY_PARENTS["Travel Insurance"], "Trips & Travel");
});

test("migration 025 handles missing Travel and pre-existing names", () => {
  const edgeDir = mkdtempSync(path.join(tmpRoot, "spent-trips-edge-"));
  const db = new Database(path.join(edgeDir, "edge.db"));
  try {
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
    const run = (file) => {
      db.pragma("foreign_keys = OFF");
      db.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      db.pragma("foreign_keys = ON");
    };
    for (const file of files.filter((f) => f < "025")) run(file);

    // Workspace 1 already has a user-made Flights leaf under Lifestyle.
    const lifestyle = db
      .prepare("SELECT id FROM categories WHERE workspace_id = 1 AND name = 'Lifestyle' AND parent_id IS NULL")
      .get();
    db.prepare(
      `INSERT INTO categories (workspace_id, parent_id, name, color, icon, kind, budget_mode)
       VALUES (1, ?, 'Flights', '#123456', 'plane', 'expense', 'budgeted')`
    ).run(lifestyle.id);

    // Workspace 2 has no categories at all, so no Travel to move.
    db.prepare("INSERT INTO workspaces (id, name, slug) VALUES (2, 'Empty', 'empty')").run();

    // Workspace 3 has a leaf called Trips & Travel inside another group.
    db.prepare("INSERT INTO workspaces (id, name, slug) VALUES (3, 'Odd', 'odd')").run();
    const oddParent = db
      .prepare(
        `INSERT INTO categories (workspace_id, parent_id, name, color, icon, kind, budget_mode)
         VALUES (3, NULL, 'Lifestyle', '#D692BF', 'sparkles', 'expense', 'tracking')`
      )
      .run().lastInsertRowid;
    db.prepare(
      `INSERT INTO categories (workspace_id, parent_id, name, color, icon, kind, budget_mode)
       VALUES (3, ?, 'Trips & Travel', '#4FA3A5', 'plane', 'expense', 'budgeted')`
    ).run(oddParent);
    db.prepare(
      `INSERT INTO categories (workspace_id, parent_id, name, color, icon, kind, budget_mode)
       VALUES (3, NULL, 'Travel', '#64B8D2', 'plane', 'expense', 'budgeted')`
    ).run();

    run("025_trips.sql");

    const flights1 = db
      .prepare("SELECT color, budget_mode AS budgetMode FROM categories WHERE workspace_id = 1 AND name = 'Flights'")
      .all();
    assert.deepEqual(flights1, [{ color: "#123456", budgetMode: "budgeted" }]);
    assert.deepEqual(
      childrenOf(db, 1, "Trips & Travel").map((c) => c.name),
      ["Flights", "Travel", "Travel Insurance"]
    );

    assert.deepEqual(childrenOf(db, 2, "Trips & Travel"), [
      { name: "Flights", budgetMode: "tracking" },
      { name: "Travel Insurance", budgetMode: "tracking" },
    ]);

    const travel3 = db
      .prepare("SELECT parent_id AS parentId FROM categories WHERE workspace_id = 3 AND name = 'Travel'")
      .get();
    assert.equal(travel3.parentId, null);
    const tripsLeaf3 = db
      .prepare("SELECT parent_id AS parentId FROM categories WHERE workspace_id = 3 AND name = 'Trips & Travel'")
      .get();
    assert.equal(tripsLeaf3.parentId, Number(oddParent));
    const count3 = db
      .prepare("SELECT COUNT(*) AS n FROM categories WHERE workspace_id = 3 AND name IN ('Flights', 'Travel Insurance')")
      .get();
    assert.equal(count3.n, 2);
  } finally {
    db.close();
    rmSync(edgeDir, { recursive: true, force: true });
  }
});

test("migration 026 adds Hotels without touching user edits", () => {
  const edgeDir = mkdtempSync(path.join(tmpRoot, "spent-hotels-edge-"));
  const db = new Database(path.join(edgeDir, "edge.db"));
  try {
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
    const run = (file) => {
      db.pragma("foreign_keys = OFF");
      db.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      db.pragma("foreign_keys = ON");
    };
    for (const file of files.filter((f) => f < "026")) run(file);

    // Workspace 1 edited its Travel description.
    db.prepare(
      "UPDATE categories SET description = 'My own travel notes' WHERE workspace_id = 1 AND name = 'Travel'"
    ).run();
    // Workspace 2 already has a user-made hotels leaf and no Trips & Travel group.
    db.prepare("INSERT INTO workspaces (id, name, slug) VALUES (2, 'Own', 'own')").run();
    db.prepare(
      `INSERT INTO categories (workspace_id, parent_id, name, color, icon, kind, budget_mode)
       VALUES (2, NULL, 'hotels', '#123456', 'home', 'expense', 'budgeted')`
    ).run();
    // Workspace 3 has no categories, so its Hotels leaf stays ungrouped.
    db.prepare("INSERT INTO workspaces (id, name, slug) VALUES (3, 'Empty', 'empty')").run();

    run("026_hotels.sql");

    assert.ok(childrenOf(db, 1, "Trips & Travel").some((c) => c.name === "Hotels"));
    const travel1 = db
      .prepare("SELECT description FROM categories WHERE workspace_id = 1 AND name = 'Travel'")
      .get();
    assert.equal(travel1.description, "My own travel notes");
    const flights1 = db
      .prepare("SELECT description FROM categories WHERE workspace_id = 1 AND name = 'Flights'")
      .get();
    assert.match(flights1.description, /NOT hotels \(Hotels\)/);

    const hotels2 = db
      .prepare("SELECT name, color FROM categories WHERE workspace_id = 2 AND lower(name) = 'hotels'")
      .all();
    assert.deepEqual(hotels2, [{ name: "hotels", color: "#123456" }]);

    const hotels3 = db
      .prepare("SELECT parent_id AS parentId FROM categories WHERE workspace_id = 3 AND name = 'Hotels'")
      .get();
    assert.equal(hotels3.parentId, null);
  } finally {
    db.close();
    rmSync(edgeDir, { recursive: true, force: true });
  }
});

test("migration 027 adds Activities without touching user edits", () => {
  const edgeDir = mkdtempSync(path.join(tmpRoot, "spent-activities-edge-"));
  const db = new Database(path.join(edgeDir, "edge.db"));
  try {
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
    const run = (file) => {
      db.pragma("foreign_keys = OFF");
      db.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      db.pragma("foreign_keys = ON");
    };
    for (const file of files.filter((f) => f < "027")) run(file);

    // Workspace 1 edited its Travel description.
    db.prepare(
      "UPDATE categories SET description = 'My own travel notes' WHERE workspace_id = 1 AND name = 'Travel'"
    ).run();
    // Workspace 2 already has a user-made activities leaf and no Trips & Travel group.
    db.prepare("INSERT INTO workspaces (id, name, slug) VALUES (2, 'Own', 'own')").run();
    db.prepare(
      `INSERT INTO categories (workspace_id, parent_id, name, color, icon, kind, budget_mode)
       VALUES (2, NULL, 'activities', '#123456', 'ticket', 'expense', 'budgeted')`
    ).run();

    run("027_activities.sql");

    const activities1 = childrenOf(db, 1, "Trips & Travel").find((c) => c.name === "Activities");
    assert.deepEqual(activities1, { name: "Activities", budgetMode: "tracking" });
    const travel1 = db
      .prepare("SELECT description FROM categories WHERE workspace_id = 1 AND name = 'Travel'")
      .get();
    assert.equal(travel1.description, "My own travel notes");
    const flights1 = db
      .prepare("SELECT description FROM categories WHERE workspace_id = 1 AND name = 'Flights'")
      .get();
    assert.match(flights1.description, /NOT tours \(Activities\)/);
    const parent1 = db
      .prepare("SELECT description FROM categories WHERE workspace_id = 1 AND name = 'Trips & Travel'")
      .get();
    assert.match(parent1.description, /activities/);

    const activities2 = db
      .prepare("SELECT name, color FROM categories WHERE workspace_id = 2 AND lower(name) = 'activities'")
      .all();
    assert.deepEqual(activities2, [{ name: "activities", color: "#123456" }]);
  } finally {
    db.close();
    rmSync(edgeDir, { recursive: true, force: true });
  }
});

let hashCounter = 0;
function seedTransactions(db, workspaceId, rows) {
  const syncRunId = db
    .prepare(
      `INSERT INTO sync_runs (workspace_id, provider, started_at, status, scrape_from_date)
       VALUES (?, 'max_bill', '2026-01-01', 'completed', '2026-01-01')`
    )
    .run(workspaceId).lastInsertRowid;
  const insert = db.prepare(
    `INSERT INTO transactions
       (workspace_id, account_number, date, processed_date, original_amount,
        original_currency, charged_amount, description, type, status,
        provider, sync_run_id, dedup_hash, kind, category_id, category_source)
     VALUES (?, 'demo-card', ?, ?, ?, ?, ?, ?, 'normal', ?, 'max_bill', ?, ?, ?, ?, ?)`
  );
  return rows.map((row) =>
    Number(
      insert.run(
        workspaceId,
        row.date,
        row.date,
        row.originalAmount ?? row.chargedAmount,
        row.currency,
        row.chargedAmount,
        row.description,
        row.status ?? "completed",
        syncRunId,
        `trips-test-${hashCounter++}`,
        row.kind ?? "expense",
        row.categoryId ?? null,
        row.categorySource ?? (row.categoryId ? "ai" : null)
      ).lastInsertRowid
    )
  );
}

const tripsQueries = await import("../src/server/db/queries/trips.ts");

test("trip overview counts completed members only and exposes the queue size", () => {
  const db = getDb();
  const ws = createWorkspace("Trips totals test");
  const other = createWorkspace("Trips other workspace");
  const restaurants = getCategoryByName(ws.id, "Restaurants", "expense");
  const flights = getCategoryByName(ws.id, "Flights", "expense");
  const trip = tripsQueries.createTrip(ws.id, {
    name: "Prague",
    country: "Czechia",
    currency: "CZK",
    startDate: "2026-04-10",
    endDate: "2026-04-15",
  });

  seedTransactions(db, ws.id, [
    { date: "2026-04-11", currency: "Kč", chargedAmount: -100, description: "Demo Kavarna", categoryId: restaurants.id },
    { date: "2026-04-12", currency: "€", chargedAmount: -50, description: "Demo Exchange" },
    { date: "2026-04-13", currency: "Kč", chargedAmount: -30, description: "Demo Bistro", status: "pending" },
    { date: "2026-04-14", currency: "Kč", chargedAmount: 20, description: "Demo Refund" },
    { date: "2026-04-12", currency: "ILS", chargedAmount: -40, description: "Demo Ride App" },
    { date: "2026-03-01", currency: "$", chargedAmount: -700, description: "Demo Airways", categoryId: flights.id },
    { date: "2026-04-12", currency: "Kč", chargedAmount: -999, description: "Demo Transfer", kind: "transfer" },
  ]);

  const overview = tripsQueries.getTripsOverview(ws.id);
  assert.equal(overview.confirmed.length, 1);
  assert.equal(overview.confirmed[0].total, 130);
  assert.equal(overview.confirmed[0].memberCount, 4);
  assert.equal(overview.confirmed[0].days, 6);
  assert.equal(overview.needsTripCount, 1);

  const detail = tripsQueries.getTripDetail(ws.id, trip.id);
  assert.equal(detail.during, 130);
  assert.equal(detail.before, 0);
  assert.equal(detail.pendingCount, 1);
  assert.equal(detail.members.length, 4);
  assert.equal(detail.members[0].originalCurrency, "CZK");

  assert.equal(tripsQueries.getTripDetail(other.id, trip.id), null);
  assert.equal(tripsQueries.getTripsOverview(other.id).confirmed.length, 0);
});

test("suggested trips preview their totals and CRUD stays inside the workspace", () => {
  const db = getDb();
  const ws = createWorkspace("Trips crud test");
  const other = createWorkspace("Trips crud other");
  seedTransactions(db, ws.id, [
    { date: "2026-06-02", currency: "zł", chargedAmount: -80, description: "Demo Restauracja" },
    { date: "2026-06-03", currency: "zł", chargedAmount: -40, description: "Demo Targ" },
  ]);
  const suggested = tripsQueries.createTrip(
    ws.id,
    { name: "Poland Jun 2026", country: "Poland", currency: "PLN", startDate: "2026-06-02", endDate: "2026-06-03" },
    "suggested"
  );
  const overview = tripsQueries.getTripsOverview(ws.id);
  assert.equal(overview.confirmed.length, 0);
  assert.equal(overview.suggested[0].total, 120);

  assert.equal(tripsQueries.updateTrip(other.id, suggested.id, { status: "confirmed" }), null);
  const confirmed = tripsQueries.updateTrip(ws.id, suggested.id, { status: "confirmed", name: "Krakow" });
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.name, "Krakow");

  assert.equal(tripsQueries.deleteTrip(other.id, suggested.id), false);
  assert.equal(tripsQueries.deleteTrip(ws.id, suggested.id), true);
  assert.equal(tripsQueries.getTrip(ws.id, suggested.id), null);
});

test("trip totals skip members categorized Transfers but still list them", () => {
  const db = getDb();
  const ws = createWorkspace("Trips transfers test");
  const restaurants = getCategoryByName(ws.id, "Restaurants", "expense");
  const transfers = getCategoryByName(ws.id, "Transfers", "expense");
  assert.ok(transfers, "seeded Transfers expense category");
  const trip = tripsQueries.createTrip(ws.id, {
    name: "Lisbon",
    country: "Portugal",
    currency: "EUR",
    startDate: "2026-09-10",
    endDate: "2026-09-12",
  });
  const [normalId, transferId] = seedTransactions(db, ws.id, [
    { date: "2026-09-10", currency: "EUR", chargedAmount: -120, description: "Demo Tasca", categoryId: restaurants.id },
    { date: "2026-09-11", currency: "EUR", chargedAmount: -800, description: "Demo Wallet Topup", categoryId: transfers.id },
  ]);

  const detail = tripsQueries.getTripDetail(ws.id, trip.id);
  assert.equal(detail.total, 120);
  assert.equal(detail.during, 120);
  assert.deepEqual(detail.breakdown.map((s) => s.name), ["Restaurants"]);
  assert.deepEqual(detail.members.map((m) => m.id).sort((a, b) => a - b), [normalId, transferId].sort((a, b) => a - b));
  assert.equal(tripsQueries.getTripsOverview(ws.id).confirmed[0].total, 120);
});

test("trip dates round-trip as plain days", () => {
  const ws = createWorkspace("Trips dates test");
  const trip = tripsQueries.createTrip(ws.id, {
    name: "Day trip",
    country: null,
    currency: "ILS",
    startDate: "2026-03-03",
    endDate: "2026-03-03",
  });
  const read = tripsQueries.getTrip(ws.id, trip.id);
  assert.equal(read.startDate, "2026-03-03");
  assert.equal(read.endDate, "2026-03-03");
  const detail = tripsQueries.getTripDetail(ws.id, trip.id);
  assert.equal(detail.total, 0);
  assert.equal(detail.perDay, 0);
  assert.deepEqual(detail.daily, [{ date: "2026-03-03", amount: 0 }]);
});

test("manual assignments override rules, null marks not a trip, delete reverts", () => {
  const db = getDb();
  const ws = createWorkspace("Trips assign test");
  const other = createWorkspace("Trips assign other");
  const local = tripsQueries.createTrip(ws.id, {
    name: "Galil weekend", country: null, currency: "ILS", startDate: "2026-05-01", endDate: "2026-05-02",
  });
  const [zimmer, dinner] = seedTransactions(db, ws.id, [
    { date: "2026-05-01", currency: "ILS", chargedAmount: -890, description: "Demo Zimmer" },
    { date: "2026-05-02", currency: "ILS", chargedAmount: -240, description: "Demo Dinner" },
  ]);
  const [foreignRow] = seedTransactions(db, other.id, [
    { date: "2026-05-01", currency: "ILS", chargedAmount: -10, description: "Demo Other" },
  ]);

  assert.deepEqual(tripsQueries.setTripAssignments(ws.id, [zimmer, dinner], local.id), { ok: true, count: 2 });
  assert.deepEqual(tripsQueries.getTransactionTripInfo(ws.id, [zimmer])[zimmer], {
    kind: "member", tripId: local.id, tripName: "Galil weekend", reason: "manual",
  });
  assert.equal(tripsQueries.getTripsOverview(ws.id).confirmed[0].total, 1130);

  tripsQueries.setTripAssignments(ws.id, [zimmer], null);
  assert.deepEqual(tripsQueries.getTransactionTripInfo(ws.id, [zimmer])[zimmer], { kind: "none", manualNoTrip: true });

  assert.equal(tripsQueries.clearTripAssignments(ws.id, [zimmer]), 1);
  assert.deepEqual(tripsQueries.getTransactionTripInfo(ws.id, [zimmer])[zimmer], { kind: "none", manualNoTrip: false });

  assert.deepEqual(tripsQueries.setTripAssignments(ws.id, [foreignRow], local.id), { ok: false, reason: "unknown-transactions" });
  assert.deepEqual(tripsQueries.setTripAssignments(other.id, [foreignRow], local.id), { ok: false, reason: "trip-not-found" });
  const suggested = tripsQueries.createTrip(ws.id, {
    name: "Maybe", country: null, currency: "CZK", startDate: "2026-06-01", endDate: "2026-06-02",
  }, "suggested");
  assert.deepEqual(tripsQueries.setTripAssignments(ws.id, [dinner], suggested.id), { ok: false, reason: "trip-not-confirmed" });
  assert.equal(tripsQueries.clearTripAssignments(other.id, [dinner]), 0);

  tripsQueries.deleteTrip(ws.id, local.id);
  const left = db.prepare("SELECT COUNT(*) AS n FROM trip_assignments WHERE transaction_id = ?").get(dinner);
  assert.equal(left.n, 0);
});

test("needs-a-trip queue lists travel rows with ranked suggestions", () => {
  const db = getDb();
  const ws = createWorkspace("Trips queue test");
  const flights = getCategoryByName(ws.id, "Flights", "expense");
  const japan = tripsQueries.createTrip(ws.id, {
    name: "Japan", country: "Japan", currency: "JPY", startDate: "2026-08-01", endDate: "2026-08-10",
  });
  const usa = tripsQueries.createTrip(ws.id, {
    name: "New York", country: "United States", currency: "USD", startDate: "2026-07-15", endDate: "2026-07-20",
  });
  const [flight] = seedTransactions(db, ws.id, [
    { date: "2026-06-20", currency: "$", chargedAmount: -5400, description: "Demo Airways", categoryId: flights.id },
  ]);

  const queue = tripsQueries.getNeedsTripQueue(ws.id);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].transaction.id, flight);
  assert.equal(queue[0].transaction.originalCurrency, "USD");
  assert.equal(queue[0].cause, "travel-category");
  assert.deepEqual(queue[0].suggestions.map((s) => s.id), [usa.id, japan.id]);
  assert.equal(tripsQueries.getNeedsTripCount(ws.id), 1);

  tripsQueries.setTripAssignments(ws.id, [flight], japan.id);
  assert.equal(tripsQueries.getNeedsTripCount(ws.id), 0);
});

test("rejected assignment batches write nothing", () => {
  const db = getDb();
  const ws = createWorkspace("Trips atomic test");
  const other = createWorkspace("Trips atomic other");
  const trip = tripsQueries.createTrip(ws.id, {
    name: "Eilat", country: null, currency: "ILS", startDate: "2026-04-01", endDate: "2026-04-03",
  });
  const dismissed = tripsQueries.createTrip(ws.id, {
    name: "Skipped", country: null, currency: "EUR", startDate: "2026-03-01", endDate: "2026-03-02",
  }, "dismissed");
  const [hotel] = seedTransactions(db, ws.id, [
    { date: "2026-04-01", currency: "ILS", chargedAmount: -700, description: "Demo Hotel" },
  ]);
  const [foreignRow] = seedTransactions(db, other.id, [
    { date: "2026-04-01", currency: "ILS", chargedAmount: -20, description: "Demo Kiosk" },
  ]);
  const countFor = (wsId) =>
    db.prepare("SELECT COUNT(*) AS n FROM trip_assignments WHERE workspace_id IN (?, ?)").get(wsId, other.id).n;

  assert.deepEqual(tripsQueries.setTripAssignments(ws.id, [hotel, foreignRow], trip.id), { ok: false, reason: "unknown-transactions" });
  assert.deepEqual(tripsQueries.setTripAssignments(ws.id, [hotel, foreignRow], null), { ok: false, reason: "unknown-transactions" });
  assert.deepEqual(tripsQueries.setTripAssignments(ws.id, [hotel], dismissed.id), { ok: false, reason: "trip-not-confirmed" });
  assert.deepEqual(tripsQueries.setTripAssignments(ws.id, [hotel], 999999), { ok: false, reason: "trip-not-found" });
  assert.equal(countFor(ws.id), 0);
});

const { detectTripSuggestions, runTripDetectionSafely } = await import(
  "../src/server/trips/detection.ts"
);

test("detection suggests a trip once and never brings a dismissed one back", () => {
  const db = getDb();
  const ws = createWorkspace("Trips detect test");
  seedTransactions(db, ws.id, [
    { date: "2026-06-02", currency: "zł", chargedAmount: -80, description: "Demo Restauracja" },
    { date: "2026-06-03", currency: "zł", chargedAmount: -40, description: "Demo Targ" },
    { date: "2026-06-05", currency: "zł", chargedAmount: -60, description: "Demo Basen" },
    { date: "2026-06-04", currency: "$", chargedAmount: -70, description: "SHEIN.COM DEMO" },
    { date: "2026-06-04", currency: "ILS", chargedAmount: -30, description: "Demo Local" },
    { date: "2026-07-01", currency: "₪", chargedAmount: -30, description: "Demo Local 2" },
  ]);

  const created = detectTripSuggestions(ws.id);
  assert.equal(created.length, 1);
  assert.equal(created[0].status, "suggested");
  assert.equal(created[0].currency, "PLN");
  assert.equal(created[0].name, "Poland Jun 2026");
  assert.equal(created[0].country, "Poland");
  assert.equal(created[0].startDate, "2026-06-02");
  assert.equal(created[0].endDate, "2026-06-05");

  assert.equal(runTripDetectionSafely(ws.id), 0);
  tripsQueries.updateTrip(ws.id, created[0].id, { status: "dismissed" });
  assert.equal(runTripDetectionSafely(ws.id), 0);
});

test("an import commit runs trip detection", async () => {
  const { commitImportFiles } = await import("../src/server/imports/import-transactions.ts");
  const ws = createWorkspace("Trips import hook test");
  const row = (date, originalAmount, description) => ({
    accountNumber: "demo-card",
    date,
    processedDate: date,
    originalAmount,
    originalCurrency: "zł",
    chargedAmount: originalAmount / 100,
    description,
    type: "normal",
    status: "completed",
  });
  await commitImportFiles(
    ws.id,
    ws.name,
    [
      {
        fileName: "demo.xlsx",
        kind: "card",
        templateType: "max_bill",
        rows: [
          row("2026-09-01", -8000, "Demo Restauracja"),
          row("2026-09-02", -4000, "Demo Targ"),
          row("2026-09-03", -6000, "Demo Basen"),
        ],
      },
    ],
    { categorize: false }
  );
  const suggested = tripsQueries.getTripsOverview(ws.id).suggested;
  assert.equal(suggested.length, 1);
  assert.equal(suggested[0].currency, "PLN");
});

test("detection failures never throw from the safe wrapper", () => {
  const db = getDb();
  const ws = createWorkspace("Trips failure test");
  const original = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" "));
  db.exec("ALTER TABLE trips RENAME TO trips_bak");
  try {
    assert.equal(runTripDetectionSafely(ws.id), 0);
  } finally {
    db.exec("ALTER TABLE trips_bak RENAME TO trips");
    console.error = original;
  }
  assert.equal(logged.length, 1);
  assert.ok(logged[0].startsWith(`Trip detection failed for workspace ${ws.id}:`));
});

test("re-categorize targets the trip's AI-labeled Travel members only", () => {
  const db = getDb();
  const ws = createWorkspace("Trips recategorize test");
  const other = createWorkspace("Trips recategorize other");
  const travel = getCategoryByName(ws.id, "Travel", "expense");
  const restaurants = getCategoryByName(ws.id, "Restaurants", "expense");
  const trip = tripsQueries.createTrip(ws.id, {
    name: "Prague", country: "Czechia", currency: "CZK", startDate: "2026-04-10", endDate: "2026-04-15",
  });
  const [aiTravel] = seedTransactions(db, ws.id, [
    { date: "2026-04-11", currency: "Kč", chargedAmount: -100, description: "Demo Kavarna", categoryId: travel.id },
    { date: "2026-04-11", currency: "Kč", chargedAmount: -900, description: "Demo Hotel", categoryId: travel.id, categorySource: "user" },
    { date: "2026-04-12", currency: "Kč", chargedAmount: -80, description: "Demo Bistro", categoryId: restaurants.id },
    { date: "2026-06-01", currency: "ILS", chargedAmount: -50, description: "Demo Local Tour", categoryId: travel.id },
    { date: "2026-04-13", currency: "Kč", chargedAmount: 60, description: "Demo Tour Refund", categoryId: travel.id, kind: "income" },
  ]);

  const detail = tripsQueries.getTripDetail(ws.id, trip.id);
  assert.ok(detail.members.some((m) => m.description === "Demo Tour Refund"), "income Travel row is a member");
  assert.deepEqual(tripsQueries.getTravelRecategorizeIds(ws.id, trip.id), [aiTravel]);
  assert.equal(tripsQueries.getTripDetail(ws.id, trip.id).travelRecategorizableCount, 1);
  assert.equal(tripsQueries.getTravelRecategorizeIds(other.id, trip.id), null);
});

test("home needs-attention counts include transactions that need a trip", async () => {
  const { getNeedsAttentionCounts } = await import("../src/server/db/queries/home.ts");
  const db = getDb();
  const ws = createWorkspace("Trips home test");
  const flights = getCategoryByName(ws.id, "Flights", "expense");
  seedTransactions(db, ws.id, [
    { date: "2026-06-20", currency: "$", chargedAmount: -5400, description: "Demo Airways", categoryId: flights.id },
  ]);
  assert.equal(getNeedsAttentionCounts(ws.id).needsTrip, 1);
  // Not limited to the month selected on Home: the flight was bought in June.
  assert.equal(
    getNeedsAttentionCounts(ws.id, { from: "2026-09-01", to: "2026-09-30" }).needsTrip,
    1
  );
});

test("migration links Trip X to X by name", () => {
  const edgeDir = mkdtempSync(path.join(tmpRoot, "spent-trip-versions-edge-"));
  const db = new Database(path.join(edgeDir, "edge.db"));
  try {
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
    const run = (file) => {
      db.pragma("foreign_keys = OFF");
      db.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      db.pragma("foreign_keys = ON");
    };
    for (const file of files.filter((f) => f < "030")) run(file);

    const insert = db.prepare(
      `INSERT INTO categories (workspace_id, parent_id, name, color, icon, kind, budget_mode)
       VALUES (?, ?, ?, '#123456', 'circle-dot', ?, 'tracking')`
    );
    const add = (ws, name, parentId = null, kind = "expense") =>
      Number(insert.run(ws, parentId, name, kind).lastInsertRowid);
    const idOf = (ws, name, kind = "expense") =>
      db.prepare("SELECT id FROM categories WHERE workspace_id = ? AND name = ? AND kind = ?").get(ws, name, kind).id;

    const trips1 = idOf(1, "Trips & Travel");
    // Everyday leaf under a group.
    const tripRestaurants = add(1, "Trip Restaurants", trips1);
    // Everyday leaf at the top level.
    const bakeries = add(1, "Bakeries");
    const tripBakeries = add(1, "Trip Bakeries", trips1);
    // A Trip leaf with no parent is not a trip version.
    const tripGroceries = add(1, "Trip Groceries");
    // <X> has children.
    const tripFood = add(1, "Trip Food", trips1);
    // <X> is itself a trip version.
    const tripTripRestaurants = add(1, "Trip Trip Restaurants", trips1);
    // No <X> at all.
    const tripNothing = add(1, "Trip Nothing Here", trips1);

    // Workspace 2: same names, but its everyday Restaurants is missing.
    db.prepare("INSERT INTO workspaces (id, name, slug) VALUES (2, 'Other', 'other')").run();
    const trips2 = add(2, "Trips & Travel");
    const tripRestaurants2 = add(2, "Trip Restaurants", trips2);
    // Income is never linked.
    const salary2 = add(2, "Pay", null, "income");
    const tripPay2 = add(2, "Trip Pay", trips2, "income");

    run("030_trip_versions.sql");

    const linkOf = (id) =>
      db.prepare("SELECT trip_version_of AS v FROM categories WHERE id = ?").get(id).v;
    assert.equal(linkOf(tripRestaurants), idOf(1, "Restaurants"));
    assert.equal(linkOf(tripBakeries), bakeries);
    assert.equal(linkOf(tripGroceries), null);
    assert.equal(linkOf(tripFood), null);
    assert.equal(linkOf(tripTripRestaurants), null);
    assert.equal(linkOf(tripNothing), null);
    assert.equal(linkOf(tripRestaurants2), null);
    assert.equal(linkOf(tripPay2), null);
    assert.equal(linkOf(salary2), null);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM categories WHERE trip_version_of IS NOT NULL").get().n,
      2
    );

    // 031 gives every linked trip version its everyday category's color.
    db.prepare("UPDATE categories SET color = '#abcdef' WHERE id = ?").run(idOf(1, "Restaurants"));
    db.prepare("UPDATE categories SET color = '#fedcba' WHERE id = ?").run(bakeries);
    run("031_trip_version_colors.sql");
    const colorOf = (id) => db.prepare("SELECT color FROM categories WHERE id = ?").get(id).color;
    assert.equal(colorOf(tripRestaurants), "#abcdef");
    assert.equal(colorOf(tripBakeries), "#fedcba");
    assert.equal(colorOf(tripNothing), "#123456");
    assert.equal(colorOf(tripRestaurants2), "#123456");
  } finally {
    db.close();
    rmSync(edgeDir, { recursive: true, force: true });
  }
});

const { deleteCategory, getAllCategories, getCategoryById, setTripVersionOf } = await import(
  "../src/server/db/queries/categories.ts"
);

function tripVersionFixture(name) {
  const db = getDb();
  const ws = createWorkspace(name);
  const trips = getCategoryByName(ws.id, "Trips & Travel", "expense");
  const insert = db.prepare(
    `INSERT INTO categories (workspace_id, parent_id, name, color, icon, kind)
     VALUES (?, ?, ?, '#123456', 'circle-dot', ?)`
  );
  const add = (catName, parentId = null, kind = "expense") =>
    Number(insert.run(ws.id, parentId, catName, kind).lastInsertRowid);
  return { db, ws, trips, add };
}

test("setTripVersionOf refuses a second trip version for the same everyday category", () => {
  const { ws, trips, add } = tripVersionFixture("Trip versions link test");
  const restaurants = getCategoryByName(ws.id, "Restaurants", "expense");
  const groceries = getCategoryByName(ws.id, "Groceries", "expense");
  const food = { id: add("Synthetic Group") };
  add("Synthetic Child", food.id);
  const tripRestaurants = add("Trip Restaurants", trips.id);
  const tripDining = add("Trip Dining", trips.id);
  const topLevel = add("Loose Leaf");
  const salary = getAllCategories(ws.id, "income")[0];

  assert.deepEqual(setTripVersionOf(ws.id, tripRestaurants, restaurants.id), { ok: true });
  assert.equal(getCategoryById(ws.id, tripRestaurants).tripVersionOf, restaurants.id);
  // Linking copies the everyday color; the everyday category keeps its own.
  assert.equal(getCategoryById(ws.id, tripRestaurants).color, restaurants.color);
  assert.notEqual(restaurants.color, "#123456");
  assert.equal(getCategoryById(ws.id, restaurants.id).color, restaurants.color);
  assert.equal(getCategoryById(ws.id, restaurants.id).tripVersionOf, null);
  assert.equal(
    getAllCategories(ws.id, "expense").find((c) => c.id === tripRestaurants).tripVersionOf,
    restaurants.id
  );
  assert.equal(getCategoryByName(ws.id, "Trip Restaurants", "expense").tripVersionOf, restaurants.id);

  assert.deepEqual(setTripVersionOf(ws.id, tripDining, restaurants.id), {
    ok: false,
    reason: "already-has-version",
  });
  // Relinking the same pair is fine.
  assert.deepEqual(setTripVersionOf(ws.id, tripRestaurants, restaurants.id), { ok: true });

  assert.deepEqual(setTripVersionOf(ws.id, tripDining, tripDining), { ok: false, reason: "self" });
  assert.deepEqual(setTripVersionOf(ws.id, tripDining, 9_999_999), { ok: false, reason: "not-found" });
  assert.deepEqual(setTripVersionOf(ws.id, 9_999_999, groceries.id), { ok: false, reason: "not-found" });
  // The trip version needs a parent and no children; the everyday target no children.
  assert.deepEqual(setTripVersionOf(ws.id, topLevel, groceries.id), { ok: false, reason: "not-leaf" });
  assert.deepEqual(setTripVersionOf(ws.id, trips.id, groceries.id), { ok: false, reason: "not-leaf" });
  assert.deepEqual(setTripVersionOf(ws.id, tripDining, food.id), { ok: false, reason: "not-leaf" });
  // A trip version cannot be an everyday target, and an everyday target cannot become a trip version.
  assert.deepEqual(setTripVersionOf(ws.id, tripDining, tripRestaurants), { ok: false, reason: "not-leaf" });
  assert.deepEqual(setTripVersionOf(ws.id, restaurants.id, groceries.id), { ok: false, reason: "not-leaf" });
  assert.deepEqual(setTripVersionOf(ws.id, tripDining, salary.id), { ok: false, reason: "not-expense" });
  // A top-level everyday leaf is a valid target.
  assert.deepEqual(setTripVersionOf(ws.id, tripDining, topLevel), { ok: true });

  // Another workspace cannot see these ids.
  const other = createWorkspace("Trip versions other ws");
  assert.deepEqual(setTripVersionOf(other.id, tripDining, groceries.id), { ok: false, reason: "not-found" });

  // Null unlinks, and then the everyday category takes a new trip version.
  assert.deepEqual(setTripVersionOf(ws.id, tripRestaurants, null), { ok: true });
  assert.equal(getCategoryById(ws.id, tripRestaurants).tripVersionOf, null);
  assert.deepEqual(setTripVersionOf(ws.id, tripDining, restaurants.id), { ok: true });
});

test("deleting the everyday category clears trip_version_of", () => {
  const { db, ws, trips, add } = tripVersionFixture("Trip versions delete test");
  const bakeries = add("Bakeries");
  const tripBakeries = add("Trip Bakeries", trips.id);
  assert.deepEqual(setTripVersionOf(ws.id, tripBakeries, bakeries), { ok: true });
  assert.equal(deleteCategory(ws.id, bakeries).ok, true);
  const after = getCategoryById(ws.id, tripBakeries);
  assert.equal(after.tripVersionOf, null);
  assert.equal(after.parentId, trips.id);

  // Holds even when foreign keys are off (the phone's sql.js copy does not enforce them).
  const cafes = add("Cafes");
  const tripCafes = add("Trip Cafes", trips.id);
  assert.deepEqual(setTripVersionOf(ws.id, tripCafes, cafes), { ok: true });
  db.pragma("foreign_keys = OFF");
  try {
    assert.equal(deleteCategory(ws.id, cafes).ok, true);
  } finally {
    db.pragma("foreign_keys = ON");
  }
  assert.equal(getCategoryById(ws.id, tripCafes).tripVersionOf, null);

  // Deleting the trip version leaves the everyday category alone.
  const pastries = add("Pastries");
  const tripPastries = add("Trip Pastries", trips.id);
  assert.deepEqual(setTripVersionOf(ws.id, tripPastries, pastries), { ok: true });
  assert.equal(deleteCategory(ws.id, tripPastries).ok, true);
  assert.equal(getCategoryById(ws.id, pastries).tripVersionOf, null);
});

// Trip versions in the categorization pipeline and in learning.
const { categorizeWorkspaceTransactions } = await import("../src/server/sync/categorization.ts");
const { recordMerchantCategory, normalizeMerchant } = await import("../src/server/lib/merchant-memory.ts");
const { recordCorrection } = await import("../src/server/db/queries/category-corrections.ts");
const { applyUserCategory, approveCategory } = await import("../src/server/lib/category-decisions.ts");
const { setGlobalSetting, deleteGlobalSetting } = await import("../src/server/db/queries/settings.ts");

function tripPipelineFixture(name) {
  const { db, ws, trips, add } = tripVersionFixture(name);
  const restaurants = getCategoryByName(ws.id, "Restaurants", "expense").id;
  const groceries = getCategoryByName(ws.id, "Groceries", "expense").id;
  const tripRestaurants = add("Trip Restaurants", trips.id);
  assert.deepEqual(setTripVersionOf(ws.id, tripRestaurants, restaurants), { ok: true });
  // A confirmed trip in EUR: EUR rows dated inside it are members ("during").
  tripsQueries.createTrip(ws.id, {
    name: "Synthetic trip", country: null, currency: "EUR", startDate: "2026-08-01", endDate: "2026-08-05",
  });
  const row = (id) =>
    db
      .prepare(
        "SELECT category_id AS cat, category_source AS source, ai_confidence AS conf, needs_review AS review, category_decided_at AS decidedAt FROM transactions WHERE id = ?"
      )
      .get(id);
  return { db, ws, restaurants, groceries, tripRestaurants, row };
}

test("a memory hit on a trip member lands on the trip version", async () => {
  const { db, ws, restaurants, tripRestaurants, row } = tripPipelineFixture("Trip versions memory test");
  recordMerchantCategory(ws.id, "Synthetic Bistro", restaurants, "expense", "user");
  db.prepare(
    "INSERT INTO categorization_rules (workspace_id, merchant_key, amount, category_id) VALUES (?, ?, ?, ?)"
  ).run(ws.id, normalizeMerchant("Synthetic Museum Cafe"), -40, restaurants);
  // Five past rows, some already in the trip version: the vote counts them as Restaurants.
  seedTransactions(db, ws.id, [
    ...[1, 2].map((d) => ({ date: `2026-03-0${d}`, currency: "ILS", chargedAmount: -30, description: "Synthetic Falafel", categoryId: restaurants })),
    ...[1, 2, 3].map((d) => ({ date: `2026-08-0${d}`, currency: "EUR", chargedAmount: -30, description: "Synthetic Falafel", categoryId: tripRestaurants })),
  ]);
  const [memberMemory, homeMemory, preTripMemory, memberRule, memberHistory, homeHistory] = seedTransactions(db, ws.id, [
    { date: "2026-08-02", currency: "EUR", chargedAmount: -55, description: "Synthetic Bistro" },
    { date: "2026-09-10", currency: "ILS", chargedAmount: -55, description: "Synthetic Bistro" },
    // Before the trip in its currency: a "pre" member, which keeps the everyday category.
    { date: "2026-07-01", currency: "EUR", chargedAmount: -55, description: "Synthetic Bistro" },
    { date: "2026-08-03", currency: "EUR", chargedAmount: -40, description: "Synthetic Museum Cafe" },
    { date: "2026-08-04", currency: "EUR", chargedAmount: -30, description: "Synthetic Falafel" },
    { date: "2026-09-11", currency: "ILS", chargedAmount: -30, description: "Synthetic Falafel" },
  ]);

  await categorizeWorkspaceTransactions(ws.id, "Trip versions memory test");

  assert.deepEqual(row(memberMemory), { cat: tripRestaurants, source: "ai", conf: null, review: 0, decidedAt: null });
  assert.equal(row(homeMemory).cat, restaurants);
  assert.equal(row(preTripMemory).cat, restaurants);
  assert.deepEqual(row(memberRule), { cat: tripRestaurants, source: "user", conf: null, review: 0, decidedAt: null });
  assert.equal(row(memberHistory).cat, tripRestaurants);
  assert.equal(row(homeHistory).cat, restaurants);
  // Memory still holds the everyday category.
  const memory = db
    .prepare("SELECT category_id AS cat FROM merchant_categories WHERE workspace_id = ? AND merchant_key = ?")
    .get(ws.id, normalizeMerchant("Synthetic Bistro"));
  assert.equal(memory.cat, restaurants);
});

test("a correction to a trip version teaches merchant memory the everyday category", () => {
  const { db, ws, restaurants, groceries, tripRestaurants, row } = tripPipelineFixture("Trip versions learning test");
  const memoryFor = (description) =>
    db
      .prepare("SELECT category_id AS cat, source FROM merchant_categories WHERE workspace_id = ? AND merchant_key = ?")
      .get(ws.id, normalizeMerchant(description));
  const corrections = () =>
    db
      .prepare("SELECT ai_category_id AS wrong, user_category_id AS correct FROM category_corrections WHERE workspace_id = ?")
      .all(ws.id);
  const [wrongAi, approved, backHome] = seedTransactions(db, ws.id, [
    { date: "2026-08-02", currency: "EUR", chargedAmount: -20, description: "Synthetic Trattoria", categoryId: groceries },
    { date: "2026-08-03", currency: "EUR", chargedAmount: -20, description: "Synthetic Gelato", categoryId: tripRestaurants },
    { date: "2026-08-04", currency: "EUR", chargedAmount: -20, description: "Synthetic Pizzeria", categoryId: tripRestaurants },
  ]);

  // The user picks the trip version: stored as picked, learned as everyday.
  assert.deepEqual(applyUserCategory(ws.id, wrongAi, tripRestaurants, "2026-08-10T00:00:00.000Z"), { ok: true });
  assert.equal(row(wrongAi).cat, tripRestaurants);
  assert.deepEqual(memoryFor("Synthetic Trattoria"), { cat: restaurants, source: "user" });
  assert.deepEqual(corrections(), [{ wrong: groceries, correct: restaurants }]);

  // Approving an AI row in the trip version teaches the everyday category.
  assert.deepEqual(approveCategory(ws.id, approved, "2026-08-10T00:00:00.000Z"), { ok: true });
  assert.deepEqual(memoryFor("Synthetic Gelato"), { cat: restaurants, source: "approved-ai" });

  // Moving a trip member back to the everyday category: the user wins, and it is
  // the same everyday category, so no correction is logged.
  assert.deepEqual(applyUserCategory(ws.id, backHome, restaurants, "2026-08-10T00:00:00.000Z"), { ok: true });
  assert.equal(row(backHome).cat, restaurants);
  assert.deepEqual(memoryFor("Synthetic Pizzeria"), { cat: restaurants, source: "user" });
  assert.equal(corrections().length, 1);
});

test("AI prompt omits trip versions", async () => {
  const { createServer } = await import("node:http");
  const { db, ws, restaurants, groceries, tripRestaurants, row } = tripPipelineFixture("Trip versions prompt test");
  const prompts = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [] }));
      const mappings = Array.from({ length: 10 }, (_, index) => ({ index, categoryName: "Restaurants", confidence: 7 }));
      res.end(JSON.stringify({ message: { content: JSON.stringify(mappings) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  setGlobalSetting("ai_provider", "ollama");
  setGlobalSetting("ai_ollama_url", `http://127.0.0.1:${server.address().port}`);
  try {
    // A past correction into the trip version is shown under its everyday name.
    recordCorrection(ws.id, "Synthetic Grill House", groceries, tripRestaurants, "expense");
    const [member, home] = seedTransactions(db, ws.id, [
      { date: "2026-08-02", currency: "EUR", chargedAmount: -61, description: "Synthetic Taverna" },
      { date: "2026-09-10", currency: "ILS", chargedAmount: -61, description: "Synthetic Diner" },
    ]);
    const sink = (event) => {
      if (event.type === "ai-batch") prompts.push(event);
    };
    await categorizeWorkspaceTransactions(ws.id, "Trip versions prompt test", undefined, sink);

    const expensePrompt = prompts.find((p) => p.kind === "expense");
    assert.equal(expensePrompt.error, null);
    assert.ok(expensePrompt.userPrompt.includes("Restaurants"));
    assert.ok(!expensePrompt.userPrompt.includes("Trip Restaurants"));
    assert.match(expensePrompt.userPrompt, /Synthetic Grill House" → wrong: Groceries, correct: Restaurants/);
    assert.deepEqual(row(member), { cat: tripRestaurants, source: "ai", conf: 7, review: 0, decidedAt: null });
    assert.equal(row(home).cat, restaurants);

    // Clearing the link makes the leaf ordinary: shown to the AI again, never remapped.
    assert.deepEqual(setTripVersionOf(ws.id, tripRestaurants, null), { ok: true });
    prompts.length = 0;
    const [laterMember] = seedTransactions(db, ws.id, [
      { date: "2026-08-04", currency: "EUR", chargedAmount: -62, description: "Synthetic Osteria" },
    ]);
    await categorizeWorkspaceTransactions(ws.id, "Trip versions prompt test", undefined, sink);
    assert.ok(prompts.find((p) => p.kind === "expense").userPrompt.includes("Trip Restaurants"));
    assert.equal(row(laterMember).cat, restaurants);
  } finally {
    deleteGlobalSetting("ai_provider");
    deleteGlobalSetting("ai_ollama_url");
    await new Promise((resolve) => server.close(resolve));
  }
});

// Re-mapping when trips change.
const { remapTripVersions, runTripWrite } = await import("../src/server/trips/remap.ts");
const tripVersionMapping = await import("../src/server/lib/trip-version-mapping.ts");
const { loadTripVersionIndex } = await import("../src/server/lib/trip-version-index.ts");

function remapFixture(name) {
  const fixture = tripPipelineFixture(name);
  const { db, ws } = fixture;
  const decided = (id) =>
    db.prepare("UPDATE transactions SET category_source = 'user', category_decided_at = '2026-08-20T00:00:00.000Z' WHERE id = ?").run(id);
  const trip = tripsQueries.createTrip(
    ws.id,
    { name: "Synthetic later trip", country: null, currency: "GBP", startDate: "2026-10-01", endDate: "2026-10-04" },
    "suggested"
  );
  return { ...fixture, decided, trip };
}

test("a row flipped into a signed everyday category never moves to its trip version", () => {
  const { db, ws, restaurants, tripRestaurants, row } = remapFixture("Trip version kind guard test");
  const { mapToTripVersions } = tripVersionMapping;
  db.prepare("UPDATE categories SET signed = 1 WHERE id = ?").run(restaurants);
  // A bank credit (natural kind income) in the trip's currency and dates,
  // flipped into the signed expense category Restaurants.
  const syncRunId = db
    .prepare(
      `INSERT INTO sync_runs (workspace_id, provider, started_at, status, scrape_from_date)
       VALUES (?, 'hapoalim_bank_account', '2026-01-01', 'completed', '2026-01-01')`
    )
    .run(ws.id).lastInsertRowid;
  const flipped = Number(
    db
      .prepare(
        `INSERT INTO transactions
           (workspace_id, account_number, date, processed_date, original_amount,
            original_currency, charged_amount, description, type, status,
            provider, sync_run_id, dedup_hash, kind, category_id, category_source)
         VALUES (?, '000-000000/00', '2026-08-02', '2026-08-02', 70, 'EUR', 70, 'Synthetic Shared Dinner',
                 'normal', 'completed', 'hapoalim_bank_account', ?, 'trips-kind-guard', 'expense', ?, 'user')`
      )
      .run(ws.id, syncRunId, restaurants).lastInsertRowid
  );
  const [cardMember] = seedTransactions(db, ws.id, [
    { date: "2026-08-02", currency: "EUR", chargedAmount: -70, description: "Synthetic Trattoria", categoryId: restaurants },
  ]);
  // Both are trip members: only the kind keeps the credit out of the version.
  const members = tripsQueries.tripVersionMemberIds(ws.id, [
    { id: flipped, categoryName: "Restaurants" },
    { id: cardMember, categoryName: "Restaurants" },
  ]);
  assert.deepEqual([...members].sort((a, b) => a - b), [flipped, cardMember].sort((a, b) => a - b));

  const index = loadTripVersionIndex(ws.id);
  const mapped = mapToTripVersions(ws.id, [
    { id: flipped, categoryId: restaurants },
    { id: cardMember, categoryId: restaurants },
  ], index);
  assert.deepEqual(mapped, [
    { id: flipped, categoryId: restaurants },
    { id: cardMember, categoryId: tripRestaurants },
  ]);

  // The trip write re-map follows the same rule.
  assert.deepEqual(remapTripVersions(ws.id, [flipped, cardMember]), { moved: 1 });
  assert.equal(row(flipped).cat, restaurants);
  assert.equal(row(cardMember).cat, tripRestaurants);
});

test("confirming a trip moves its members to trip versions", () => {
  const { db, ws, restaurants, tripRestaurants, row, decided, trip } = remapFixture("Remap confirm test");
  const [aiMember, userMember, homeRow] = seedTransactions(db, ws.id, [
    { date: "2026-10-02", currency: "GBP", chargedAmount: -25, description: "Synthetic Pub", categoryId: restaurants },
    { date: "2026-10-03", currency: "GBP", chargedAmount: -35, description: "Synthetic Chippy", categoryId: restaurants },
    { date: "2026-10-03", currency: "ILS", chargedAmount: -45, description: "Synthetic Home Diner", categoryId: restaurants },
  ]);
  decided(userMember);
  db.prepare("UPDATE transactions SET ai_confidence = 3, needs_review = 1 WHERE id = ?").run(aiMember);

  // A suggested trip has no members, so nothing moves yet.
  assert.deepEqual(remapTripVersions(ws.id), { moved: 0 });
  assert.equal(row(aiMember).cat, restaurants);

  runTripWrite(ws.id, () => tripsQueries.updateTrip(ws.id, trip.id, { status: "confirmed" }));
  assert.deepEqual(row(aiMember), { cat: tripRestaurants, source: "ai", conf: 3, review: 1, decidedAt: null });
  assert.deepEqual(row(userMember), {
    cat: tripRestaurants, source: "user", conf: null, review: 0, decidedAt: "2026-08-20T00:00:00.000Z",
  });
  assert.equal(row(homeRow).cat, restaurants);
  // Idempotent.
  assert.deepEqual(remapTripVersions(ws.id), { moved: 0 });
  // No learning: memory and corrections are untouched.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM merchant_categories WHERE workspace_id = ?").get(ws.id).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM category_corrections WHERE workspace_id = ?").get(ws.id).n, 0);

  // Moving the dates away takes the rows back to the everyday category.
  runTripWrite(ws.id, () =>
    tripsQueries.updateTrip(ws.id, trip.id, { startDate: "2026-11-01", endDate: "2026-11-04" })
  );
  assert.equal(row(aiMember).cat, restaurants);
  assert.equal(row(userMember).cat, restaurants);
  assert.equal(row(userMember).decidedAt, "2026-08-20T00:00:00.000Z");
});

test("deleting a trip moves them back", () => {
  const { db, ws, restaurants, tripRestaurants, row, trip } = remapFixture("Remap delete test");
  tripsQueries.updateTrip(ws.id, trip.id, { status: "confirmed" });
  const [member] = seedTransactions(db, ws.id, [
    { date: "2026-10-02", currency: "GBP", chargedAmount: -25, description: "Synthetic Pub", categoryId: restaurants },
  ]);
  assert.deepEqual(remapTripVersions(ws.id), { moved: 1 });
  assert.equal(row(member).cat, tripRestaurants);

  assert.equal(
    runTripWrite(ws.id, () => tripsQueries.deleteTrip(ws.id, 9_999_999), { changed: (ok) => ok }),
    false
  );
  assert.equal(row(member).cat, tripRestaurants);

  assert.equal(
    runTripWrite(ws.id, () => tripsQueries.deleteTrip(ws.id, trip.id), { changed: (ok) => ok }),
    true
  );
  assert.deepEqual(row(member), { cat: restaurants, source: "ai", conf: null, review: 0, decidedAt: null });
});

test("assignment changes re-map only the given rows", () => {
  const { db, ws, restaurants, tripRestaurants, row, trip } = remapFixture("Remap assignment test");
  tripsQueries.updateTrip(ws.id, trip.id, { status: "confirmed" });
  const [homeDinner, other] = seedTransactions(db, ws.id, [
    { date: "2026-09-20", currency: "ILS", chargedAmount: -80, description: "Synthetic Farewell Dinner", categoryId: restaurants },
    { date: "2026-10-02", currency: "GBP", chargedAmount: -25, description: "Synthetic Pub", categoryId: restaurants },
  ]);
  runTripWrite(
    ws.id,
    () => tripsQueries.setTripAssignments(ws.id, [homeDinner], trip.id),
    { transactionIds: [homeDinner], changed: (r) => r.ok }
  );
  assert.equal(row(homeDinner).cat, tripRestaurants);
  // Not in the id list, so left for the next full re-map.
  assert.equal(row(other).cat, restaurants);

  runTripWrite(ws.id, () => tripsQueries.setTripAssignments(ws.id, [homeDinner], null), { transactionIds: [homeDinner] });
  assert.equal(row(homeDinner).cat, restaurants);
  runTripWrite(ws.id, () => tripsQueries.setTripAssignments(ws.id, [homeDinner], trip.id), { transactionIds: [homeDinner] });
  assert.equal(row(homeDinner).cat, tripRestaurants);
  runTripWrite(ws.id, () => tripsQueries.clearTripAssignments(ws.id, [homeDinner]), { transactionIds: [homeDinner] });
  assert.equal(row(homeDinner).cat, restaurants);
});

test("remap never touches a row whose category has no trip version", () => {
  const { db, ws, groceries, restaurants, tripRestaurants, row } = remapFixture("Remap scope test");
  const otherWs = tripPipelineFixture("Remap scope other ws");
  const [groceryMember, uncategorized] = seedTransactions(db, ws.id, [
    { date: "2026-08-02", currency: "EUR", chargedAmount: -15, description: "Synthetic Market", categoryId: groceries },
    { date: "2026-08-02", currency: "EUR", chargedAmount: -16, description: "Synthetic Unknown" },
  ]);
  const [otherMember] = seedTransactions(otherWs.db, otherWs.ws.id, [
    { date: "2026-08-02", currency: "EUR", chargedAmount: -17, description: "Synthetic Cafe", categoryId: otherWs.restaurants },
  ]);
  const before = db.prepare("SELECT * FROM transactions WHERE id IN (?, ?)").all(groceryMember, uncategorized);
  assert.deepEqual(remapTripVersions(ws.id), { moved: 0 });
  assert.deepEqual(db.prepare("SELECT * FROM transactions WHERE id IN (?, ?)").all(groceryMember, uncategorized), before);
  // Another workspace's member is not re-mapped by this workspace's call.
  assert.equal(otherWs.row(otherMember).cat, otherWs.restaurants);

  // A non-member left in the trip version goes back to its everyday category;
  // a row of an unrelated workspace id in the list is ignored.
  const [stray] = seedTransactions(db, ws.id, [
    { date: "2026-09-15", currency: "ILS", chargedAmount: -18, description: "Synthetic Stray", categoryId: tripRestaurants },
  ]);
  assert.deepEqual(remapTripVersions(ws.id, [stray, otherMember]), { moved: 1 });
  assert.equal(row(stray).cat, restaurants);
  assert.equal(otherWs.row(otherMember).cat, otherWs.restaurants);
  assert.deepEqual(remapTripVersions(ws.id, []), { moved: 0 });
});

test("trip writes leave unaffected rows alone, even a manual trip version on a non-member", () => {
  const { db, ws, restaurants, tripRestaurants, row, decided, trip } = remapFixture("Remap scoped test");
  // The fixture's confirmed EUR trip (2026-08-01 to 05) is unrelated to the GBP trip below.
  const [manualLabel, eurMember, gbpMember] = seedTransactions(db, ws.id, [
    // The user filed a home purchase under the trip version without a trip.
    { date: "2026-09-15", currency: "ILS", chargedAmount: -18, description: "Synthetic Manual Label", categoryId: tripRestaurants },
    // An existing member of the unrelated EUR trip left in the everyday leaf by the user.
    { date: "2026-08-02", currency: "EUR", chargedAmount: -19, description: "Synthetic Kept Everyday", categoryId: restaurants },
    { date: "2026-10-02", currency: "GBP", chargedAmount: -25, description: "Synthetic Pub", categoryId: restaurants },
  ]);
  decided(manualLabel);
  decided(eurMember);
  const untouched = () => {
    assert.equal(row(manualLabel).cat, tripRestaurants);
    assert.equal(row(eurMember).cat, restaurants);
  };

  // Confirm (edit) the GBP trip: its member moves, nothing else does.
  runTripWrite(ws.id, () => tripsQueries.updateTrip(ws.id, trip.id, { status: "confirmed" }));
  assert.equal(row(gbpMember).cat, tripRestaurants);
  untouched();

  // Edit its dates away: its former member moves back.
  runTripWrite(
    ws.id,
    () => tripsQueries.updateTrip(ws.id, trip.id, { startDate: "2026-11-01", endDate: "2026-11-04" })
  );
  assert.equal(row(gbpMember).cat, restaurants);
  untouched();

  // Create an unrelated confirmed trip that owns the GBP row again.
  const created = runTripWrite(
    ws.id,
    () => tripsQueries.createTrip(ws.id, {
      name: "Synthetic created trip", country: null, currency: "GBP", startDate: "2026-10-01", endDate: "2026-10-03",
    })
  );
  assert.equal(row(gbpMember).cat, tripRestaurants);
  untouched();

  // Delete it: its member goes back, the manual label stays.
  runTripWrite(ws.id, () => tripsQueries.deleteTrip(ws.id, created.id), { changed: (ok) => ok });
  assert.equal(row(gbpMember).cat, restaurants);
  untouched();
});

test("renaming a trip leaves a member the user moved to the everyday category where it is", () => {
  const { db, ws, restaurants, tripRestaurants, row, decided, trip } = remapFixture("Remap rename test");
  runTripWrite(ws.id, () => tripsQueries.updateTrip(ws.id, trip.id, { status: "confirmed" }));
  const [member] = seedTransactions(db, ws.id, [
    { date: "2026-10-02", currency: "GBP", chargedAmount: -25, description: "Synthetic Pub", categoryId: restaurants },
  ]);
  decided(member);
  runTripWrite(ws.id, () => tripsQueries.updateTrip(ws.id, trip.id, { name: "Synthetic renamed trip" }));
  assert.equal(tripsQueries.getTrip(ws.id, trip.id).name, "Synthetic renamed trip");
  assert.deepEqual(row(member), {
    cat: restaurants, source: "user", conf: null, review: 0, decidedAt: "2026-08-20T00:00:00.000Z",
  });
  assert.notEqual(row(member).cat, tripRestaurants);
});

test("a row that leaves another trip because of an overlap is re-mapped too", () => {
  const { db, ws, restaurants, tripRestaurants, row } = remapFixture("Remap overlap test");
  const [eurRow] = seedTransactions(db, ws.id, [
    { date: "2026-08-03", currency: "USD", chargedAmount: -21, description: "Synthetic Overlap Diner", categoryId: tripRestaurants },
  ]);
  // A second foreign trip over the same days makes the row ambiguous (queue), so it is no longer a member.
  runTripWrite(
    ws.id,
    () => tripsQueries.createTrip(ws.id, {
      name: "Synthetic overlap", country: null, currency: "CHF", startDate: "2026-08-02", endDate: "2026-08-04",
    })
  );
  assert.equal(row(eurRow).cat, restaurants);
});

test("a failed re-map rolls back the trip write", () => {
  const { ws, trip } = remapFixture("Remap atomic test");
  // An id SQLite cannot bind makes the re-map itself throw.
  assert.throws(() =>
    runTripWrite(ws.id, () => tripsQueries.updateTrip(ws.id, trip.id, { name: "Renamed" }), {
      transactionIds: [{}],
    })
  );
  assert.equal(tripsQueries.getTrip(ws.id, trip.id).name, "Synthetic later trip");
});

test("a trip version counts as a travel category for the needs-a-trip queue", () => {
  const { db, ws, add, trips } = tripVersionFixture("Trip versions queue test");
  const tripDining = add("Trip Synthetic Dining", trips.id);
  const lookalike = add("Synthetic Flights Elsewhere");
  const ferries = add("Synthetic Ferries", trips.id);
  tripsQueries.createTrip(ws.id, {
    name: "Synthetic queue trip", country: null, currency: "JPY", startDate: "2026-08-01", endDate: "2026-08-10",
  });
  const [versionRow, ferryRow, lookalikeRow] = seedTransactions(db, ws.id, [
    { date: "2026-06-20", currency: "ILS", chargedAmount: -90, description: "Synthetic Prepaid Dinner", categoryId: tripDining },
    { date: "2026-06-21", currency: "ILS", chargedAmount: -91, description: "Synthetic Ferry", categoryId: ferries },
    { date: "2026-06-22", currency: "ILS", chargedAmount: -92, description: "Synthetic Other", categoryId: lookalike },
  ]);
  const queued = tripsQueries.getNeedsTripQueue(ws.id).map((item) => item.transaction.id).sort((a, b) => a - b);
  assert.deepEqual(queued, [versionRow, ferryRow].sort((a, b) => a - b));
  assert.ok(!queued.includes(lookalikeRow));
  const rows = tripsQueries.loadTripTransactions(ws.id, [versionRow, lookalikeRow]);
  assert.deepEqual(rows.map((r) => r.isTravelCategory), [true, false]);
});

test("trip rows in a trip version carry the everyday category's colors", () => {
  const { db, ws, add, trips } = tripVersionFixture("Trip versions color test");
  const group = add("Synthetic Color Group");
  const everyday = add("Synthetic Bakery Leaf", group);
  db.prepare("UPDATE categories SET color = '#aa0000' WHERE id = ?").run(group);
  db.prepare("UPDATE categories SET color = '#00bb00' WHERE id = ?").run(everyday);
  const version = add("Trip Synthetic Bakery Leaf", trips.id);
  const plainTravel = add("Synthetic Ferries Leaf", trips.id);
  assert.deepEqual(setTripVersionOf(ws.id, version, everyday), { ok: true });
  // A later change to the version's own color does not win over the everyday one.
  db.prepare("UPDATE categories SET color = '#123456' WHERE id = ?").run(version);
  const [versionRow, travelRow] = seedTransactions(db, ws.id, [
    { date: "2026-06-20", currency: "ILS", chargedAmount: -90, description: "Synthetic Croissant", categoryId: version },
    { date: "2026-06-21", currency: "ILS", chargedAmount: -91, description: "Synthetic Ferry Ride", categoryId: plainTravel },
  ]);
  const travelColor = getCategoryById(ws.id, trips.id).color;
  const [v, p] = tripsQueries.loadTripTransactions(ws.id, [versionRow, travelRow]);
  assert.deepEqual(
    { color: v.categoryColor, parentColor: v.parentColor, parentName: v.parentName },
    { color: "#00bb00", parentColor: "#aa0000", parentName: "Trips & Travel" }
  );
  assert.equal(p.parentColor, travelColor);
});

// Settings: the categories route links a trip version, and moves clear stale links.
const { ensureCategory, setCategoryParent } = await import("../src/server/db/queries/categories.ts");

async function patchCategory(workspaceId, id, body) {
  const { PATCH } = await import("../src/app/api/categories/[id]/route.ts");
  const res = await PATCH(
    new Request(`http://127.0.0.1/api/categories/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-workspace-id": String(workspaceId) },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: String(id) }) }
  );
  return { status: res.status, body: await res.json() };
}

test("PATCH tripVersionOf links and unlinks", async () => {
  const { ws, trips, add } = tripVersionFixture("Trip versions route test");
  const restaurants = getCategoryByName(ws.id, "Restaurants", "expense").id;
  const tripDining = add("Trip Synthetic Dining", trips.id);
  const tripMeals = add("Trip Synthetic Meals", trips.id);

  assert.deepEqual(await patchCategory(ws.id, tripDining, { tripVersionOf: restaurants }), {
    status: 200,
    body: { success: true },
  });
  assert.equal(getCategoryById(ws.id, tripDining).tripVersionOf, restaurants);

  // A refusal from setTripVersionOf comes back as its reason code.
  assert.deepEqual(await patchCategory(ws.id, tripMeals, { tripVersionOf: restaurants }), {
    status: 400,
    body: { error: "already-has-version" },
  });
  assert.deepEqual(await patchCategory(ws.id, tripMeals, { tripVersionOf: tripMeals }), {
    status: 400,
    body: { error: "self" },
  });
  assert.deepEqual(await patchCategory(ws.id, restaurants, { tripVersionOf: tripMeals }), {
    status: 400,
    body: { error: "not-leaf" },
  });
  assert.equal((await patchCategory(ws.id, tripMeals, { tripVersionOf: 9_999_999 })).status, 404);
  assert.equal((await patchCategory(ws.id, tripMeals, { tripVersionOf: "x" })).status, 400);
  assert.equal(getCategoryById(ws.id, tripMeals).tripVersionOf, null);

  assert.deepEqual(await patchCategory(ws.id, tripDining, { tripVersionOf: null }), {
    status: 200,
    body: { success: true },
  });
  assert.equal(getCategoryById(ws.id, tripDining).tripVersionOf, null);
});

test("moving categories clears trip version links that are no longer valid", () => {
  const { ws, trips, add } = tripVersionFixture("Trip versions stale move test");
  const restaurants = getCategoryByName(ws.id, "Restaurants", "expense").id;
  const groceries = getCategoryByName(ws.id, "Groceries", "expense").id;
  const looseLeaf = add("Synthetic Loose Leaf");
  const otherGroup = add("Synthetic Group");
  add("Synthetic Group Child", otherGroup);
  const tripRestaurants = add("Trip Restaurants", trips.id);
  const tripGroceries = add("Trip Groceries", trips.id);
  const tripLoose = add("Trip Synthetic Loose", trips.id);
  assert.deepEqual(setTripVersionOf(ws.id, tripRestaurants, restaurants), { ok: true });
  assert.deepEqual(setTripVersionOf(ws.id, tripGroceries, groceries), { ok: true });
  assert.deepEqual(setTripVersionOf(ws.id, tripLoose, looseLeaf), { ok: true });

  // A trip version moved under another parent stays a valid link.
  assert.equal(setCategoryParent(ws.id, tripRestaurants, otherGroup).ok, true);
  assert.equal(getCategoryById(ws.id, tripRestaurants).tripVersionOf, restaurants);

  // A trip version moved to top level has no parent: the link goes.
  assert.equal(setCategoryParent(ws.id, tripRestaurants, null).ok, true);
  assert.equal(getCategoryById(ws.id, tripRestaurants).tripVersionOf, null);

  // An everyday target that gains a child is a group now: the link goes.
  const newChild = add("Synthetic New Child");
  assert.equal(setCategoryParent(ws.id, newChild, looseLeaf).ok, true);
  assert.equal(getCategoryById(ws.id, tripLoose).tripVersionOf, null);

  // Unrelated links are kept.
  assert.equal(getCategoryById(ws.id, tripGroceries).tripVersionOf, groceries);

  // A refused move changes nothing.
  assert.equal(setCategoryParent(ws.id, tripGroceries, tripGroceries).ok, false);
  assert.equal(getCategoryById(ws.id, tripGroceries).tripVersionOf, groceries);
});

test("creating a child under an everyday target clears its trip version link", () => {
  const { ws, trips, add } = tripVersionFixture("Trip versions stale create test");
  // New workspaces have no Food group: a childless top-level "Food" is a valid target.
  const food = add("Food");
  const tripFood = add("Trip Synthetic Food", trips.id);
  assert.deepEqual(setTripVersionOf(ws.id, tripFood, food), { ok: true });
  const groceries = getCategoryByName(ws.id, "Groceries", "expense").id;
  assert.equal(deleteCategory(ws.id, groceries).ok, true);

  // ensureCategory files a seeded name under its seeded parent, so Food gains a child.
  const recreated = ensureCategory(ws.id, "Groceries");
  assert.equal(recreated.parentId, food);
  assert.equal(getCategoryById(ws.id, tripFood).tripVersionOf, null);
});
