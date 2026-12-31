import { test } from "node:test";
import assert from "node:assert/strict";
import { claimSessionTab, releaseSessionTab } from "../sessionTab.ts";

test("a second tab sees contention before login and proceeds when the first leaves", {timeout: 2000}, async t => {
  if (!globalThis.navigator?.locks) return t.skip("Web Locks unavailable");
  const window = new EventTarget();
  Object.defineProperty(globalThis, "window", { value: window, configurable: true });
  t.after(() => { releaseSessionTab(); Reflect.deleteProperty(globalThis, "window"); });
  await claimSessionTab("test", () => assert.fail("uncontended"));
  let signal!: () => void;
  const blocked = new Promise<void>(resolve => { signal = resolve; });
  let entered = false;
  const second = claimSessionTab("test", signal).then(() => { entered = true; });
  await blocked;
  assert.equal(entered, false);
  window.dispatchEvent(new Event("pagehide"));
  await second;
  assert.equal(entered, true);
});
