import dgram from "node:dgram";
import { lookup } from "node:dns/promises";
import { writeFileSync } from "node:fs";
const { address } = await lookup("pb-wt.bevsoft.com", { family: 4 });
const relays = [];
let active = false,
  closed = false;
for (let i = 0; i < 16; i++) {
  const [delay, jitter, loss] = [
    [0, 0, 0],
    [60, 5, 0.005],
    [150, 15, 0.02],
    [250, 30, 0.03],
  ][i >> 2];
  const local = dgram.createSocket("udp4"),
    remote = dgram.createSocket("udp4");
  await new Promise((r) => local.bind(0, "127.0.0.1", r));
  await new Promise((r) => remote.connect(443, address, r));
  const stats = { i, delay, jitter, loss, up: 0, down: 0, dropped: 0, handshake: 0 };
  let port;
  function forward(buf, up) {
    if (!active) stats.handshake++;
    else {
      stats[up ? "up" : "down"]++;
      if (Math.random() < loss) {
        stats.dropped++;
        return;
      }
    }
    const send = () => {
      if (!closed) {
        if (up) remote.send(buf);
        else local.send(buf, port, "127.0.0.1");
      }
    };
    if (!active || !delay) send();
    else setTimeout(send, delay / 2 + jitter * (Math.random() * 2 - 1));
  }
  local.on("message", (b, a) => {
    port = a.port;
    forward(b, true);
  });
  remote.on("message", (b) => forward(b, false));
  relays.push({ local, remote, stats, port: local.address().port });
}
export const ports = relays.map((r) => r.port);
export function shape() {
  if (relays.some((r) => !r.stats.handshake)) throw Error("relay bypassed");
  active = true;
}
export function finish() {
  closed = true;
  writeFileSync("relay.json", JSON.stringify(relays.map((r) => r.stats)));
  for (const r of relays) {
    r.local.close();
    r.remote.close();
  }
}
