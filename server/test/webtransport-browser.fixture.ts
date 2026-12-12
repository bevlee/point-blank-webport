import http from 'node:http';
import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { startWebTransportServer } from '../src/match/webTransportServer.ts';
import { listenMatch, matchOpen, matchHooks, matchKey, matchRespawn, matchStats } from '../src/match/serverMatch.ts';
import { mintMatchTicket } from '../src/web/matchTicket.ts';

const port = 18040, uid = (1 << 20) | 17, seed = (36 << 20) | (1 << 12) | 4, key = matchKey(uid, seed);
matchHooks.allow = (k, slot, pid) => k === key && slot >= 0 && slot < 6 && pid === BigInt(0x100 + slot);
matchHooks.leader = () => 0;
matchOpen(uid, seed, { barefistOnly: false }, () => {});
const certFile = '/private/tmp/pb-webtransport-test.crt', keyFile = '/private/tmp/pb-webtransport-test.key';
const cert = new X509Certificate(readFileSync(certFile));
const hash = [...new Uint8Array(Buffer.from(cert.fingerprint256.replaceAll(':', ''), 'hex'))];
const server = http.createServer((req, res) => {
  if (req.url === '/config') {
    const sessions = Array.from({ length: 6 }, (_, slot) => ({ uniqueRoomId: uid, roomSeed: seed, slot, accountId: slot, signalTicket: mintMatchTicket(key, slot, BigInt(0x100 + slot)) }));
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ sessions, hash })); return;
  }
  if (req.url === '/stats') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(matchStats())); return; }
  if (req.url === '/spawn') {
    for (let slot = 0; slot < 6; slot++) matchRespawn(uid, seed, { slot, respawnCount: 1, accountId: slot, charaId: 602002, weapons: { primary: 103004, secondary: 202022, melee: 301001, explosive: 407001, special: 0 } });
    res.end('ok'); return;
  }
  if (req.url === '/client.js') { res.setHeader('content-type', 'text/javascript'); res.end(readFileSync('/private/tmp/pb-webtransport-browser-client.js')); return; }
  res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>PB WebTransport integration</title><body>PB transport integration</body>');
});
const stopWs = listenMatch(server);
server.listen(port, '127.0.0.1');
const wt = await startWebTransportServer({ host: '127.0.0.1', port: 18443, certFile, keyFile, origins: [`http://127.0.0.1:${port}`], log: console.log });
console.log('PB WebTransport fixture ready', wt.port);
const stop = () => { wt.close(); stopWs(); server.close(); process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
