/** Money is an integer number of minor units (cents). No floating point ever touches an amount. */
export type Minor = number;

export function lineTotal(quantity: number, unitPriceMinor: Minor): Minor {
  return quantity * unitPriceMinor;
}

export function sumMinor(values: readonly Minor[]): Minor {
  return values.reduce((a, b) => a + b, 0);
}

export function formatMinor(amount: Minor, currency = 'EUR'): string {
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  const major = Math.floor(abs / 100).toLocaleString('en-US');
  return `${sign}${major}.${String(abs % 100).padStart(2, '0')} ${currency}`;
}
