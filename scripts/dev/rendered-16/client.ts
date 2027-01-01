import { acquireRenderer } from "../src/render/sharedRenderer.ts";
import { AuthClient, gameTargetForServer } from "../src/net/authClient.ts";
import { GameClient } from "../src/net/gameClient.ts";
import { RoomClient, WIRE_READY } from "../src/net/roomClient.ts";
import { PbBattleNet } from "../src/net/battle.ts";
import { idleMovement, encodeMovementInput } from "../src/net/movement.ts";
const gw = "wss://pb.bevsoft.com",
  w = window as any;
let g,
  r,
  n,
  login,
  ep,
  pose,
  gen = 0,
  seq = 0,
  combat,
  spawned = false,
  dead = false;
const result = (w.report = {
  kills: [],
  hp: [],
  hits: [],
  shots: 0,
  moves: 0,
  seen: new Set(),
  acks: [],
  started: false,
  battle: false,
  end: false,
  spawns: 0,
  inputs: 0,
});
w.login = async (name) => {
  const res = await fetch("/api/guest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) throw Error("guest " + res.status);
  const a = await res.json();
  if (a.kind !== "guest" || a.nickname !== name) throw Error("wrong identity");
  const auth = new AuthClient(gw),
    mac = crypto.getRandomValues(new Uint8Array(6));
  mac[0] = (mac[0] & 254) | 2;
  login = await auth.connectAndLogin({ token: Uint8Array.from(atob(a.token), (c) => c.charCodeAt(0)), mac });
  if (!login.ok) throw Error("auth " + login.errorName);
  await auth.fetchMeta();
  const server = (await auth.getServers()).find((s) => s.index === 1);
  await auth.leave();
  g = new GameClient(gameTargetForServer(server), gw);
  await g.enter(login.username, login.playerId, server.index);
  await g.selectChannel(0);
  await g.enterLobby();
  r = w.r = new RoomClient(g);
  r.onStartGame = () => (result.started = true);
  r.onBattleStart = () => (result.battle = true);
  r.onEndBattle = () => (result.end = true);
  r.onDeath = (d) => result.acks.push(d.victims.map((v) => v.slot));
  return name;
};
w.create = async (password) =>
  (await r.create({ name: "Private QA test", slots: 16, mapId: 4, password, killTime: 0x20 })).roomId;
w.join = async ([id, pw]) => r.join(id, pw);
w.pre = async () => {
  ep = await r.preStart();
  if (!ep.signalTicket) throw Error("no ticket");
  return ep.slot;
};
w.connect = async () => {
  const slot = ep.slot;
  n = w.n = new PbBattleNet({
    session: { ...ep, accountId: Number(login.playerId & 255n) },
    room: r,
    serverUrl: gw,
    roster: r.slots.filter((s) => s.slot < 16).map((s) => ({ slot: s.slot, team: s.slot % 2, name: s.nick })),
  });
  n.onRemoteKill((e) => {
    if (spawned) result.kills.push([e.victimId, e.killerId, Date.now()]);
  });
  n.onRemoteState((s) => result.seen.add(s.id));
  n.onCombat((c) => (combat = c));
  n.onCombatEvent((e) => {
    if (e.kind === "hit") result.hits.push([e.victim, e.damage, e.killed]);
  });
  n.onServerHp((e) => {
    if (spawned) {
      result.hp.push(e.hp);
      if (e.hp === 0) dead = true;
    }
  });
  n.onMovement((s) => {
    if (gen !== s.generation) {
      gen = s.generation;
      seq = 0;
    }
    pose = s;
    result.moves++;
  });
  await n.connect();
  return n.link.ws.session?.reliability ?? "fallback";
};
w.spawn = async () => {
  n.setRespawnCount(await r.respawn());
  spawned = true;
  dead = false;
  result.spawns++;
};
w.testStatus = () => ({
  ...result,
  hudScore: w.handle?.game.match.score,
  connections: w.wtCount,
  rtt: n.link.clock.samples.map((s) => Math.round(s.rtt)),
  slot: r.mySlot,
  seen: result.seen.size,
  connected: n?.link.connected,
  dead,
  xyz: pose?.state.slice(0, 3),
  tick: pose?.tick,
  ack: pose?.ack,
  active: pose?.active,
  weapon: combat?.weapon,
  visible: [...(n?.movementStates?.keys() ?? [])].filter((i) => i % 2 !== ep.slot % 2),
});
w.stop = async () => {
  clearInterval(w.timer);
  clearInterval(w.stateTimer);
  if (result.battle && !result.end) r.giveUp();
  n?.dispose();
  if (r?.mySlot >= 0) await r.leave();
  r?.dispose();
  g?.close();
};
import { BotNavigation } from "../server/src/match/botNavigation.ts";
w.play = async () => {
  const nav = new BotNavigation(
    new Uint8Array(await (await fetch("/assets/maps/nstation/navgraph.bin")).arrayBuffer()),
  );
  const slot = ep.slot,
    side = slot % 2 ? 1 : -1;
  let pending = [],
    lastSend = 0,
    path = [],
    step = 0,
    oldGen,
    fireAt = 0,
    yaw = 0,
    pitch = 0,
    next = 0,
    deadSince = 0,
    reviving = false,
    lastFire = 0;
  const goal = [-6, 0, -side * 3];
  w.timer = setInterval(() => {
    if (!pose || result.end || !spawned) return;
    const now = Date.now(),
      [x, y, z] = pose.state;
    if (dead) {
      if (!deadSince) deadSince = now;
      if (!reviving && now - deadSince > 4300) {
        reviving = true;
        w.spawn()
          .catch(() => (result.spawnError = true))
          .finally(() => (reviving = false));
      }
      return;
    }
    deadSince = 0;
    if (!pose.active) return;
    if (oldGen !== gen) {
      oldGen = gen;
      pending = [];
      next = 0;
      fireAt = now + 1100;
    }
    if (next < now) {
      path = nav.route([x, y - 0.85, z], goal);
      step = 0;
      next = now + 1900;
    }
    while (step < path.length && Math.hypot(path[step][0] - x, path[step][2] - z) < 1.25) step++;
    const point = path[step] || goal;
    const i = idleMovement();
    i.move = true;
    const targets = [...n.movementStates.values()]
      .filter(
        (s) => s.slot % 2 !== slot % 2 && n.latest(s.slot)?.alive && !n.remoteProtected("slot" + s.slot),
      )
      .map((s) => s.state)
      .sort((a, b) => Math.hypot(x - a[0], z - a[2]) - Math.hypot(x - b[0], z - b[2]));
    if (targets.length) {
      const [a, b, c] = targets[0];
      yaw = Math.atan2(x - a, z - c);
      pitch = Math.atan2(b - y - 0.55, Math.hypot(x - a, z - c));
      if (now > fireAt && combat && !combat.reloading) {
        const gun = combat.items.find((v) => v.weapon === combat.weapon);
        if (gun && gun.ammo === 0) {
          n.sendCombat({ kind: "reload" });
          fireAt = now + 2600;
        } else {
          if (n.sendCombat({ kind: "fire", yaw, pitch, heavy: false })) result.shots++;
          fireAt = now + 300;
          lastFire = now;
        }
      }
    } else {
      yaw = Math.atan2(x - point[0], z - point[2]);
      pitch = 0;
      i.keys.forward = Math.hypot(x - point[0], z - point[2]) > 1;
      i.keys.jump = seq % 105 === 0;
    }
    if (w.handle) {
      w.handle.game.player.yaw = yaw;
      w.handle.game.player.pitch = pitch;
    }
    i.yaw = yaw;
    i.pitch = pitch;
    i.firing = now - lastFire < 100;
    pending = pending.filter((v) => v.seq > pose.ack);
    if (pending.length < 120) {
      i.seq = ++seq;
      pending.push(i);
      result.inputs++;
    }
    if (now - lastSend >= 50 && pending.length) {
      lastSend = now;
      n.sendMovement(encodeMovementInput({ slot, generation: gen, inputs: pending.slice(-12) }));
    }
  }, 17);
  w.stateTimer = setInterval(() => {
    if (!pose || result.end || dead || !pose.active) return;
    const [x, y, z, vx, vy, vz] = pose.state;
    n.sendState({
      id: n.localId,
      name: r.slots[slot].nick,
      team: slot % 2,
      pos: [x, y - 0.85, z],
      vel: [vx, vy, vz],
      yaw,
      pitch,
      crouch: false,
      alive: true,
      hp: result.hp.at(-1) || 100,
      weapon: "K-2",
      weaponId: combat?.weapon ?? 103004,
      firing: Date.now() - lastFire < 100,
      t: Date.now(),
    });
  }, 100);
};

import { loadMapIndex } from "../src/config.ts";
import { startGame, prepareGame } from "../src/main.ts";
import { getSettings, saveSettings } from "../src/gameplay/settings.ts";
w.prepare = async (team) => {
  if (innerHeight >= 1080) saveSettings({ ...getSettings(), dynamicRes: false, renderScale: "native" });
  await loadMapIndex();
  const weapons = [103004, 202022, 301001, 407001];
  await prepareGame("nstation", { weapons, charas: [{ team: 0 }, { team: 1 }], local: { team, weapons } });
};
w.graphics = async (slot) => {
  const r0 = acquireRenderer(false);
  const originalRender = r0.render;
  const trace = (msg) => console.log("TRACE " + slot + " " + msg);
  r0.domElement.addEventListener("webglcontextlost", () => trace("LOSS"));
  let stage = "startGame";
  const timer = setInterval(() => trace("waiting " + stage + " " + document.visibilityState), 4000);
  for (const key of ["render", "compileAsync"]) {
    const fn = r0[key].bind(r0);
    r0[key] = (...a) => {
      stage = key;
      trace(key);
      const x = fn(...a);
      Promise.resolve(x).then(() => {
        stage = key + " complete";
        trace(stage);
      });
      return x;
    };
  }
  const net = new Proxy(
    n || {
      localId: "slot0",
      mode: "net",
      onRemoteKill() {},
      onRemoteLeave() {},
      onRemoteState() {},
      onRemoteHit() {},
    },
    {
      get(t, k) {
        if (String(k).startsWith("send")) return () => {};
        const val = t[k];
        return typeof val === "function" ? val.bind(t) : val;
      },
    },
  );
  w.handle = await startGame({
    net,
    map: "nstation",
    localName: "Player",
    localTeam: slot % 2,
    room: { rule: 0, roomType: 4 },
    stageType: 1,
    match: { killLimit: 15, timeLimit: 180, endScreen: Infinity },
  });
  clearInterval(timer);
  trace("ready");
  r0.render = originalRender;
  document.getElementById("blocker").classList.add("hidden");
  const prevDeath = r.onDeath;
  r.onDeath = (d) => {
    prevDeath?.(d);
    w.handle.game.setScore(d.frKills, d.ctKills);
  };

  const renderer = w.__pbR,
    gl = renderer.getContext(),
    render = renderer.render.bind(renderer);
  if (w.measureGaps) w.frameGaps = [];
  const stats = (result.graphics = {
    gpu: gl.getParameter(gl.getExtension("WEBGL_debug_renderer_info").UNMASKED_RENDERER_WEBGL),
    dynamicRes: getSettings().dynamicRes,
    sizeMismatches: 0,
    width: gl.drawingBufferWidth,
    height: gl.drawingBufferHeight,
    frames: 0,
    triangles: 0,
    calls: 0,
    lost: false,
    level: w.handle.game.levelName,
  });
  gl.canvas.addEventListener("webglcontextlost", () => (stats.lost = true));
  const expectedWidth = innerWidth,
    expectedHeight = innerHeight;
  renderer.render = (scene, camera) => {
    if (!w.renderEnabled) return;
    render(scene, camera);
    if (scene === w.handle.game.scene && !result.end) {
      const t = performance.now();
      stats.first ??= t;
      if (stats.last) {
        const delta = t - stats.last;
        if (w.frameGaps) w.frameGaps.push(delta);
        stats.maxGap = Math.max(stats.maxGap || 0, delta);
        if (delta > 100) stats.slow = (stats.slow || 0) + 1;
      }
      stats.last = t;
      if (gl.drawingBufferWidth !== expectedWidth || gl.drawingBufferHeight !== expectedHeight)
        stats.sizeMismatches++;
      stats.frames++;
      stats.calls += renderer.info.render.calls;
      stats.triangles += renderer.info.render.triangles;
    }
  };
  return stats;
};
