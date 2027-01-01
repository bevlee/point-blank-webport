import { startRenderers } from "./guard.mjs";
import { writeFileSync } from "node:fs";
export async function run({ pages, pw, all, sleep, health, shape }) {
  const leader = pages[0],
    others = (fn) => Promise.all(pages.slice(1).map((p) => p.evaluate(fn)));
  const until = async (fn, ms = 15000) => {
    let end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) return;
      await sleep(150);
    }
    throw Error("timeout " + String(fn).slice(0, 90));
  };
  await all(() => {
    const d = window.r.onDeath,
      e = window.r.onEndBattle;
    window.r.onDeath = (v) => {
      window.report.score = [v.frKills, v.ctKills];
      d(v);
    };
    window.r.onEndBattle = (v) => {
      window.report.atEnd = {
        hp: window.report.hp.at(-1),
        killCount: window.report.kills.length,
        deaths: window.report.deaths?.length,
      };
      window.report.winner = v.winner;
      e(v);
    };
  });
  const id = await leader.evaluate((p) => window.create(p), pw);
  console.log("private room created");
  const slots = [0];
  for (const p of pages.slice(1)) slots.push(await p.evaluate((a) => window.join(a), [id, pw]));
  console.log("slots", slots);
  if (new Set(slots).size !== 16 || Math.max(...slots) > 15) throw Error("seats");
  await sleep(1300);
  for (const p of pages.slice(1)) {
    await p.evaluate(() => window.r.ready());
    await sleep(110);
  }
  await sleep(900);
  console.log("room states", await leader.evaluate(() => window.r.slots.map((x) => x.state)));
  console.log("self states", await all(() => window.r.slots[window.r.mySlot].state));
  for (let i = 1; i < 16; i++)
    if (
      (await leader.evaluate((i) => window.r.slots[i].state === 12, i)) &&
      (await pages[i].evaluate(() => window.r.slots[window.r.mySlot].state === 12))
    )
      await pages[i].evaluate(() => window.r.ready());
  await sleep(1000);
  console.log("final states", await leader.evaluate(() => window.r.slots.map((x) => x.state)));
  console.log("ready", await leader.evaluate(() => window.r.start()));
  await until(async () => (await all(() => window.report.started)).every(Boolean));
  await leader.evaluate(() => window.r.loadingStart());
  await others(() => window.r.loadingStart());
  await leader.evaluate(() => window.pre());
  await others(() => window.pre());
  console.log("tickets issued");
  const transports = await all(() => window.connect());
  console.log("transports", transports);
  await health();
  await all(() => window.r.startBattle());
  await until(async () => (await all(() => window.report.battle)).every(Boolean), 30000);
  if (transports.some((t) => t !== "supports-unreliable")) throw Error("fallback");
  const rendered = pages.slice(0, Number(process.env.PB_RENDER_COUNT));
  if (rendered.length === 1)
    await leader.evaluate(() => {
      window.measureGaps = true;
    });
  await startRenderers(rendered);
  console.log("renderers ready");
  shape();
  await all(() => window.spawn());
  console.log("spawned");
  await all(() => {
    window.report.timeline = [];
    const flush = window.r.beforeBattleEnd;
    window.r.beforeBattleEnd = () => {
      const start = window.report.kills.length,
        hp = window.report.hp.length;
      flush();
      window.report.fallback = {
        kills: window.report.kills.length - start,
        hp: window.report.hp.length - hp,
      };
    };
    const t = Date.now();
    window.n.onRemoteKill((e) =>
      window.report.timeline.push([Date.now() - t, e.victimId, e.killerId, !!e.impact]),
    );
    const ack = window.r.onDeath;
    window.report.deaths = [];
    window.r.onDeath = (d) => {
      window.report.deaths.push([Date.now() - t, d.victims.map((v) => v.slot), d.killerSlot]);
      ack(d);
    };
  });
  await all(() => window.play());
  const progress = new Map();
  for (let j = 0; j < 104; j++) {
    await sleep(2000);
    if ([2, 4, 8, 13].includes(j))
      await rendered[j % rendered.length]
        .screenshot({ path: "match" + j + ".png", timeout: 5000 })
        .catch(() => {});
    let s = await all(() => window.testStatus());
    if (rendered.length === 1)
      writeFileSync("gaps.json", JSON.stringify(await leader.evaluate(() => window.frameGaps)));
    writeFileSync("status.json", JSON.stringify(s, null, 2));
    let count = (k) => s.filter((p) => p[k]).length,
      sum = (k) => s.reduce((a, p) => a + (p[k]?.length ?? p[k]), 0);
    for (const player of s.slice(0, rendered.length)) {
      const g = player.graphics,
        last = progress.get(player.slot);
      if (g.lost) throw Error("context lost " + player.slot);
      if (player.end) continue;
      if (!last || last.frames !== g.frames) progress.set(player.slot, { frames: g.frames, at: Date.now() });
      else if (Date.now() - last.at > 5000) throw Error("no new frames client " + player.slot);
    }
    if (j % 3 === 0 || count("end"))
      console.log(
        "sec",
        j * 2 + 2,
        "connected",
        count("connected"),
        "alive",
        count("active"),
        "inputs",
        sum("inputs"),
        "shots",
        sum("shots"),
        "hits",
        sum("hits"),
        "kill ACKs",
        s.map((x) => x.acks.length).join(","),
        "end",
        count("end"),
      );
    if (j === 1 || j % 3 === 2) await health();
    if (j % 3 === 0) writeFileSync("sample" + j + ".json", JSON.stringify(s));
    if (count("end") === 16) {
      await sleep(3000);
      if (rendered.length === 1)
        writeFileSync("gaps.json", JSON.stringify(await leader.evaluate(() => window.frameGaps)));
      writeFileSync("status.json", JSON.stringify(await all(() => window.testStatus()), null, 2));
      return;
    }
    if (j === 4 && sum("shots") === 0)
      console.log(
        "positions",
        s.map((v) => v.xyz?.map(Math.round)),
      );
  }
  throw Error("no end");
}
