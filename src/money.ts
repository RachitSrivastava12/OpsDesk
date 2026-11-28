// Integer minor-unit money handling. Provider amounts arrive as decimal strings ("149.50"); they are
// converted exactly (no floating point) using the currency's ISO 4217 exponent.

const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const THREE_DECIMAL = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);

export function currencyExponent(currency: string) {
  const c = currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) throw new Error(`Invalid currency code "${currency.slice(0, 10)}"`);
  return ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
}

/** "149.5" + USD -> 14950. Rejects malformed amounts and amounts with more precision than the currency allows. */
export function toMinorUnits(amount: string | number, currency: string): number {
  const text = typeof amount === 'number' ? String(amount) : amount.trim();
  const m = /^(-)?(\d{1,15})(?:\.(\d{1,6}))?$/.exec(text);
  if (!m) throw new Error(`Invalid money amount "${text.slice(0, 30)}"`);
  const exp = currencyExponent(currency);
  const frac = (m[3] ?? '').replace(/0+$/, '');
  if (frac.length > exp) throw new Error(`Amount ${text} has more decimals than ${currency.toUpperCase()} allows`);
  const value = Number(m[2]) * 10 ** exp + Number((frac + '0'.repeat(exp)).slice(0, exp) || '0');
  if (!Number.isSafeInteger(value)) throw new Error('Amount out of range');
  return m[1] ? -value : value;
}

/** 14950 + USD -> "149.50" (the exact decimal string providers expect). */
export function fromMinorUnits(minor: number, currency: string): string {
  if (!Number.isSafeInteger(minor)) throw new Error('Amount must be an integer number of minor units');
  const exp = currencyExponent(currency);
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  if (exp === 0) return `${sign}${abs}`;
  const s = String(abs).padStart(exp + 1, '0');
  return `${sign}${s.slice(0, -exp)}.${s.slice(-exp)}`;
}
