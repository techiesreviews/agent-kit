import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSince, localDate, realDate } from "../dates.mjs";

test("realDate takes only a day that exists on the calendar", () => {
  for (const value of ["2026-12-21", "2024-02-29", "2000-02-29", "2026-01-31"]) assert.equal(realDate(value), true, value);
  for (const value of ["2026-02-29", "1900-02-29", "2026-04-31", "2026-13-01", "2026-00-10", "2026-12-00", "2026-1-05", "2026-12-21x", " 2026-12-21", ""]) {
    assert.equal(realDate(value), false, value);
  }
});

test("localDate reads the machine's calendar, not UTC", () => {
  assert.equal(localDate(new Date(2026, 0, 5, 0, 30)), "2026-01-05");
  assert.equal(localDate(new Date(2026, 11, 31, 23, 59)), "2026-12-31");
});

test("checkSince returns Nd or a real date and refuses the rest with one message", () => {
  for (const value of ["1d", "7d", "999d", "2026-10-01"]) assert.equal(checkSince(value), value);
  for (const value of ["0d", "07d", "1000d", "d", "7", "7D", "2026-02-30", "yesterday"]) {
    assert.throws(() => checkSince(value), { message: `invalid --since: ${value} (use Nd or YYYY-MM-DD)` }, value);
  }
});
