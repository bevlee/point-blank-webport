import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MatchCore, type MatchData } from '../../src/host/matchCore.ts';
import { MapGeometry } from '../../src/host/mapGeometry.ts';
import { buildGameData, buildHandshake, encodeUserAction, decodeServerGameData, decodeActions } from '../../src/net/matchUdp.ts';
import { botAim, ServerBots, type BotBattleState } from '../src/match/serverBots.ts';
import { BotNavigation } from '../src/match/botNavigation.ts';
import { setMapGeometrySource } from '../src/match/mapAssets.ts';

test('close-range accuracy, reaction and burst length scale with difficulty', () => {
  const beginner = botAim(1, 2, 45), expert = botAim(10, 2, 1.5);
  assert.ok(beginner.accuracy < .30 && beginner.reaction >= 1 && beginner.shots < 4);
  assert.ok(expert.accuracy > .75 && expert.accuracy < .9);
  assert.ok(expert.reaction < beginner.reaction && expert.pause < beginner.pause);
  assert.ok(botAim(1, 25, 45).accuracy < beginner.accuracy);
});

function graph(): Uint8Array {
  const b = new Uint8Array(128), d = new DataView(b.buffer);
  d.setUint32(0,0x564e4250,true);d.setUint32(4,2,true);d.setUint32(8,2,true);d.setUint32(12,1,true);
  d.setFloat64(24,6,true);d.setUint16(82,1,true);
  // y floats at 88, offsets at 104, neighbour at 116
  const result = b.slice(0,120), v = new DataView(result.buffer);
  v.setUint32(108,1,true);v.setUint32(112,1,true);v.setUint32(116,1,true);
  return result;
}
test('navigation reads the exported format and routes along edges', () => {
  const nav = new BotNavigation(graph());
  assert.deepEqual(nav.route([0,0,0],[6,0,0]),[[0,0,0],[6,0,0]]);
  assert.throws(()=>new BotNavigation(graph().slice(0,100)));
});

test('server bots move, shoot, take authoritative damage, respawn, pause, yield seats and stop without a leader', async () => {
  const dir = await mkdtemp(path.join(tmpdir(),'pb-server-bots-'));
  const old = process.env.PB_ASSETS_DIR; process.env.PB_ASSETS_DIR = dir;
  const geometry = new MapGeometry(36,'fixture',[]); setMapGeometrySource(()=>geometry);
  let bots: ServerBots | undefined;
  try {
    await mkdir(path.join(dir,'maps','fixture'),{recursive:true});
    await writeFile(path.join(dir,'maps','fixture','navgraph.bin'),graph());
    await writeFile(path.join(dir,'maps','fixture','collision.json'),JSON.stringify({respawns:[{pos:[0,0,0],team:0},{pos:[6,0,0],team:1}]}));
    let now = Date.now();
    const key = {uniqueRoomId:7,roomSeed:(36<<20)|(1<<12)|4};
    const packets: Uint8Array[] = [], messages: string[] = [];
    const data: MatchData = JSON.parse(await readFile(new URL('../../src/host/data/matchData.json',import.meta.url),'utf8'));
    const core = new MatchCore({send:(p,d)=>{if(p==='human')packets.push(d);},game:m=>bots?.onGame(m),warn:s=>messages.push(s),log:s=>messages.push(s)}, {data,now:()=>now,random:()=>.99,geometry:()=>geometry});
    core.receive('human',buildHandshake(65,0,1,key));
    core.respawnSync({...key,slot:0,accountId:1,startTick:now-5000,type:0,round:1,respawnCount:1,weapons:{primary:103004,secondary:0,melee:702001,explosive:0,special:0}});
    let state: BotBattleState = {running:true,round:1,swapped:false,occupied:[0]};
    bots = new ServerBots(core,key.uniqueRoomId,key.roomSeed,{count:1,allies:0,level:5,team:0,state:()=>state},s=>messages.push(s));
    await bots.start(); assert.equal(bots.seats.size,1,messages.join('\n'));
    bots.tick(now); const seat = bots.seats.get(15); assert.ok(seat);
    const player = core.getRoom(key.uniqueRoomId,key.roomSeed)!.players[15];
    assert.equal(player.life,seat.hp); assert.equal(player.dead,false);
    const start = [...seat.pos];
    now += 100; bots.tick(now);
    assert.notDeepEqual(seat.pos,start,'bot moves with no leader position or action packets');
    function human(hits?: Parameters<typeof encodeUserAction>[1]['hits']) {
      core.receive('human',buildGameData({slot:0,accountId:1,time:(now-(now-5000))/1000,round:1,roundNumber:1,respawn:1,unk1:0},encodeUserAction(0,{posRot:{x:seat!.pos[0]+2,y:seat!.pos[1],z:seat!.pos[2],yaw:0,pitch:0,area:0},...(hits?{hits}: {})}),key));
    }
    human();
    const humanPlayer = core.rooms[0].players[0];
    while (now + 100 < humanPlayer.protectedUntil) {
      now += 100; human(); bots.tick(now);
      assert.equal(seat.target, -1, 'no tracking a protected opponent');
      assert.equal(seat.ammo, 30, 'no pre-firing during protection');
      assert.ok(seat.pos[0] >= 1.5, 'patrol stays out of the opposing spawn');
    }
    now = humanPlayer.protectedUntil;
    human(); bots.tick(now);
    assert.equal(seat.target, 0);
    assert.equal(seat.ammo, 30);
    assert.ok(seat.fireAt >= now + seat.reaction*1000, 'reaction begins after protection ends');
    for(let i=0;i<20 && humanPlayer.life===100;i++){now+=100;human();bots.tick(now);}
    assert.ok(core.rooms[0].players[0].life<100,'server bot shoots and server applies human damage');
    const hp = player.life;
    now+=120; human([{start:[seat.pos[0]+2,seat.pos[1]+1.6,seat.pos[2]],end:[seat.pos[0],seat.pos[1]+1.2,seat.pos[2]],victimSlot:15,damage:27,part:1,objectType:1,weaponId:103004}]);
    assert.ok(player.life<hp,'human hits damage the server-owned bot: '+messages.join('\n'));
    player.dead=true;player.life=0; bots.onGame({t:'death',room:{...key,roomId:7,channelId:0,serverId:0},killerSlot:0,killerPos:[0,0,0],objectId:15,weaponId:103004,deaths:[{slot:15,weaponClass:3,deathType:1,pos:[...seat.pos],assistSlot:255}]});
    const count=seat.respawn; now+=100;bots.tick(now);assert.equal(seat.respawn,count);
    now+=4000;bots.tick(now);assert.equal(seat.respawn,count+1);assert.equal(player.dead,false);
    state={...state,running:false};const paused=[...seat.pos];now+=100;bots.tick(now);assert.deepEqual(seat.pos,paused);
    state={...state,running:true,round:2};now+=100;bots.tick(now);assert.equal(seat.respawn,count+2);
    assert.ok(packets.some(d=>{const p=decodeServerGameData(d);return p&&decodeActions(p.actions).some(a=>a.slot===15&&!!a.posRot);}), 'human receives real encoded bot state');
    state={...state,occupied:[0,15]};now+=100;bots.tick(now);assert.equal(bots.isBot(15),false,'human joining a bot seat evicts simulation');
    bots.stop();const total=packets.length;now+=100;bots.tick(now);assert.equal(packets.length,total);
  } finally { bots?.stop();setMapGeometrySource(null);if(old===undefined)delete process.env.PB_ASSETS_DIR;else process.env.PB_ASSETS_DIR=old;await rm(dir,{recursive:true,force:true}); }
});

test('hosted bot kills reach Game scoring and leader header impersonation is refused', async (t) => {
  const { matchOpen, matchRespawn, matchEnd, matchKey, matchHooks, admitMatchPeer, matchIsBot, matchLife } = await import('../src/match/serverMatch.ts');
  const { mintMatchTicket } = await import('../src/web/matchTicket.ts');
  const { fromServerMatch, handleGiveUpBattle } = await import('../src/game/roomHandlers.ts');
  const { battleRoom } = await import('./fakeRoom.ts');
  const f = battleRoom(1), dir = await mkdtemp(path.join(tmpdir(),'pb-hosted-bots-'));
  const old = process.env.PB_ASSETS_DIR;process.env.PB_ASSETS_DIR=dir;
  const oldHooks={...matchHooks};
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const uid=f.room.uniqueRoomId, seed=(36<<20)|(1<<12)|4, key=matchKey(uid,seed);
  f.room.seed=seed;f.room.stage=2;f.room.killTime=0x63;
  const packets: Uint8Array[]=[];
  setMapGeometrySource(()=>{
    const g=new MapGeometry(36,'fixture',[{name:'floor',vertices:new Float32Array([-100,0,-100,100,0,-100,-100,0,100,100,0,100]),indices:new Uint32Array([0,2,1,1,2,3])}]);
    g.spawns=[[0,0,0],[6,0,0]];g.movementSpawns=[{feet:[0,0,0],yaw:0,team:0},{feet:[6,0,0],yaw:0,team:1}];return g;
  });
  try {
    await mkdir(path.join(dir,'maps','fixture'),{recursive:true});
    await writeFile(path.join(dir,'maps','fixture','navgraph.bin'),graph());
    await writeFile(path.join(dir,'maps','fixture','collision.json'),JSON.stringify({respawns:[{pos:[0,0,0],team:0},{pos:[6,0,0],team:1}]}));
    matchHooks.allow=()=>true;matchHooks.leader=()=>0;matchHooks.game=(_,m)=>fromServerMatch(f.room,m);
    await mkdir(path.join(dir,'portable','weapons'),{recursive:true});
    await writeFile(path.join(dir,'portable','weapons','weapons.json'),await readFile(new URL('../../public/assets/portable/weapons/weapons.json',import.meta.url)));
    matchOpen(uid,seed,{barefistOnly:false,bots:{count:1,allies:0,level:5,team:0,state:()=>({running:true,round:1,swapped:false,occupied:[0]})}},()=>{});
    const link=admitMatchPeer(key,0,mintMatchTicket(key,0,f.accounts[0].playerId),{kind:'websocket',send:d=>packets.push(d),close(){}},()=>{});assert.ok(link);
    matchRespawn(uid,seed,{slot:0,respawnCount:1,accountId:100,weapons:{primary:103004,secondary:0,melee:702001,explosive:0,special:0}});
    link.receive(buildHandshake(65,0,100,{uniqueRoomId:uid,roomSeed:seed}));
    const wait=()=>new Promise(r=>setTimeout(r,50));
    for(let i=0;i<30&&!matchIsBot(uid,seed,15);i++)await wait();
    assert.ok(matchIsBot(uid,seed,15));
    const botState=()=>packets.flatMap(d=>{const p=decodeServerGameData(d);return p?decodeActions(p.actions):[];}).filter(a=>a.slot===15&&a.posRot).at(-1)?.posRot;
    for(let i=0;i<40&&!botState();i++)await wait();
    assert.ok(botState(), 'host publishes a visible bot state after movement and visibility initialization');
    // A forged header would re-register the bot under the leader's peer in the previous implementation.
    link.receive(buildHandshake(65,15,215,{uniqueRoomId:uid,roomSeed:seed}));
    let human=matchLife(uid,seed,0);
    for(let i=0;i<120&&!human?.dead;i++) {
      now+=200;const pos=botState();assert.ok(pos);
      link.receive(buildGameData({slot:0,accountId:100,time:i*.2,round:1,roundNumber:1,respawn:1,unk1:0},encodeUserAction(0,{posRot:{x:pos.x+2,y:pos.y,z:pos.z,yaw:0,pitch:0,area:0}}),{uniqueRoomId:uid,roomSeed:seed}));
      await wait();human=matchLife(uid,seed,0);
    }
    assert.equal(human?.dead,true,'bot remains server-owned and kills a human after impersonation attempt');
    link.receive(buildHandshake(65,0,100,{uniqueRoomId:uid,roomSeed:seed}));
    assert.equal(matchLife(uid,seed,0)?.dead,true,'repeated register cannot resurrect a dead player');
    assert.equal(f.room.ctKills,1,'bot kill counts on the server');
    assert.equal(f.room.slots[0].allDeaths,1);
    assert.equal(f.ops(5136).length,1,'human receives Game death ACK for the bot kill');
    Object.assign(f.accounts[0],{statistic:{},exp:0,gold:0});
    handleGiveUpBattle({player:f.accounts[0]} as Parameters<typeof handleGiveUpBattle>[0]);
    assert.equal(matchIsBot(uid,seed,15),false,'last human leaving stops and removes server bot simulation');
  } finally {matchEnd(uid,seed);Object.assign(matchHooks,oldHooks);f.room.stopTimers();setMapGeometrySource(null);if(old===undefined)delete process.env.PB_ASSETS_DIR;else process.env.PB_ASSETS_DIR=old;await rm(dir,{recursive:true,force:true});}
});

test('server AI plants, defuses and damages objectives through MatchCore', async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'pb-bot-missions-'));
  const old=process.env.PB_ASSETS_DIR;process.env.PB_ASSETS_DIR=dir;
  setMapGeometrySource(()=>new MapGeometry(12,'fixture',[]));
  try {
    await mkdir(path.join(dir,'maps','fixture'),{recursive:true});
    await writeFile(path.join(dir,'maps','fixture','navgraph.bin'),graph());
    await writeFile(path.join(dir,'maps','fixture','collision.json'),JSON.stringify({respawns:[{pos:[0,0,0],team:0},{pos:[6,0,0],team:1}]}));
    for(const defuse of [false,true]) {
      let now=Date.now();
      const key={uniqueRoomId:7,roomSeed:(12<<20)|(1<<12)|8};
      const data: MatchData=JSON.parse(await readFile(new URL('../../src/host/data/matchData.json',import.meta.url),'utf8'));
      data.maps['12']={objects:[],bombs:[[6,0,0]]};
      const events: number[]=[];
      const core=new MatchCore({send(){},game:m=>{if(m.t==='bomb')events.push(m.type);}},{data,now:()=>now,random:()=>.9});
      const humanSlot=defuse?0:1;
      core.receive('human',buildHandshake(65,humanSlot,1,key));
      core.respawnSync({...key,startTick:now-5000,type:0,round:1,slot:humanSlot,respawnCount:1,accountId:1});
      const bots=new ServerBots(core,key.uniqueRoomId,key.roomSeed,{count:1,allies:0,level:5,team:humanSlot,state:()=>({running:!events.length,round:1,swapped:false,occupied:[humanSlot],bomb:defuse?{pos:[6,0,0],site:0}:null})},()=>{});
      try {await bots.start();assert.equal(bots.seats.size,1);for(let i=0;i<200&&!events.length;i++){now+=100;bots.tick(now);}assert.deepEqual(events,[defuse?1:0]);}
      finally{bots.stop();}
    }
    await writeFile(path.join(dir,'maps','fixture','props.json'),JSON.stringify({props:[{pos:[0,0,0],objective:'red',net:{index:0}}]}));
    let now=Date.now();
    const key={uniqueRoomId:7,roomSeed:(12<<20)|(1<<12)|12};
    const data: MatchData=JSON.parse(await readFile(new URL('../../src/host/data/matchData.json',import.meta.url),'utf8'));
    data.maps['12']={objects:[{id:0,life:54,animation:256,needSync:true}],bombs:[]};
    const bars: number[]=[];
    const core=new MatchCore({send(){},game:m=>{if(m.t==='sabotage')bars.push(m.bar1);}},{data,now:()=>now});
    core.receive('human',buildHandshake(65,0,1,key));
    core.respawnSync({...key,startTick:now-5000,type:0,round:1,slot:0,respawnCount:1,accountId:1});
    const bots=new ServerBots(core,key.uniqueRoomId,key.roomSeed,{count:1,allies:0,level:5,team:0,state:()=>({running:true,round:1,swapped:false,occupied:[0]})},()=>{});
    try {await bots.start();for(let i=0;i<100&&!bars.includes(0);i++){now+=100;bots.tick(now);}assert.deepEqual(bars,[27,0],'server bot destroys the enemy objective');}
    finally{bots.stop();}
  } finally {setMapGeometrySource(null);if(old===undefined)delete process.env.PB_ASSETS_DIR;else process.env.PB_ASSETS_DIR=old;await rm(dir,{recursive:true,force:true});}
});
