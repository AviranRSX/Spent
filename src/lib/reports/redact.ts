const MASK = "•";
const MIN_RUN_DIGITS = 8;

// Digit groups joined by single hyphens or spaces. Dots and slashes are not
// separators, so dates such as 12.05.2026 or 03/05/2026 are left alone.
const DIGIT_RUN = /\d+(?:[- ]\d+)*/g;

// Words after which a short number is a card's last digits, an account
// number or a branch number. Card brands count as card wording.
const ID_WORDS = [
  "card",
  "ending",
  "visa",
  "isracard",
  "mastercard",
  "amex",
  "diners",
  "account",
  "acct",
  "כרטיס",
  'כ\\.א',
  "מסתיים",
  "המסתיים",
  "ויזה",
  "ישראכרט",
  "מסטרקארד",
  "אמקס",
  "דיינרס",
  "חשבון",
  'ח"ן',
  "ח-ן",
  "סניף",
].join("|");

// Filler between the word and the number: "ending in", "no.", "number",
// "מס'", "מספר", "ב-".
const ID_GAP = String.raw`(?:[\s\-:#.]|in(?=\s)|number|no|מס['׳]?|מספר|ב)*`;

// The word must not continue a longer Latin or Hebrew word ("PENDING"),
// except for a one-letter Hebrew prefix such as ל in "לחשבון".
const CARD_SUFFIX = new RegExp(
  String.raw`(?<!\p{L})([בלמהוש]?(?:${ID_WORDS}))(${ID_GAP})(\d{3,9})(?!\d)`,
  "giu"
);

// A masked prefix followed by the last four digits: "****1234", "x1234".
const MASKED_PREFIX = /(?<!\p{L})([*xX•]+)(\d{4})(?!\d)/gu;

function mask(digits: string): string {
  return digits.replace(/\d/g, MASK);
}

/**
 * Masks card and account numbers inside free text (a transaction
 * description) before it goes into a shared report. Amounts and dates are
 * rendered from numeric fields, never from this text.
 */
export function redactSensitiveDigits(text: string): string {
  const withoutRuns = text.replace(DIGIT_RUN, (run) =>
    run.replace(/\D/g, "").length >= MIN_RUN_DIGITS ? mask(run) : run
  );
  return withoutRuns
    .replace(
      CARD_SUFFIX,
      (_match, word: string, gap: string, digits: string) => word + gap + mask(digits)
    )
    .replace(MASKED_PREFIX, (_match, prefix: string, digits: string) => prefix + mask(digits));
}
