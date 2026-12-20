/**
 * Exact integer-cent arithmetic for decimal Money strings (e.g. "86.00"). Never uses floats.
 */
export function parseCents(amount: string): number {
  const trimmed = amount.trim();
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [wholePart = '0', fracPart = ''] = unsigned.split('.');
  const whole = Number.parseInt(wholePart || '0', 10);
  const paddedFrac = (fracPart + '00').slice(0, 2);
  const frac = Number.parseInt(paddedFrac, 10);
  const total = whole * 100 + frac;
  return negative ? -total : total;
}

export function formatCents(cents: number): string {
  const negative = cents < 0;
  const abs = Math.abs(Math.round(cents));
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  const formatted = `${whole}.${String(frac).padStart(2, '0')}`;
  return negative ? `-${formatted}` : formatted;
}
