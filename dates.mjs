// Calendar dates written as YYYY-MM-DD, and the --since value that kit sweep and kit sweep --learn take.

// A date must survive a round trip, so a day past its month's end is refused, not rolled over.
export function realDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return Boolean(match) && new Date(Date.UTC(+match[1], match[2] - 1, +match[3])).toISOString().slice(0, 10) === value;
}

/** The date on this machine's calendar, as YYYY-MM-DD. */
export function localDate(date) {
  const pad = number => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** A --since value is Nd (N from 1 to 999) or a real date; anything else throws. Each command keeps its own default. */
export function checkSince(since) {
  if (!/^[1-9]\d{0,2}d$/.test(since) && !realDate(since)) throw new Error(`invalid --since: ${since} (use Nd or YYYY-MM-DD)`);
  return since;
}
