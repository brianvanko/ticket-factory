/** Formats integer cents as dollars, for example 12999 -> "$129.99". */
export function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
