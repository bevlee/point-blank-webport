import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeProtection, decodeProtection, decodeVisibility } from "../visibility.ts";

test("protection updates use a separate checked 18-seat mask", () => {
  for (const mask of [0, 1, 1 << 17, (1 << 18) - 1]) {
    const packet = encodeProtection(mask);
    assert.equal(decodeProtection(packet), mask);
    assert.equal(decodeProtection(packet.slice(1)), null);
    assert.equal(decodeVisibility(packet), null);
  }
  assert.equal(decodeProtection(encodeProtection(1 << 18)), null);
});
