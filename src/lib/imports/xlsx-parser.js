// eslint-disable-next-line @typescript-eslint/no-require-imports
const JSZip = require("jszip");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const templateDetector = require("./template-detector.js");
const { detectImportTemplate, normalizeImportHeader } = templateDetector;

const MAX_OPEN_XML_ENTRIES = 1_000;
const MAX_OPEN_XML_EXPANDED_BYTES = 100 * 1024 * 1024;

const IMPORT_TEMPLATE_TYPES = [
  "isracard_bill",
  "cal_bill",
  "hapoalim_bank_account",
  "leumi_bank_account",
  "max_bill",
];

const ILS_SYMBOLS = new Set(["₪", "שח", "ש\"ח", "ILS", "NIS"]);

function asText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    if ("text" in value && typeof value.text === "string") return value.text.trim();
    if ("result" in value) return asText(value.result);
    if ("richText" in value && Array.isArray(value.richText)) {
      return value.richText.map((part) => part.text ?? "").join("").trim();
    }
  }
  return String(value).trim();
}

function asNumber(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = asText(value).replace(/,/g, "").replace(/[₪$€]/g, "").trim();
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function currencyCode(value) {
  const text = asText(value);
  if (!text) return "ILS";
  if (ILS_SYMBOLS.has(text)) return "ILS";
  if (text === "$") return "USD";
  if (text === "€") return "EUR";
  return text;
}

// Statement amount cells are numbers for ILS and text like "€ 24.50" for
// foreign purchases.
function amountWithCurrency(value) {
  if (typeof value === "number") {
    return { amount: Number.isFinite(value) ? value : null, currency: "ILS" };
  }
  const text = asText(value);
  if (!text) return { amount: null, currency: "ILS" };
  const numberText = text.match(/-?[\d,]+(?:\.\d+)?/)?.[0] ?? "";
  const symbol = text.replace(numberText, "").trim();
  const amount = Number(numberText.replace(/,/g, ""));
  return {
    amount: numberText && Number.isFinite(amount) ? amount : null,
    currency: currencyCode(symbol),
  };
}

function localISODate(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

const CAL_BILLING_LINE = /לחיוב ב-(?<day>\d{1,2})\/(?<month>\d{1,2})\/(?<year>\d{4})/;

function findCalBillingDate(sheet, headerRow) {
  for (let rowNo = 1; rowNo < headerRow; rowNo += 1) {
    const date = dateToISO(rowTexts(sheet.getRow(rowNo)).join(" "), [{ re: CAL_BILLING_LINE }]);
    if (date) return date;
  }
  return null;
}

function excelSerialToISO(serial) {
  const epoch = Date.UTC(1899, 11, 30);
  const date = new Date(epoch + serial * 86400000);
  return date.toISOString().slice(0, 10);
}

function dateToISO(value, formats) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "number") return excelSerialToISO(value);
  const text = asText(value);
  for (const format of formats) {
    const match = text.match(format.re);
    if (!match) continue;
    const day = Number(match.groups.day);
    const month = Number(match.groups.month);
    let year = Number(match.groups.year);
    if (year < 100) year += 2000;
    if (!day || !month || !year) return null;
    if (month > 12 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
      return null;
    }
    return `${year.toString().padStart(4, "0")}-${month
      .toString()
      .padStart(2, "0")}-${day.toString().padStart(2, "0")}`;
  }
  return null;
}

function rowValues(row) {
  return row.values ?? [];
}

function rowTexts(row) {
  return rowValues(row).map(asText);
}

function textIncludesAll(values, needles) {
  const joined = values.join("|");
  return needles.every((needle) => joined.includes(needle));
}

function findHeaderRow(sheet, needles) {
  for (let rowNo = 1; rowNo <= sheet.rowCount; rowNo += 1) {
    const texts = rowTexts(sheet.getRow(rowNo)).map(normalizeImportHeader);
    if (textIncludesAll(texts, needles)) return rowNo;
  }
  return null;
}

function rowHasHeaders(values, headers) {
  const normalized = new Set(values.map(normalizeImportHeader));
  return headers.every((header) => normalized.has(header));
}

function headerColumnMap(row) {
  const columns = new Map();
  rowValues(row).forEach((value, index) => {
    const header = normalizeImportHeader(value);
    if (header) columns.set(header, index);
  });
  return columns;
}

// Card exports list purchases as positive amounts and refunds as negative
// ones. Stored amounts use the bank sign (money out is negative), so flip the
// sign instead of forcing it negative, or refunds would count as spending.
function cardAmountFromExport(amount) {
  if (amount == null) return null;
  return amount === 0 ? 0 : -amount;
}

function signedCardAmount(value) {
  return cardAmountFromExport(asNumber(value));
}

function normalizeDescription(parts) {
  return parts.map(asText).filter(Boolean).join(" · ").replace(/\s+/g, " ").trim();
}

function quotedValue(value) {
  return `"${asText(value)}"`;
}

function requiredTextProblem(value, label) {
  return asText(value) ? null : `Missing ${label}`;
}

function requiredDateProblem(value, parsed, label, expected) {
  if (!asText(value)) return `Missing ${label}`;
  return parsed ? null : `Invalid ${label}: ${quotedValue(value)} (expected ${expected})`;
}

function requiredAmountProblem(value, parsed, label) {
  if (!asText(value)) return `Missing ${label}`;
  return parsed == null ? `Invalid ${label}: ${quotedValue(value)} is not a number` : null;
}

function requiredDebitOrCreditProblem(debitValue, debit, creditValue, credit) {
  if (debit != null || credit != null) return null;
  if (!asText(debitValue) && !asText(creditValue)) return "Missing debit or credit amount";
  const invalidValue = asText(debitValue) ? debitValue : creditValue;
  return `Invalid debit or credit amount: ${quotedValue(invalidValue)} is not a number`;
}

function addRowIssue(rowIssues, sheetName, rowNumber, problems) {
  const present = problems.filter(Boolean);
  if (present.length > 0) {
    rowIssues.push({ sheetName, rowNumber, problems: present });
    return true;
  }
  return false;
}

function isTotalRow(values) {
  return values.some((value) => {
    const text = asText(value);
    return text.includes("סך") || text.includes('סה"כ');
  });
}

function parseIsracard(workbook, sourceLabel) {
  const transactions = [];
  const rowIssues = [];
  for (const sheet of workbook.worksheets) {
    const headerRow = findHeaderRow(sheet, ["תאריך רכישה", "שם בית עסק", "סכום חיוב"]);
    if (!headerRow) continue;
    const accountLine = rowTexts(sheet.getRow(5)).find((text) => /\d{4}/.test(text));
    const accountNumber = accountLine?.match(/\d{4,}/)?.[0] ?? sourceLabel;
    for (let rowNo = headerRow + 1; rowNo <= sheet.rowCount; rowNo += 1) {
      const vals = rowValues(sheet.getRow(rowNo));
      if (
        rowHasHeaders(vals, [
          "תאריך רכישה",
          "שם בית עסק",
          "סכום עסקה",
          "סכום חיוב",
        ])
      ) {
        continue;
      }
      const rawDate = vals[0];
      const date = dateToISO(rawDate, [
        { re: /^(?<day>\d{1,2})\.(?<month>\d{1,2})\.(?<year>\d{2,4})$/ },
      ]);
      const description = asText(vals[1]);
      const originalAmount = signedCardAmount(vals[2]);
      const chargedAmount = signedCardAmount(vals[4]);
      if (isTotalRow(vals)) continue;
      const hasTransactionEvidence = Boolean(description || asText(vals[2]) || asText(vals[4]));
      if (!hasTransactionEvidence) continue;
      const problems = [
        requiredDateProblem(rawDate, date, "purchase date", "DD.MM.YYYY"),
        requiredTextProblem(description, "merchant"),
        requiredAmountProblem(vals[2], originalAmount, "original amount"),
        requiredAmountProblem(vals[4], chargedAmount, "charged amount"),
      ];
      if (addRowIssue(rowIssues, sheet.name, rowNo, problems)) continue;
      transactions.push({
        accountNumber,
        date,
        processedDate: date,
        originalAmount,
        originalCurrency: currencyCode(vals[3]),
        chargedAmount,
        chargedCurrency: currencyCode(vals[5]),
        description,
        memo: asText(vals[7]) || undefined,
        type: "normal",
        status: "completed",
        identifier: asText(vals[6]) || undefined,
      });
    }
  }
  return { transactions, rowIssues };
}

function parseBankAccount(workbook, sourceLabel) {
  const transactions = [];
  const rowIssues = [];
  for (const sheet of workbook.worksheets) {
    const headerRow = findHeaderRow(sheet, ["תאריך", "הפעולה", "חובה", "זכות"]);
    if (!headerRow) continue;
    const accountLine = rowTexts(sheet.getRow(4)).join(" ");
    const accountNumber = accountLine.match(/\d{2}-\d{3}-\d{5}/)?.[0] ?? sourceLabel;
    for (let rowNo = headerRow + 1; rowNo <= sheet.rowCount; rowNo += 1) {
      const vals = rowValues(sheet.getRow(rowNo));
      const rawDate = vals[0];
      const date = dateToISO(rawDate, []);
      const action = asText(vals[1]);
      const debit = asNumber(vals[4]);
      const credit = asNumber(vals[5]);
      const rawAmount = credit != null && credit !== 0 ? credit : debit != null ? -Math.abs(debit) : null;
      if (isTotalRow(vals)) continue;
      const hasAmount = Boolean(asText(vals[4]) || asText(vals[5]));
      const hasTransactionEvidence = Boolean(
        (asText(rawDate) && action) || (action && hasAmount) || (asText(rawDate) && hasAmount)
      );
      if (!hasTransactionEvidence) continue;
      const problems = [
        requiredDateProblem(rawDate, date, "transaction date", "Excel date"),
        requiredTextProblem(action, "action"),
        requiredDebitOrCreditProblem(vals[4], debit, vals[5], credit),
      ];
      if (addRowIssue(rowIssues, sheet.name, rowNo, problems)) continue;
      const description = normalizeDescription([action, vals[2], vals[8], vals[9]]);
      transactions.push({
        accountNumber,
        date,
        processedDate: dateToISO(vals[7], []) ?? date,
        originalAmount: rawAmount,
        originalCurrency: "ILS",
        chargedAmount: rawAmount,
        chargedCurrency: "ILS",
        description,
        memo: asText(vals[2]) || undefined,
        type: "normal",
        status: "completed",
        identifier: asText(vals[3]) || undefined,
      });
    }
  }
  return { transactions, rowIssues };
}

const LEUMI_DATE_FORMATS = [
  { re: /^(?<day>\d{1,2})\/(?<month>\d{1,2})\/(?<year>\d{2,4})$/ },
];

// The older export is HTML with "אסמכתא", "בחובה" and "בזכות". The newer one is
// a real workbook with "אסמכתה", "חובה" and "זכות", Excel date serials, and the
// note column moved. Columns are found by header so both parse the same way.
const LEUMI_COLUMN_HEADERS = {
  date: ["תאריך"],
  valueDate: ["תאריך ערך"],
  description: ["תיאור"],
  reference: ["אסמכתא", "אסמכתה"],
  debit: ["בחובה", "חובה"],
  credit: ["בזכות", "זכות"],
  note: ["הערה"],
  info: ["מידע נוסף"],
};

function leumiColumns(row) {
  const headers = headerColumnMap(row);
  const columns = {};
  for (const [key, names] of Object.entries(LEUMI_COLUMN_HEADERS)) {
    const name = names.find((candidate) => headers.has(candidate));
    columns[key] = name == null ? null : headers.get(name);
  }
  const complete =
    columns.date != null &&
    columns.description != null &&
    columns.debit != null &&
    columns.credit != null;
  return complete ? columns : null;
}

// The older export writes the account as "branch-NNNNNN/NN". The newer one
// adds leading digits and moves the slash, with the same eight digits at the
// end. Reducing it to the older form keeps one account across both exports,
// so dedup hashes and account filters match rows imported before.
function leumiAccountNumber(text, sourceLabel) {
  const match = text.match(/(\d{3})-(\d+)\/(\d+)/);
  if (!match) return sourceLabel;
  const digits = match[2] + match[3];
  if (digits.length < 8) return match[0];
  const account = digits.slice(-8);
  return `${match[1]}-${account.slice(0, 6)}/${account.slice(6)}`;
}

function parseLeumiBankAccount(workbook, sourceLabel) {
  const transactions = [];
  const rowIssues = [];
  for (const sheet of workbook.worksheets) {
    let headerRow = null;
    let columns = null;
    for (let rowNo = 1; rowNo <= sheet.rowCount && !columns; rowNo += 1) {
      columns = leumiColumns(sheet.getRow(rowNo));
      if (columns) headerRow = rowNo;
    }
    if (!columns) continue;
    const preamble = [];
    for (let rowNo = 1; rowNo < headerRow; rowNo += 1) {
      preamble.push(...rowTexts(sheet.getRow(rowNo)));
    }
    const accountNumber = leumiAccountNumber(preamble.join(" "), sourceLabel);
    const cell = (vals, column) => (column == null ? undefined : vals[column]);
    for (let rowNo = headerRow + 1; rowNo <= sheet.rowCount; rowNo += 1) {
      const vals = rowValues(sheet.getRow(rowNo));
      if (leumiColumns(sheet.getRow(rowNo))) continue;
      const rawDate = cell(vals, columns.date);
      const date = dateToISO(rawDate, LEUMI_DATE_FORMATS);
      const processedDate = dateToISO(cell(vals, columns.valueDate), LEUMI_DATE_FORMATS) ?? date;
      const description = asText(cell(vals, columns.description));
      const debitValue = cell(vals, columns.debit);
      const creditValue = cell(vals, columns.credit);
      const debit = asNumber(debitValue);
      const credit = asNumber(creditValue);
      const rawAmount = credit != null && credit !== 0 ? credit : debit != null ? -Math.abs(debit) : null;
      if (isTotalRow(vals)) continue;
      const hasAmount = Boolean(asText(debitValue) || asText(creditValue));
      const hasTransactionEvidence = Boolean(
        (asText(rawDate) && description) || (description && hasAmount) || (asText(rawDate) && hasAmount)
      );
      if (!hasTransactionEvidence) continue;
      const problems = [
        requiredDateProblem(rawDate, date, "transaction date", "DD/MM/YYYY"),
        requiredTextProblem(description, "description"),
        requiredDebitOrCreditProblem(debitValue, debit, creditValue, credit),
      ];
      if (addRowIssue(rowIssues, sheet.name, rowNo, problems)) continue;
      transactions.push({
        accountNumber,
        date,
        processedDate,
        originalAmount: rawAmount,
        originalCurrency: "ILS",
        chargedAmount: rawAmount,
        chargedCurrency: "ILS",
        description,
        memo:
          normalizeDescription([cell(vals, columns.note), cell(vals, columns.info)]) || undefined,
        type: "normal",
        status: "completed",
        identifier: asText(cell(vals, columns.reference)) || undefined,
      });
    }
  }
  return { transactions, rowIssues };
}

const CAL_LEGACY_HEADERS = ["תאריך עסקה", "שם בית עסק", "סכום בש\"ח", "מועד חיוב"];
const CAL_STATEMENT_HEADERS = ["תאריך עסקה", "שם בית עסק", "סכום עסקה", "סכום חיוב", "סוג עסקה"];

function calAccountNumber(sheet, sourceLabel) {
  const accountLine = rowTexts(sheet.getRow(1)).join(" ");
  return (
    accountLine.match(/מסתיים ב-(\d{4,})/)?.[1] ??
    accountLine.match(/כרטיס.*?(\d{4})\b/)?.[1] ??
    sourceLabel
  );
}

function parseCalLegacySheet(sheet, headerRow, sourceLabel, transactions, rowIssues) {
  const columns = headerColumnMap(sheet.getRow(headerRow));
  const dateColumn = columns.get("תאריך עסקה");
  const descriptionColumn = columns.get("שם בית עסק");
  const amountColumn = columns.get("סכום בש\"ח");
  const billingDateColumn = columns.get("מועד חיוב");
  const transactionTypeColumn = columns.get("סוג עסקה");
  const notesColumn = columns.get("הערות");
  if (
    dateColumn == null ||
    descriptionColumn == null ||
    amountColumn == null ||
    billingDateColumn == null
  ) {
    return;
  }
  const accountNumber = calAccountNumber(sheet, sourceLabel);
  for (let rowNo = headerRow + 1; rowNo <= sheet.rowCount; rowNo += 1) {
    const vals = rowValues(sheet.getRow(rowNo));
    if (
      rowHasHeaders(vals, CAL_LEGACY_HEADERS)
    ) {
      continue;
    }
    const rawDate = vals[dateColumn];
    const date = dateToISO(rawDate, []);
    const description = asText(vals[descriptionColumn]);
    const rawAmount = vals[amountColumn];
    const originalAmount = signedCardAmount(rawAmount);
    const chargedAmount = signedCardAmount(rawAmount);
    const billedDate = dateToISO(vals[billingDateColumn], []);
    const transactionType =
      transactionTypeColumn == null ? "" : asText(vals[transactionTypeColumn]);
    const notes = notesColumn == null ? "" : asText(vals[notesColumn]);
    if (isTotalRow(vals)) continue;
    const hasAmount = Boolean(asText(rawAmount));
    const hasTransactionEvidence = Boolean(
      (asText(rawDate) && description) || (description && hasAmount) || (asText(rawDate) && hasAmount)
    );
    if (!hasTransactionEvidence) continue;
    const problems = [
      requiredDateProblem(rawDate, date, "transaction date", "Excel date"),
      requiredTextProblem(description, "merchant"),
      requiredAmountProblem(rawAmount, originalAmount, "original amount"),
      requiredAmountProblem(rawAmount, chargedAmount, "charged amount"),
    ];
    if (addRowIssue(rowIssues, sheet.name, rowNo, problems)) continue;
    transactions.push({
      accountNumber,
      date,
      processedDate: billedDate ?? date,
      originalAmount,
      originalCurrency: "ILS",
      chargedAmount,
      chargedCurrency: "ILS",
      description,
      memo: normalizeDescription([transactionType, notes]) || undefined,
      type: transactionType.includes("תשלומים") ? "installments" : "normal",
      status: billedDate ? "completed" : "pending",
    });
  }
}

function parseCalStatementSheet(sheet, headerRow, sourceLabel, today, transactions, rowIssues) {
  const columns = headerColumnMap(sheet.getRow(headerRow));
  const dateColumn = columns.get("תאריך עסקה");
  const descriptionColumn = columns.get("שם בית עסק");
  const originalColumn = columns.get("סכום עסקה");
  const chargedColumn = columns.get("סכום חיוב");
  const typeColumn = columns.get("סוג עסקה");
  const branchColumn = columns.get("ענף");
  const notesColumn = columns.get("הערות");
  const accountNumber = calAccountNumber(sheet, sourceLabel);
  const billingDate = findCalBillingDate(sheet, headerRow);

  for (let rowNo = headerRow + 1; rowNo <= sheet.rowCount; rowNo += 1) {
    const vals = rowValues(sheet.getRow(rowNo));
    if (rowHasHeaders(vals, CAL_STATEMENT_HEADERS)) continue;
    const rawDate = vals[dateColumn];
    const date = dateToISO(rawDate, []);
    const description = asText(vals[descriptionColumn]);
    const rawOriginal = vals[originalColumn];
    const rawCharged = vals[chargedColumn];
    if (isTotalRow(vals)) continue;
    const hasAmount = Boolean(asText(rawCharged));
    const hasTransactionEvidence = Boolean(
      (asText(rawDate) && description) || (description && hasAmount) || (asText(rawDate) && hasAmount)
    );
    if (!hasTransactionEvidence) continue;

    const original = amountWithCurrency(rawOriginal);
    const charged = amountWithCurrency(rawCharged);
    const originalAmount = cardAmountFromExport(original.amount);
    const chargedAmount = cardAmountFromExport(charged.amount);
    const problems = [
      requiredDateProblem(rawDate, date, "transaction date", "Excel date"),
      requiredTextProblem(description, "merchant"),
      requiredAmountProblem(rawOriginal, originalAmount, "original amount"),
      requiredAmountProblem(rawCharged, chargedAmount, "charged amount"),
    ];
    if (addRowIssue(rowIssues, sheet.name, rowNo, problems)) continue;

    const transactionType = typeColumn == null ? "" : asText(vals[typeColumn]);
    const processedDate = billingDate ?? date;
    transactions.push({
      accountNumber,
      date,
      processedDate,
      originalAmount,
      originalCurrency: original.currency,
      chargedAmount,
      chargedCurrency: "ILS",
      description,
      memo:
        normalizeDescription([
          transactionType,
          branchColumn == null ? "" : vals[branchColumn],
          notesColumn == null ? "" : vals[notesColumn],
        ]) || undefined,
      type: /תשלומ|תשלום/.test(transactionType) ? "installments" : "normal",
      status: processedDate > today ? "pending" : "completed",
    });
  }
}

function parseCalBill(workbook, sourceLabel, today) {
  const transactions = [];
  const rowIssues = [];
  for (const sheet of workbook.worksheets) {
    const legacyHeaderRow = findHeaderRow(sheet, CAL_LEGACY_HEADERS);
    if (legacyHeaderRow) {
      parseCalLegacySheet(sheet, legacyHeaderRow, sourceLabel, transactions, rowIssues);
      continue;
    }
    const statementHeaderRow = findHeaderRow(sheet, CAL_STATEMENT_HEADERS);
    if (statementHeaderRow) {
      parseCalStatementSheet(sheet, statementHeaderRow, sourceLabel, today, transactions, rowIssues);
    }
  }
  return { transactions, rowIssues };
}

function parseCreditCardExport(workbook, sourceLabel) {
  const transactions = [];
  const rowIssues = [];
  for (const sheet of workbook.worksheets) {
    const headerRow = findHeaderRow(sheet, ["תאריך עסקה", "שם בית העסק", "סכום חיוב"]);
    if (!headerRow) continue;
    for (let rowNo = headerRow + 1; rowNo <= sheet.rowCount; rowNo += 1) {
      const vals = rowValues(sheet.getRow(rowNo));
      const rawDate = vals[0];
      const date = dateToISO(rawDate, [
        { re: /^(?<day>\d{1,2})-(?<month>\d{1,2})-(?<year>\d{2,4})$/ },
        { re: /^(?<day>\d{1,2})\/(?<month>\d{1,2})\/(?<year>\d{2,4})$/ },
      ]);
      const description = asText(vals[1]);
      const rawChargedAmount = vals[5];
      const rawOriginalAmount = vals[7];
      const originalAmount = signedCardAmount(rawOriginalAmount);
      const chargedAmount =
        signedCardAmount(rawChargedAmount) ??
        (asText(rawChargedAmount) ? null : originalAmount);
      const originalCurrency = currencyCode(vals[8]);
      const chargedCurrency = asText(vals[6])
        ? currencyCode(vals[6])
        : originalCurrency;
      if (isTotalRow(vals)) continue;
      const hasAmount = Boolean(asText(rawChargedAmount) || asText(rawOriginalAmount));
      const hasTransactionEvidence = Boolean(
        (asText(rawDate) && description) || (description && hasAmount) || (asText(rawDate) && hasAmount)
      );
      if (!hasTransactionEvidence) continue;
      const chargedAmountProblem = asText(rawChargedAmount)
        ? requiredAmountProblem(rawChargedAmount, chargedAmount, "charged amount")
        : originalAmount == null
          ? "Missing charged amount"
          : null;
      const problems = [
        requiredDateProblem(rawDate, date, "transaction date", "DD-MM-YYYY or DD/MM/YYYY"),
        requiredTextProblem(description, "merchant"),
        chargedAmountProblem,
        requiredAmountProblem(rawOriginalAmount, originalAmount, "original amount"),
      ];
      if (addRowIssue(rowIssues, sheet.name, rowNo, problems)) continue;
      transactions.push({
        accountNumber: asText(vals[3]) || sourceLabel,
        date,
        processedDate:
          dateToISO(vals[9], [
            { re: /^(?<day>\d{1,2})-(?<month>\d{1,2})-(?<year>\d{2,4})$/ },
            { re: /^(?<day>\d{1,2})\/(?<month>\d{1,2})\/(?<year>\d{2,4})$/ },
          ]) ?? date,
        originalAmount,
        originalCurrency,
        chargedAmount,
        chargedCurrency,
        description,
        memo: asText(vals[10]) || undefined,
        type: asText(vals[4]).includes("חודשי") ? "installments" : "normal",
        status: "completed",
        identifier: normalizeDescription([vals[3], vals[13]]) || undefined,
      });
    }
  }
  return { transactions, rowIssues };
}

async function parseWorkbookBuffer(buffer, options) {
  const sourceLabel = options.sourceLabel || "Imported source";
  switch (options.templateType) {
    case "isracard_bill":
      return parseIsracard(await readOpenXmlWorkbook(buffer), sourceLabel);
    case "cal_bill":
      return parseCalBill(
        await readOpenXmlWorkbook(buffer),
        sourceLabel,
        options.today ?? localISODate()
      );
    case "hapoalim_bank_account":
      return parseBankAccount(await readOpenXmlWorkbook(buffer), sourceLabel);
    case "leumi_bank_account":
      return parseLeumiBankAccount((await inspectWorkbookBuffer(buffer)).workbook, sourceLabel);
    case "max_bill":
      return parseCreditCardExport(await readOpenXmlWorkbook(buffer), sourceLabel);
    default:
      throw new Error(`Unsupported import template: ${options.templateType}`);
  }
}

function xmlDecode(value) {
  return value
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function columnIndex(cellRef) {
  const letters = cellRef.replace(/\d/g, "").toUpperCase();
  let index = 0;
  for (const letter of letters) {
    index = index * 26 + (letter.charCodeAt(0) - 64);
  }
  return index - 1;
}

function attr(text, name) {
  const match = text.match(new RegExp(`${name}="([^"]*)"`));
  return match ? xmlDecode(match[1]) : "";
}

function extractTextNodes(xml) {
  return [...xml.matchAll(/<[^:>]*:?t\b[^>]*>([\s\S]*?)<\/[^:>]*:?t>/g)]
    .map((m) => xmlDecode(m[1]))
    .join("");
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  return [...xml.matchAll(/<[^:>]*:?si\b[^>]*>([\s\S]*?)<\/[^:>]*:?si>/g)].map((m) =>
    extractTextNodes(m[1])
  );
}

function resolveWorkbookTarget(target) {
  const normalizedTarget = target.replace(/\\/g, "/");
  const combined = normalizedTarget.startsWith("/")
    ? normalizedTarget.slice(1)
    : `xl/${normalizedTarget}`;
  const parts = [];
  for (const part of combined.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  const resolved = parts.join("/");
  return /^xl\/worksheets\/[^/]+\.xml$/i.test(resolved) ? resolved : null;
}

function parseWorkbookSheetReferences(workbookXml, relationshipsXml) {
  if (!workbookXml || !relationshipsXml) return [];
  const targets = new Map();
  for (const match of relationshipsXml.matchAll(
    /<[^:>]*:?Relationship\b([^>]*)\/?\s*>/gi
  )) {
    const type = attr(match[1], "Type");
    const target = resolveWorkbookTarget(attr(match[1], "Target"));
    if (!type.endsWith("/worksheet") || !target) continue;
    targets.set(attr(match[1], "Id"), target);
  }
  const references = [];
  for (const match of workbookXml.matchAll(/<[^:>]*:?sheet\b([^>]*)\/?\s*>/gi)) {
    const path = targets.get(attr(match[1], "r:id"));
    if (!path) continue;
    references.push({ path, name: attr(match[1], "name") || null });
  }
  return references;
}

function parseSheet(xml, name, sharedStrings) {
  const rows = new Map();
  for (const rowMatch of xml.matchAll(/<[^:>]*:?row\b([^>]*)>([\s\S]*?)<\/[^:>]*:?row>/g)) {
    const rowNumber = Number(attr(rowMatch[1], "r"));
    if (!Number.isFinite(rowNumber)) continue;
    const values = [];
    for (const cellMatch of rowMatch[2].matchAll(/<[^:>]*:?c\b([^>]*)>([\s\S]*?)<\/[^:>]*:?c>/g)) {
      const attrs = cellMatch[1];
      const body = cellMatch[2];
      const ref = attr(attrs, "r");
      if (!ref) continue;
      const col = columnIndex(ref);
      const type = attr(attrs, "t");
      const raw = body.match(/<[^:>]*:?v>([\s\S]*?)<\/[^:>]*:?v>/)?.[1] ?? "";
      let value = "";
      if (type === "s") {
        value = sharedStrings[Number(raw)] ?? "";
      } else if (type === "inlineStr") {
        value = extractTextNodes(body);
      } else if (raw !== "") {
        const parsed = Number(raw);
        value = Number.isFinite(parsed) ? parsed : xmlDecode(raw);
      }
      values[col] = value;
    }
    rows.set(rowNumber, { values });
  }
  const rowCount = Math.max(0, ...rows.keys());
  return {
    name,
    rowCount,
    getRow(rowNumber) {
      return rows.get(rowNumber) ?? { values: [] };
    },
  };
}

function htmlDecode(value) {
  return xmlDecode(value)
    .replace(/&nbsp;/g, " ")
    .replace(/&#160;/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

function htmlCellText(html) {
  return htmlDecode(html)
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[\u200e\u200f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function readHtmlWorkbook(buffer) {
  const text = new TextDecoder("utf-8").decode(buffer);
  const rows = [];
  for (const rowMatch of text.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)) {
    const values = [];
    for (const cellMatch of rowMatch[0].matchAll(/<t[dh]\b[\s\S]*?<\/t[dh]>/gi)) {
      values.push(htmlCellText(cellMatch[0]));
    }
    rows.push(values);
  }
  return {
    rows,
    worksheets: [
      {
        name: "Sheet1",
        rowCount: rows.length,
        getRow(rowNumber) {
          return { values: rows[rowNumber - 1] ?? [] };
        },
      },
    ],
  };
}

function getOpenXmlArchiveLimitIssue(expandedSizes) {
  if (expandedSizes.length > MAX_OPEN_XML_ENTRIES) return "entry_count";
  let total = 0;
  for (const size of expandedSizes) {
    if (!Number.isFinite(size) || size < 0) return "expanded_size";
    total += size;
    if (total > MAX_OPEN_XML_EXPANDED_BYTES) return "expanded_size";
  }
  return null;
}

function openXmlEntryExpandedSize(entry) {
  if (entry.dir) return 0;
  const size = entry._data?.uncompressedSize;
  return typeof size === "number" ? size : Number.NaN;
}

async function readOpenXmlWorkbook(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const archiveLimitIssue = getOpenXmlArchiveLimitIssue(
    Object.values(zip.files).map(openXmlEntryExpandedSize)
  );
  if (archiveLimitIssue) {
    throw new Error("Workbook archive exceeds the supported limits");
  }
  const sharedStrings = parseSharedStrings(
    zip.file("xl/sharedStrings.xml")
      ? await zip.file("xl/sharedStrings.xml").async("text")
      : ""
  );
  const sheetFiles = Object.keys(zip.files)
    .filter((name) => /^xl\/worksheets\/[^/]+\.xml$/i.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const workbookXml = zip.file("xl/workbook.xml")
    ? await zip.file("xl/workbook.xml").async("text")
    : "";
  const relationshipsXml = zip.file("xl/_rels/workbook.xml.rels")
    ? await zip.file("xl/_rels/workbook.xml.rels").async("text")
    : "";
  const metadata = parseWorkbookSheetReferences(workbookXml, relationshipsXml);
  const orderedSheets = [];
  const referencedPaths = new Set();
  for (const reference of metadata) {
    if (!zip.file(reference.path) || referencedPaths.has(reference.path)) continue;
    referencedPaths.add(reference.path);
    orderedSheets.push(reference);
  }
  for (const path of sheetFiles) {
    if (referencedPaths.has(path)) continue;
    orderedSheets.push({ path, name: null });
  }
  const worksheets = [];
  for (let i = 0; i < orderedSheets.length; i += 1) {
    const { path, name } = orderedSheets[i];
    const xml = await zip.file(path).async("text");
    worksheets.push(parseSheet(xml, name || `Sheet${i + 1}`, sharedStrings));
  }
  return { worksheets };
}

async function inspectWorkbookBuffer(buffer) {
  const prefix = new TextDecoder("utf-8")
    .decode(buffer.subarray(0, Math.min(buffer.length, 4096)))
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (/<(?:html|table|tr)\b/i.test(prefix)) {
    return { container: "html", workbook: readHtmlWorkbook(buffer) };
  }
  return { container: "open_xml", workbook: await readOpenXmlWorkbook(buffer) };
}

async function detectWorkbookBuffer(buffer) {
  try {
    const inspected = await inspectWorkbookBuffer(buffer);
    return detectImportTemplate(inspected.container, inspected.workbook);
  } catch {
    return {
      ok: false,
      code: "unreadable",
      message: "Workbook could not be read",
      matches: [],
    };
  }
}

module.exports = {
  IMPORT_TEMPLATE_TYPES,
  MAX_OPEN_XML_ENTRIES,
  MAX_OPEN_XML_EXPANDED_BYTES,
  detectWorkbookBuffer,
  getOpenXmlArchiveLimitIssue,
  parseWorkbookBuffer,
};
