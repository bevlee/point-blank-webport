import { MatchSequence } from '../matchSequence.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MOVE_STATE_LEN, type MoveCmd } from '../../gameplay/moveSim.ts';
import { decodeMoveTrace, encodeMoveTrace, MOVE_TRACE_MAX_FRAMES, type MoveTrace } from '../moveTrace.ts';

function trace(): MoveTrace {
  const cmd: MoveCmd = {dt:1/60,yaw:0,keys:{forward:true,back:false,left:false,right:false,walk:false,crouch:false,jump:false},move:true,hold:false,moveNormal:{stand:83.333,fire:78.75,sit:33,zoom:76,scope:0},aiming:false,firing:false};
  return {slot:3,seq:4,titleMove:{move:0,jump:0,accel:0,fall:0},start:Array(MOVE_STATE_LEN).fill(0),end:Array(MOVE_STATE_LEN).fill(0),entries:[{kind:'frame',cmd}]};
}

test('movement traces preserve fractional weapon movement values',()=>{
  const t=trace(), decoded=decodeMoveTrace(encodeMoveTrace(t));
  assert.ok(decoded);
  const entry=decoded.entries[0];
  assert.equal(entry.kind,'frame');
  if(entry.kind==='frame')assert.deepEqual(entry.cmd.moveNormal,t.entries[0].kind==='frame'?t.entries[0].cmd.moveNormal:null);
});

test('movement traces reject invalid physics inputs and excessive work',()=>{
  for(const dt of [NaN,Infinity,0,-.1,.2]) {
    const t=trace(), e=t.entries[0];if(e.kind==='frame')e.cmd.dt=dt;
    assert.equal(decodeMoveTrace(encodeMoveTrace(t)),null,`dt ${dt}`);
  }
  for(const field of ['yaw','moveNormal','title','start','end','teleport']) {
    const t=trace(),e=t.entries[0];
    if(field==='yaw'&&e.kind==='frame')e.cmd.yaw=NaN;
    if(field==='moveNormal'&&e.kind==='frame'&&e.cmd.moveNormal)e.cmd.moveNormal.stand=Infinity;
    if(field==='title')t.titleMove.move=NaN;
    if(field==='start')t.start[0]=Infinity;
    if(field==='end')t.end[0]=NaN;
    if(field==='teleport')t.entries.push({kind:'teleport',x:NaN,y:0,z:0,yaw:0});
    assert.equal(decodeMoveTrace(encodeMoveTrace(t)),null,field);
  }
  const frames=trace();frames.entries=Array.from({length:MOVE_TRACE_MAX_FRAMES+1},()=>frames.entries[0]);
  assert.equal(decodeMoveTrace(encodeMoveTrace(frames)),null);
  const events=trace();events.entries=Array.from({length:129},()=>({kind:'collision',on:true}));
  assert.equal(decodeMoveTrace(encodeMoveTrace(events)),null);
  const bytes=encodeMoveTrace(trace());
  assert.equal(decodeMoveTrace(bytes.slice(0,-1)),null);
  assert.equal(decodeMoveTrace(Uint8Array.from([...bytes,0])),null,'trailing data');
});


test('diagnostic traces do not supersede gameplay packets that arrive later',()=>{
  const sender=new MatchSequence(),receiver=new MatchSequence();
  const gameplay=sender.encode(Uint8Array.from([3,0]));
  const diagnostic=sender.encode(encodeMoveTrace(trace()));
  assert.ok(receiver.decode(diagnostic,false));
  const state=receiver.decode(gameplay,false);
  assert.ok(state);assert.equal(state.staleState,false);
  assert.deepEqual(state.data,Uint8Array.from([3,0]));
  assert.equal(receiver.decode(diagnostic,false),null,'duplicate diagnostics are still dropped');
});

test('movement acknowledgements and input batches cannot supersede reliable gameplay events',()=>{
 for(const op of [201,202]){
  const sender=new MatchSequence(),receiver=new MatchSequence();
  const event=sender.encode(Uint8Array.from([3,0]));
  const movement=sender.encode(Uint8Array.from([op,0]));
  assert.ok(receiver.decode(movement,false));
  assert.equal(receiver.decode(event,true)?.staleState,false);
  assert.equal(receiver.decode(movement,false),null);
 }
});
