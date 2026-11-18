const MASK = "•";
const MIN_RUN_DIGITS = 8;

// Digit groups joined by single hyphens or spaces. Dots and slashes are not
// separators, so dates such as 12.05.2026 or 03/05/2026 are left alone.
const DIGIT_RUN = /\d+(?:[- ]\d+)*/g;

// A short number right after card wording is usually the card's last digits.
const CARD_SUFFIX = /(card|ending|כרטיס|כ\.א|מסתיים ב)(\s*(?:no\.|#|:)?\s*)(\d{4,7})(?!\d)/giu;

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
  return withoutRuns.replace(
    CARD_SUFFIX,
    (_match, word: string, gap: string, digits: string) => word + gap + mask(digits)
  );
}
