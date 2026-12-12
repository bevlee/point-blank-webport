// Run with PB_PLAYWRIGHT_MODULE pointing to an installed Playwright index.mjs.
// Records the rendered Player using authenticated server movement, delayed/lossy inputs and prediction.
import {spawn} from 'node:child_process';
import {mkdir,writeFile,open} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
const root=fileURLToPath(new URL('../..',import.meta.url));
const out=path.resolve(process.env.PB_MOVE_EVIDENCE??path.join(root,'.audit/game-verify/authority-'+new Date().toISOString().replaceAll(':','-')));
await mkdir(out,{recursive:true});
const {chromium}=await import(process.env.PB_PLAYWRIGHT_MODULE?pathToFileURL(process.env.PB_PLAYWRIGHT_MODULE).href:'playwright');
const children=[],handles=[];
async function start(name,args){const h=await open(path.join(out,name+'.log'),'w');handles.push(h);const p=spawn(process.execPath,args,{cwd:root,env:{...process.env,PB_VITE_HMR:'0'},stdio:['ignore',h.fd,h.fd]});children.push(p);}
async function until(f){for(let i=0;i<200;i++){try{if(await f())return;}catch{}await new Promise(r=>setTimeout(r,100));}throw Error('local fixture not ready');}
const touchEntry=process.env.PB_MOVE_TOUCH==='1';
let browser,context,page;const errors=[],actions=[];
try{
 await start('vite',['node_modules/vite/bin/vite.js','--host','127.0.0.1','--port','18016','--strictPort']);
 await start('fixture',['--experimental-transform-types','--no-warnings','server/test/playerMovement-browser.fixture.ts']);
 await until(async()=>{const r=await fetch('http://127.0.0.1:18016');return r.ok&&(await(await fetch('http://127.0.0.1:18017/session')).json()).ready;});
 browser=await chromium.launch({headless:process.env.PB_MOVE_HEADED!=='1',args:['--window-size=1280,720','--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-dev-shm-usage']});
 context=await browser.newContext({viewport:{width:1280,height:720},hasTouch:touchEntry,recordVideo:{dir:out,size:{width:1280,height:720}}});
 page=await context.newPage();
 await page.addInitScript(()=>{
  window.__pbLockEvents=[];
  const original=Element.prototype.requestPointerLock;
  Element.prototype.requestPointerLock=function(options){
   window.__pbLockEvents.push({event:'request',options});
   const result=original.call(this,options);
   if(result?.then)result.then(()=>window.__pbLockEvents.push({event:'resolved'}),e=>window.__pbLockEvents.push({event:'rejected',name:e.name,message:e.message}));
   return result;
  };
  document.addEventListener('pointerlockchange',()=>window.__pbLockEvents.push({event:'change',locked:!!document.pointerLockElement}));
 });
 page.on('pageerror',e=>errors.push(e.message));
 await page.goto('http://127.0.0.1:18016/?play&bots=0&map=library');
 await page.waitForFunction(()=>!!window.__pb?.player,{timeout:90000});
 await page.evaluate(async()=>{
  const {session}=await(await fetch('http://127.0.0.1:18017/session')).json();
  const {PbBattleNet}=await import('/src/net/battle.ts');const {MovePrediction}=await import('/src/gameplay/movePrediction.ts');
  const net=new PbBattleNet({session,roster:[],serverUrl:'ws://127.0.0.1:18017'});await net.connect();net.setRespawnCount(1);
  const player=window.__pb.player;
  let sent=0,received=0;
  const prediction=new MovePrediction(bytes=>{if(++sent%5)setTimeout(()=>net.sendMovement(bytes),70);},()=>player.commitMovement());
  net.onMovement(state=>{received++;setTimeout(()=>prediction.receive(state),70);});
  player.prediction=prediction;
  const timer=setInterval(()=>{
   const f=player.sim.feet(true);
   net.sendState({id:'slot3',name:'test',team:1,pos:[f.x,f.y,f.z],vel:[player.sim.vel.x,player.sim.vel.y,player.sim.vel.z],yaw:player.yaw,pitch:player.pitch,crouch:player.isCrouching(),alive:true,hp:100,weapon:'AUG A3',weaponId:103037,firing:false,t:Date.now()});
  },40);
  window.__pbMoveVerify={net,prediction,timer,stats:()=>({sent,received,corrections:prediction.corrections,lastError:prediction.lastError})};
 });
 await page.bringToFront();
 const enter=page.getByRole('button',{name:/^(Click|Tap) to play$/});
 if(touchEntry){await enter.tap();await page.waitForFunction(()=>document.getElementById('blocker')?.classList.contains('hidden'));}
 else{await enter.click();await page.waitForFunction(()=>document.pointerLockElement!==null,{},{timeout:5000});}await page.waitForTimeout(2500);
 await page.screenshot({path:path.join(out,'before.png')});
 const position=()=>page.evaluate(()=>{const p=window.__pb.player;const f=p.getFeet({set(x,y,z){return{x,y,z}}});return{...f,grounded:p.isGrounded(),crouching:p.isCrouching()};});
 actions.push({action:'start',time:Date.now(),position:await position()});
 async function hold(key,ms){actions.push({action:'down '+key,time:Date.now()});await page.keyboard.down(key);await page.waitForTimeout(ms);await page.keyboard.up(key);actions.push({action:'up '+key,time:Date.now(),position:await position()});}
 await hold('w',1800);await hold('a',700);await hold('Space',100);await page.waitForTimeout(1000);
 await page.screenshot({path:path.join(out,'after-jump.png')});
 await hold('ControlLeft',800);actions.push({action:'down ShiftLeft',time:Date.now()});await page.keyboard.down('ShiftLeft');await hold('s',900);await page.keyboard.up('ShiftLeft');await hold('d',700);await page.waitForTimeout(300);
 const pausedAt=await position();await page.keyboard.press('Escape');
 await hold('w',500);const pausedEnd=await position();
 assert.ok(Math.hypot(pausedAt.x-pausedEnd.x,pausedAt.z-pausedEnd.z)<.01,'menu blocks movement');
 await page.screenshot({path:path.join(out,'paused.png')});await page.keyboard.press('Escape');
 await page.screenshot({path:path.join(out,'after.png')});
 const final=await position();
 // A malicious local teleport is corrected; it never changes the server's state.
 await until(async()=>{
  const {state}=await(await fetch('http://127.0.0.1:18017/state')).json();
  return Math.hypot(state.state[3],state.state[5])<.001;
 });
 await page.waitForTimeout(300);
 const serverBefore=await(await fetch('http://127.0.0.1:18017/state')).json();
 await page.evaluate(()=>window.__pb.player.sim.teleportFeet(900,100,900));
 await page.waitForTimeout(1500);
 const corrected=await position(),serverAfter=await(await fetch('http://127.0.0.1:18017/state')).json();
 await writeFile(path.join(out,'teleport.json'),JSON.stringify({corrected,serverBefore,serverAfter},null,2));
 assert.ok(Math.hypot(corrected.x-900,corrected.z-900)>100,'local teleport corrected');
 assert.ok(Math.hypot(serverAfter.state.state[0]-serverBefore.state.state[0],serverAfter.state.state[2]-serverBefore.state.state[2])<.1,'server ignored teleport');
 await page.screenshot({path:path.join(out,'corrected.png')});
 const stats=await page.evaluate(()=>{const v=window.__pbMoveVerify;clearInterval(v.timer);return v.stats();});
 await page.waitForTimeout(300);
 const result=await(await fetch('http://127.0.0.1:18017/finish',{method:'POST'})).json();
 await writeFile(path.join(out,'results.json'),JSON.stringify({touchEntry,actions,final,corrected,serverBefore,serverAfter,stats,errors,...result},null,2));
 assert.deepEqual(errors,[]);
 assert.ok(stats.sent>20&&stats.received>20,'authenticated movement inputs and snapshots exchanged');
 assert.ok(stats.corrections>0,'prediction reconciled');
 const firstPosition=actions[0].position;
 assert.ok(actions.some(a=>a.position&&Math.hypot(a.position.x-firstPosition.x,a.position.z-firstPosition.z)>1),'keyboard inputs moved the player');
 assert.ok(actions.some(a=>a.position&&!a.position.grounded),'jump became airborne');
 assert.ok(actions.some(a=>a.position?.crouching),'crouch changed posture');
 console.log('PASS actual browser Player: server movement, prediction, packet loss and teleport correction. Evidence: '+out);
}catch(error){
 if(page)await page.screenshot({path:path.join(out,'failure.png')}).catch(()=>{});
 await writeFile(path.join(out,'failure.json'),JSON.stringify({message:String(error),errors,actions,browser:page?await page.evaluate(()=>({focused:document.hasFocus(),pointer:!!document.pointerLockElement,blocker:document.getElementById('blocker')?.className,final:window.__pb?.finalOn,lockEvents:window.__pbLockEvents})).catch(()=>null):null},null,2));
 throw error;
}finally{
 if(context)await context.close();if(browser)await browser.close();
 for(const p of children)p.kill('SIGTERM');
 await Promise.all(children.map(p=>p.exitCode!==null?Promise.resolve():new Promise(resolve=>p.once('exit',resolve))));
 for(const h of handles)await h.close();
}
