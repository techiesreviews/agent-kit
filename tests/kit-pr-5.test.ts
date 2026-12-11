// Share 5 of 6 of kit pr's cases (tests/kit-pr-cases.ts); tests/support/share.ts says why they are split.
import { kitPrShares, pickShare } from "./support/share.ts";

pickShare(4, kitPrShares);
await import("./kit-pr-cases.ts");
