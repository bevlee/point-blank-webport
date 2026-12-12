import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { MatchCore, type MatchData } from '../../src/host/matchCore.ts';
import { buildHandshake } from '../../src/net/matchUdp.ts';
import { ServerBots } from '../src/match/serverBots.ts';
import { assetsDir, preloadMapGeometry } from '../src/match/mapAssets.ts';

const index = path.join(assetsDir(),'maps','index.json');
const data: MatchData = JSON.parse(readFileSync(new URL('../../src/host/data/matchData.json',import.meta.url),'utf8'));
for (const name of ['library','burninghall','nstation']) {
  test(`server bots navigate real ${name} collision without a leader simulation`, {skip:!existsSync(index)}, async () => {
    const maps: {id:string;mapId:number}[] = JSON.parse(readFileSync(index,'utf8'));
    const map = maps.find(m=>m.id===name); assert.ok(map);
    const logs: string[] = [];
    const geo = await preloadMapGeometry(map.mapId,s=>logs.push(s)); assert.ok(geo,logs.join('\n'));
    const key = {uniqueRoomId:7,roomSeed:(map.mapId<<20)|(1<<12)|4};
    let now = Date.now(), bots: ServerBots;
    const core = new MatchCore({send(){},game:m=>bots?.onGame(m),warn:s=>logs.push(s)},{data,now:()=>now,random:()=>.7,geometry:()=>geo});
    core.receive('human',buildHandshake(65,0,1,key));
    core.respawnSync({...key,startTick:now-5000,type:0,round:1,slot:0,respawnCount:1,accountId:1});
    bots = new ServerBots(core,key.uniqueRoomId,key.roomSeed,{count:8,allies:7,level:5,team:0,state:()=>({running:true,round:1,swapped:false,occupied:[0]})},s=>logs.push(s));
    try {
      await bots.start();assert.equal(bots.seats.size,15,logs.join('\n'));
      bots.tick(now);
      const starts = new Map([...bots.seats].map(([slot,s])=>[slot,[...s.pos]]));
      const moved = new Set<number>();
      for(let i=0;i<300;i++) {
        now+=40;bots.tick(now);
        for(const [slot,s] of bots.seats) {const p=starts.get(slot);if(p&&Math.hypot(s.pos[0]-p[0],s.pos[2]-p[2])>.5)moved.add(slot);}
      }
      assert.ok(moved.size>=12,`${moved.size}/15 bots left their spawn: ${logs.join('\n')}`);
      assert.ok(!logs.some(l=>l.includes('[anti-cheat]')),logs.join('\n'));
    } finally {bots.stop();}
  });
}
