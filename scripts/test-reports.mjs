import { test } from "node:test";
import assert from "node:assert/strict";

const { redactSensitiveDigits } = await import("../src/lib/reports/redact.ts");
const { buildReportDocumentTitle, joinReportParts } = await import("../src/lib/reports/title.ts");

// All strings below are invented and only mirror the shapes seen in exports.

test("redaction masks long digit runs with separators", () => {
  assert.equal(
    redactSensitiveDigits("PAYMENT 4580-1234-5678-9012"),
    "PAYMENT ••••-••••-••••-••••"
  );
  assert.equal(redactSensitiveDigits("ACC 12 345 678901"), "ACC •• ••• ••••••");
  assert.equal(redactSensitiveDigits("העברה 123456789"), "העברה •••••••••");
});

test("redaction masks a 4 digit token after card wording", () => {
  assert.equal(redactSensitiveDigits("כרטיס 1234 חיוב"), "כרטיס •••• חיוב");
  assert.equal(redactSensitiveDigits("Card ending 9876"), "Card ending ••••");
  assert.equal(redactSensitiveDigits("card no. 4321"), "card no. ••••");
});

test("redaction keeps short numbers, years, dates and plain merchant names", () => {
  for (const s of [
    "CAFE 24",
    "HOTEL 2026",
    "סופר 7",
    "TERMINAL 3 PARKING",
    "שופרסל דיל",
    "תשלום 12.05.2026",
    "BOOKING 03/05/2026",
    "",
  ]) {
    assert.equal(redactSensitiveDigits(s), s);
  }
});

test("document title joins parts, drops empties and strips file-name characters", () => {
  assert.equal(
    buildReportDocumentTitle(["Spent", "טיול: יוון/כרתים?", null, "3–9 May 2026"]),
    "Spent - טיול יוון כרתים - 3–9 May 2026"
  );
  assert.equal(buildReportDocumentTitle(["Spent", "  ", undefined, "Trip"]), "Spent - Trip");
});

test("redaction masks common card and account phrasings", () => {
  const cases = [
    ["Card ending in 9876", "Card ending in ••••"],
    ["card number 1234", "card number ••••"],
    ["Card no 1234", "Card no ••••"],
    ["כרטיס מס' 1234", "כרטיס מס' ••••"],
    ["כרטיס המסתיים ב-1234", "כרטיס המסתיים ב-••••"],
    ["VISA 4321", "VISA ••••"],
    ["ויזה 1234", "ויזה ••••"],
    ["ישראכרט 5678", "ישראכרט ••••"],
    ["מסטרקארד 1234", "מסטרקארד ••••"],
    ["****1234", "****••••"],
    ["PAY x1234", "PAY x••••"],
    ["העברה לחשבון 1234567", "העברה לחשבון •••••••"],
    ["סניף 123 חשבון 456789", "סניף ••• חשבון ••••••"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(redactSensitiveDigits(input), expected, input);
  }
});

test("redaction does not treat card words inside other words as card wording", () => {
  assert.equal(redactSensitiveDigits("PENDING 1234"), "PENDING 1234");
});

test("document title strips backslashes", () => {
  assert.equal(buildReportDocumentTitle(["Spent", "Rome\\Paris"]), "Spent - Rome Paris");
});

test("joinReportParts isolates each part so mixed scripts keep their order", () => {
  const FSI = "⁨";
  const PDI = "⁩";
  assert.equal(
    joinReportParts(["יוון", null, "3–9 May 2026", " "]),
    `${FSI}יוון${PDI} · ${FSI}3–9 May 2026${PDI}`
  );
});
