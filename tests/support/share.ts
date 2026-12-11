// kit pr's cases (tests/kit-pr-cases.ts) ran as one test file, and a test file's cases run one after another: about
// 1200 s on a laptop in power-saver mode (2026-12-11), the kit-clean guard's whole limit, while no other file took
// more than about 200 s. Each tests/kit-pr-N.test.ts picks its share before it loads the cases, so the shares run as
// test files of their own, in parallel. A case is in share `index` when its place in the declaring order, counted from
// 0, has remainder `index` when divided by `of`: the order is fixed, so every case runs in exactly one share.
// Each case keeps its own `if (mine()) test(…)` line, so node:test records the case's line, not a wrapper's.
export const kitPrShares = 6;

type Share = { index: number; of: number };

/** A mine() for the given share: true for every `of`-th call, starting at call `index`. */
export function sharePicker(share: () => Share) {
  let calls = 0;
  return () => {
    const { index, of } = share();
    return calls++ % of === index;
  };
}

let share: Share | undefined;

/** Picks this test file's share of the cases, once; call it before they load. */
export function pickShare(index: number, of: number) {
  if (!Number.isInteger(of) || of < 1 || !Number.isInteger(index) || index < 0 || index >= of)
    throw new Error(`pickShare: no share ${index} of ${of}`);
  if (share) throw new Error("pickShare: this test file already picked its share");
  share = { index, of };
}

/** Whether the next case is in this test file's share. Cases loaded without a picked share are refused: they would all run. */
export const mine = sharePicker(() => {
  if (!share) throw new Error("pickShare must run before the cases load: run them through tests/kit-pr-N.test.ts");
  return share;
});
