import { existsSync } from "node:fs";
import { test } from 'node:test';
import assert from 'node:assert/strict';
import RAPIER from '@dimforge/rapier3d-compat';
import { PlayerMovement, type MovementLife } from '../src/match/playerMovement.ts';
import { MapGeometry } from '../../src/host/mapGeometry.ts';
import { MoveSim } from '../../src/gameplay/moveSim.ts';
import { MovePrediction } from '../../src/gameplay/movePrediction.ts';
import { MOVE_DT, encodeMovementInput, decodeMovementInput, encodeMovementState, decodeMovementState, idleMovement, movementCommand, type MovementInput, type MovementState } from '../../src/net/movement.ts';
import { movementWorld } from '../src/match/moveShadow.ts';
function geometry() {
  const g = new MapGeometry(3, 'test', [{ name: 'floor', vertices: new Float32Array([-100,0,-100,100,0,-100,-100,0,100,100,0,100]), indices: new Uint32Array([0,2,1,1,2,3]) }]);
  g.spawns = [[0,0,0],[20,0,0]];
  g.movementSpawns = [{feet:[0,0,0],yaw:0,team:0},{feet:[20,0,0],yaw:0,team:1}]; return g;
}
async function fixture(profile:MovementState["moveNormal"]=null) {
  const states = new Map<number, MovementState>(), damage: number[] = [];
  let now = 0, life: MovementLife = { alive: true, running: true, hold: false, weapon: 702001 };
  const m = new PlayerMovement(Promise.resolve(geometry()), { weaponMovement:()=>profile, life: () => life, position() {}, send:s=>states.set(s.slot,s), damage:(_slot,n)=>damage.push(n), failed:e=>{throw e;} }, now);
  await m.ready;
  m.spawn({slot:0,respawn:1,title:{move:0,jump:0,accel:0,fall:0}});
  const state = () => { const s=states.get(0); assert.ok(s); return s; };
  return {m,state,damage,tick:()=>m.advance(now+=1000/60),setLife:(s:Partial<MovementLife>)=>{life={...life,...s};}};
}
const input = (seq:number): MovementInput => ({...idleMovement(),seq,move:true,keys:{...idleMovement().keys,forward:true}});
test('movement protocol accepts only finite, ordered, bounded input; no position, dt or speed fields', () => {
  const b=encodeMovementInput({slot:0,generation:1,inputs:[input(1)]});assert.equal(decodeMovementInput(b)?.inputs[0].seq,1);
  assert.equal(decodeMovementInput(b.slice(0,-1)),null);
  assert.equal(decodeMovementInput(new Uint8Array([...b,0])),null);
  assert.equal(decodeMovementInput(encodeMovementInput({slot:0,generation:1,inputs:[{...input(1),yaw:NaN}]})),null);
  assert.equal(decodeMovementInput(encodeMovementInput({slot:0,generation:1,inputs:[input(2),input(1)]})),null);
});
test('packet spam cannot advance server time; duplicates, stale generations and old commands never move twice', async () => {
  const f=await fixture();try{
    const s=f.state(), start=s.state.slice();
    const bytes=encodeMovementInput({slot:0,generation:s.generation,inputs:Array.from({length:12},(_,i)=>input(i+1))});
    for(let i=0;i<1000;i++)assert.equal(f.m.receive(0,bytes),true);
    assert.deepEqual(f.state().state,start);
    for(let i=0;i<12;i++)f.tick();
    const end=f.state(); assert.equal(end.ack,12);assert.ok(Math.abs(end.state[2]-start[2])<1.4);
    for(let i=0;i<12;i++){f.m.receive(0,bytes);f.tick();}
    assert.equal(f.state().ack,12);assert.ok(Math.abs(f.state().state[2]-end.state[2])<.5,'no held input after queue exhaustion');
    assert.equal(f.m.receive(1,bytes),false);
    f.m.spawn({slot:0,respawn:2,title:{move:0,jump:0,accel:0,fall:0}});
    assert.equal(f.m.receive(0,bytes),false);assert.equal(f.state().ack,0);assert.ok(f.state().generation>s.generation);
  }finally{f.m.dispose();}
});
test('server blocks movement while frozen, holding an objective or dead; reconnect preserves position',async()=>{
  const f=await fixture();try{
    let seq=0;const send=()=>f.m.receive(0,encodeMovementInput({slot:0,generation:f.state().generation,inputs:[input(++seq)]}));
    for(let i=0;i<30;i++){send();f.tick();}const start=f.state();
    f.setLife({running:false});for(let i=0;i<60;i++){send();f.tick();}const frozen=f.state();
    assert.ok(Math.abs(frozen.state[2]-start.state[2])<.4);
    f.setLife({running:true,hold:true});for(let i=0;i<30;i++){send();f.tick();}assert.equal(f.state().state[6]&2,2);
    f.setLife({alive:false,hold:false});const dead=f.state().state.slice();for(let i=0;i<30;i++){send();f.tick();}assert.deepEqual(f.state().state,dead);
    f.m.disconnect(0);assert.equal(f.state().generation,start.generation);
  }finally{f.m.dispose();}
});
test('prediction converges after delay, dropped input/snapshot packets and a local teleport',async()=>{
 const f=await fixture(),world=movementWorld(geometry()),sim=new MoveSim(world,RAPIER,{x:0,y:1,z:0});
 const toServer:{at:number;b:Uint8Array}[]=[],toClient:{at:number;s:MovementState}[]=[];let frame=0,sent=0;
 const commit=()=>{sim.body.setTranslation(sim.body.nextTranslation(),true);world.propagateModifiedBodyPositionsToColliders();world.queryPipeline.update(world.colliders);};
 const p=new MovePrediction(b=>{if(++sent%5)toServer.push({at:frame+4,b});},commit);
 p.receive(f.state());
 try{
  for(frame=0;frame<420;frame++){
   for(const q of toServer.filter(q=>q.at===frame))f.m.receive(0,q.b);
   f.tick();if(frame%3===0&&frame%15!==0)toClient.push({at:frame+4,s:f.state()});
   for(const q of toClient.filter(q=>q.at===frame))p.receive(q.s);
   const i=input(frame+1);if(frame>=240)i.move=false;
   p.update(sim,MOVE_DT,movementCommand(i,f.state()),0);
   if(frame===160)sim.teleportFeet(900,100,900);
  }
  const expected=f.state().state,actual=sim.exportState();assert.ok(Math.hypot(actual[0]-expected[0],actual[1]-expected[1],actual[2]-expected[2])<.02);
  assert.ok(p.corrections>0);assert.ok(f.state().ack>300);
  assert.deepEqual(decodeMovementState(encodeMovementState(f.state())),f.state());
 }finally{sim.dispose();world.free();f.m.dispose();}
});

test('server capsule blocks a wall and has no accumulated fast-forward allowance',async()=>{
 const g=geometry();g.shapes.push({name:'wall',vertices:new Float32Array([-5,0,-3,5,0,-3,-5,5,-3,5,5,-3]),indices:new Uint32Array([0,1,2,1,3,2])});
 let latest:MovementState|null=null;
 const m=new PlayerMovement(Promise.resolve(g),{weaponMovement:()=>null,life:()=>({alive:true,running:true,hold:false,weapon:702001}),position(){},send:s=>{latest=s;},damage(){},failed:e=>{throw e;}},0);
 try{
  await m.ready;m.spawn({slot:0,respawn:1,title:{move:0,jump:0,accel:0,fall:0}});
  const state=()=>{assert.ok(latest);return latest;};
  for(let i=1;i<=180;i++){m.receive(0,encodeMovementInput({slot:0,generation:state().generation,inputs:[input(i)]}));m.advance(i*1000/60);}
  assert.ok(state().state[2]>-3,'cannot pass the wall');assert.equal(state().ack,180);
  m.advance(100000);assert.ok(state().tick<=186,'server stalls simulate at most 100 ms');
 }finally{m.dispose();}
});

test('server landing computes damage without any client damage packet',async()=>{
 const g=geometry();g.spawns=[[0,20,0],[20,0,0]];g.movementSpawns[0].feet=[0,20,0];const damage:number[]=[];
 const m=new PlayerMovement(Promise.resolve(g),{weaponMovement:()=>null,life:()=>({alive:true,running:true,hold:false,weapon:702001}),position(){},send(){},damage:(_s,n)=>damage.push(n),failed:e=>{throw e;}},0);
 try{await m.ready;m.spawn({slot:0,respawn:1,title:{move:0,jump:0,accel:0,fall:0}});for(let i=1;i<=240;i++)m.advance(i*1000/60);assert.equal(damage.length,1);assert.ok(damage[0]>0);}finally{m.dispose();}
});

test('intact prop boxes participate in server character collision',async()=>{
 const g=geometry();g.movementProps.boxes.push({center:[0,1,-3],half:[2,1,.2],rotation:[0,0,0,1]});
 let latest:MovementState|null=null;
 const m=new PlayerMovement(Promise.resolve(g),{weaponMovement:()=>null,life:()=>({alive:true,running:true,hold:false,weapon:702001}),position(){},send:s=>{latest=s;},damage(){},failed:e=>{throw e;}},0);
 try{await m.ready;m.spawn({slot:0,respawn:1,title:{move:0,jump:0,accel:0,fall:0}});for(let i=1;i<=120;i++){const s=m.state(0);assert.ok(s);m.receive(0,encodeMovementInput({slot:0,generation:s.generation,inputs:[input(i)]}));m.advance(i*1000/60);}const result=m.state(0);assert.ok(result);assert.ok(result.state[2]>-2.8);}finally{m.dispose();}
});

test('exported maps load the geometry, team spawns and intact prop collision required by authority',{skip:!existsSync(new URL('../../public/assets/maps/index.json',import.meta.url))},async()=>{
 const {preloadMapGeometry}=await import('../src/match/mapAssets.ts');
 for(const id of [3,4,7]){const g=await preloadMapGeometry(id,()=>{});assert.ok(g,`map ${id} loaded`);assert.ok(g.shapes.length);assert.ok(g.movementSpawns.some(s=>s.team===0));assert.ok(g.movementSpawns.some(s=>s.team===1));}
});

test('missing server geometry refuses authority rather than accepting client position state',async()=>{
 const failures:unknown[]=[];
 const m=new PlayerMovement(Promise.resolve(null),{weaponMovement:()=>null,life:()=>({alive:true,running:true,hold:false,weapon:0}),position(){assert.fail('no position without a world');},send(){assert.fail('no snapshot without a world');},damage(){},failed:e=>failures.push(e)},0);
 try{await m.ready;assert.equal(failures.length,1);assert.equal(m.receive(0,encodeMovementInput({slot:0,generation:1,inputs:[input(1)]})),false);}finally{m.dispose();}
});

test('a client cannot evade the firing movement penalty by clearing its input flag', async () => {
  const f=await fixture({stand:100,fire:50,sit:35,zoom:80,scope:80});
  try {
    const initial=f.state();f.setLife({firing:true});
    for(let seq=1;seq<=60;seq++){f.m.receive(0,encodeMovementInput({slot:0,generation:initial.generation,inputs:[{...input(seq),firing:false}]}));f.tick();}
    const slowed=Math.abs(f.state().state[2]-initial.state[2]);
    f.m.spawn({slot:0,respawn:2,title:{move:0,jump:0,accel:0,fall:0}});
    const next=f.state();f.setLife({firing:false});
    for(let seq=1;seq<=60;seq++){f.m.receive(0,encodeMovementInput({slot:0,generation:next.generation,inputs:[{...input(seq),firing:false}]}));f.tick();}
    const normal=Math.abs(f.state().state[2]-next.state[2]);
    assert.ok(slowed<normal*.65,'server combat state determines the movement penalty');
  } finally {f.m.dispose();}
});

test('a full room prepares visibility once per complete movement frame and immediately on spawn', async () => {
  const slots = Array.from({length: 16}, (_, i) => i);
  const frames: number[][] = [];
  let spawning = true;
  const movement = new PlayerMovement(Promise.resolve(geometry()), {
    weaponMovement: () => null,
    life: () => ({alive: true, running: true, hold: false, weapon: 702001}),
    position() {}, damage() {}, failed(e) { throw e; },
    beginFrame() {
      if (!spawning) {
        const ticks = slots.map(slot => movement.state(slot)?.tick);
        assert.deepEqual(ticks, slots.map(() => (frames.length + 1) * 3));
      }
      frames.push([]);
    },
    send(state) { frames.at(-1)!.push(state.slot); },
  }, 0);
  try {
    await movement.ready;
    for (const slot of slots) movement.spawn({slot, respawn: 1, title: {move: 0, jump: 0, accel: 0, fall: 0}});
    assert.deepEqual(frames, slots.map(slot => [slot]));
    frames.length = 0;
    spawning = false;
    movement.advance(100);
    assert.deepEqual(frames, [slots, slots]);
  } finally { movement.dispose(); }
});
