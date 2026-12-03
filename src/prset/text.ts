/**
 * `text` on one line, cut at a word (never mid-word) with an ellipsis when it is longer than `max`. The result is at most `max`
 * characters. A single word longer than `max` is cut hard, because there is no word boundary to cut at.
 */
export const capAtWord = (text: string, max: number): string => {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const room = Math.max(1, max - 1);
  const cut = t.slice(0, room);
  // The cut falls on a boundary when the next character is a space; otherwise back up to the last space.
  const atWord = /\s/.test(t[room] ?? ' ') ? cut : cut.replace(/\s+\S*$/, '');
  return `${(atWord || cut).trimEnd()}…`;
};
