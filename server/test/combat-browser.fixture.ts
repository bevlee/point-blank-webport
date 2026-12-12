import http from 'node:http';
import { readFileSync } from 'node:fs';
import { listenMatch, matchOpen, matchRespawn, matchEnd, matchHooks, matchKey, matchMovementOf, matchCoreOf, matchCombatOf, matchPropsOf } from '../src/match/serverMatch.ts';
import { preloadMapGeometry, setMapGeometrySource } from '../src/match/mapAssets.ts';
import { mintMatchTicket } from '../src/web/matchTicket.ts';
import { initRapier, movementWorld } from '../src/match/moveShadow.ts';
import RAPIER from '@dimforge/rapier3d-compat';
const uid = 0x100007, seed = (4 << 20) | 4, key = matchKey(uid, seed), logs: string[] = [];
const geo = await preloadMapGeometry(4, l => logs.push(l));
if (!geo)
    throw new Error('nstation assets unavailable');
await initRapier();
const world = movementWorld(geo), prop = geo.movementProps.objects[0];
if (!prop)
    throw new Error('nstation billboard missing');
const x = prop.center[0], z = prop.center[2] + 5;
const ground = world.castRay(new RAPIER.Ray({
    x, y: prop.center[1] - 1.2, z
}, {
    x: 0, y: -1, z: 0
}), 20, true);
if (!ground)
    throw new Error('fixture floor missing');
const y = prop.center[1] - 1.2 - ground.timeOfImpact;
world.free();
geo.movementSpawns = [{
        feet: [x, y, z], yaw: 0, team: 1
    }, {
        feet: [x + 5, y, z], yaw: Math.PI / 2, team: 0
    }];
setMapGeometrySource(() => geo);
const session = {
    uniqueRoomId: uid, roomSeed: seed, slot: 3, accountId: 1, signalTicket: mintMatchTicket(key, 3, 1n)
};
matchHooks.allow = (k, s, pid) => k === key && s === 3 && pid === 1n;
matchHooks.leader = () => 3;
matchOpen(uid, seed, { barefistOnly: false }, l => logs.push(l));
matchRespawn(uid, seed, {
    slot: 3, respawnCount: 1, accountId: 1, weapons: {
        primary: 103037, secondary: 202022, melee: 301001, explosive: 407001, special: 527001
    }
});
const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', 'http://127.0.0.1:18016');
    res.setHeader('Content-Type', 'application/json');
    const data = () => ({
        movement: matchMovementOf(uid, seed, 3), combat: matchCombatOf(uid, seed, 3), props: matchPropsOf(uid, seed), drops:matchCoreOf(uid,seed)?.rooms[0]?.drops, life: matchCoreOf(uid, seed)?.rooms[0]?.players[3]?.life
    });
    if (req.url === '/session')
        res.end(JSON.stringify({
            session, ready: !!matchCombatOf(uid, seed, 3), prop, spawn: [x, y, z]
        }));
    else if (req.url === '/state')
        res.end(JSON.stringify(data()));
    else if (req.url === '/finish' && req.method === 'POST') {
        const final = data();
        matchEnd(uid, seed);
        res.end(JSON.stringify({ logs, ...final }));
    }
    else {
        res.statusCode = 404;
        res.end('{}');
    }
});
const stop = listenMatch(server, l => logs.push(l));
server.listen(18017, '127.0.0.1');
const close = () => { matchEnd(uid, seed); stop(); server.close(); };
process.once('SIGTERM', close);
process.once('SIGINT', close);
