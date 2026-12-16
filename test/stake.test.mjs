import assert from "node:assert"; import * as NV from "../src/nv.js";
const E = 10n ** 18n;
for (const [rIn, rOut, a] of [[100n * E, 400n * E, 5n * E], [1n * E, 1n * E, 10n ** 16n], [3n * E, 7n * E, 2n * E], [10n ** 15n, 10n ** 18n, 10n ** 14n]]) {
  const s = NV.zapSwapIn(a, rIn); const out = NV.quoteOut(s, rIn, rOut);
  const r0 = rIn + s, r1 = rOut - out, left = a - s;
  const [x0, x1] = NV.fitToPool(left, out, r0, r1);
  const dust0 = left - x0, dust1 = out - x1;
  assert.ok(s > 0n && s < a, "swap part");
  assert.ok(dust0 * 10000n <= a && dust1 * 10000n <= out + 1n, `dust under 0.01%: ${dust0} ${dust1}`);
  console.log("ok", Number(s * 10000n / a) / 100 + "% swapped", "dust", dust0.toString(), dust1.toString());
}
console.log("stake math ok");
