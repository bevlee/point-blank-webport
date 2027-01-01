import { bounded } from "./guard.mjs";
import { setup } from "./setup.mjs";
import { ports, shape, finish } from "./relay.mjs";
const { chromium } = await import(process.env.PB_PLAYWRIGHT_MODULE);
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { randomBytes } from "node:crypto";
const browser = await chromium.launch({
  executablePath: process.env.PB_CHROMIUM,
  args: [
    "--enable-gpu",
    "--ignore-gpu-blocklist",
    "--use-angle=vulkan",
    "--enable-features=Vulkan",
    "--use-vulkan=native",
    "--disable-backgrounding-occluded-windows",
    "--host-resolver-rules=MAP pb-wt.bevsoft.com 127.0.0.1",
    "--enable-quic",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
  ],
});
const pages = [],
  pw = randomBytes(2).toString("hex"),
  name = "QA" + randomBytes(3).toString("hex");
const all = (fn) =>
  Promise.all(pages.map((p, i) => bounded("client " + i + " " + String(fn).slice(0, 48), p.evaluate(fn))));
const deadline = setTimeout(() => {
  console.error("run deadline");
  browser.close().catch(() => {});
}, 300000);
const health = async () =>
  console.log(
    "health",
    await (await fetch("https://pb.bevsoft.com/health", { signal: AbortSignal.timeout(2000) })).json(),
  );
try {
  for (let i = 0; i < Number(process.argv[2] || 16); i++) {
    if (i) await sleep(250);
    const height = i < Number(process.env.PB_RENDER_COUNT) ? Number(process.env.PB_HEIGHT) : 360;
    const ctx = await browser.newContext({
      viewport: { width: (height * 16) / 9, height },
      deviceScaleFactor: 1,
    });
    await ctx.grantPermissions(["local-network-access"], { origin: "https://pb.bevsoft.com" });
    const p = await ctx.newPage();
    pages.push(p);
    await bounded("prepare " + i, setup(p, i), 30000);
    await p.evaluate((port) => {
      const W = window.WebTransport;
      window.wtCount = 0;
      window.WebTransport = class extends W {
        constructor(url, opts) {
          const u = new URL(url);
          u.port = port;
          super(u.href, opts);
          window.wtCount++;
        }
      };
    }, ports[i]);
    if (Number(readFileSync("/proc/meminfo", "utf8").match(/MemAvailable:\s+(\d+)/)[1]) < 2400000)
      throw Error("insufficient memory");
  }
  for (let i = 0; i < pages.length; i++) {
    if (i) await sleep(1500);
    const p = pages[i];
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await p.evaluate((name) => window.login(name), name + String(i).padStart(2, "0"));
        break;
      } catch (e) {
        if (attempt === 2 || !/ALREADY_LOGIN|CONNECT_ACK|timeout waiting for opcode 1283/.test(e.message))
          throw e;
        console.log("Retrying login", i);
        await sleep(3500);
      }
    }
    console.log("auth+game+lobby", i + 1);
  }
  if (pages.length === 16) await (await import("./match.mjs")).run({ pages, pw, all, sleep, health, shape });
} catch (e) {
  console.log("ERROR", e.message.slice(0, 260));
  process.exitCode = 1;
} finally {
  await Promise.allSettled(
    pages.slice(1).map((p, i) =>
      bounded(
        "stop " + i,
        p.evaluate(() => window.stop()),
        4000,
      ),
    ),
  );
  await bounded(
    "stop leader",
    pages[0]?.evaluate(() => window.stop()),
    4000,
  ).catch(() => {});
  await browser.close();
  clearTimeout(deadline);
  finish();
  await sleep(1500);
  await health();
}
