// Run with PB_PLAYWRIGHT_MODULE pointing to an installed Playwright index.mjs.
// Starts a local game + authenticated test match, records real keyboard inputs, and checks server replay logs.
import {spawn} from 'node:child_process';
import {mkdir,writeFile,open} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
const root=fileURLToPath(new URL('../..',import.meta.url));
const out=path.resolve(process.env.PB_MOVE_EVIDENCE??path.join(root,'.audit/game-verify/movement-'+new Date().toISOString().replaceAll(':','-')));
await mkdir(out,{recursive:true});
const {chromium}=await import(process.env.PB_PLAYWRIGHT_MODULE?pathToFileURL(process.env.PB_PLAYWRIGHT_MODULE).href:'playwright');
const children=[],handles=[];
async function start(name,args){const h=await open(path.join(out,name+'.log'),'w');handles.push(h);const p=spawn(process.execPath,args,{cwd:root,env:{...process.env,PB_VITE_HMR:'0',PB_MOVE_SHADOW:'1'},stdio:['ignore',h.fd,h.fd]});children.push(p);}
async function until(f){for(let i=0;i<200;i++){try{if(await f())return;}catch{}await new Promise(r=>setTimeout(r,100));}throw Error('local fixture not ready');}
const touchEntry=process.env.PB_MOVE_TOUCH==='1';
let browser,context,page;const errors=[],actions=[];
try{
 await start('vite',['node_modules/vite/bin/vite.js','--host','127.0.0.1','--port','18016','--strictPort']);
 await start('fixture',['--experimental-transform-types','--no-warnings','server/test/moveShadow-browser.fixture.ts']);
 await until(async()=>{const r=await fetch('http://127.0.0.1:18016');return r.ok&&(await(await fetch('http://127.0.0.1:18017/session')).json()).ready;});
 browser=await chromium.launch({headless:process.env.PB_MOVE_HEADED!=='1',args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-dev-shm-usage']});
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
  const {PbBattleNet}=await import('/src/net/battle.ts');const {MoveTraceRecorder}=await import('/src/net/moveTrace.ts');
  const net=new PbBattleNet({session,roster:[],serverUrl:'ws://127.0.0.1:18017'});await net.connect();
  const trace=new MoveTraceRecorder(session.slot,bytes=>net.sendMoveTrace(bytes));
  window.__pb.player.trace=trace;
  window.__pbMoveVerify={net,trace,timer:setInterval(()=>trace.tick(),100)};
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
 await page.evaluate(()=>{const v=window.__pbMoveVerify;v.trace.flush();clearInterval(v.timer);});
 await page.waitForTimeout(300);
 const result=await(await fetch('http://127.0.0.1:18017/finish',{method:'POST'})).json();
 await writeFile(path.join(out,'results.json'),JSON.stringify({touchEntry,actions,final,errors,...result},null,2));
 assert.deepEqual(errors,[]);
 const summary=result.logs.find(l=>l.includes('move shadow (match):'));
 assert.ok(summary,'server received actual browser movement traces');
 assert.match(summary,/within 1 mm 100\.0%/);
 const firstPosition=actions[0].position;
 assert.ok(actions.some(a=>a.position&&Math.hypot(a.position.x-firstPosition.x,a.position.z-firstPosition.z)>1),'keyboard inputs moved the player');
 assert.ok(actions.some(a=>a.position&&!a.position.grounded),'jump became airborne');
 assert.ok(actions.some(a=>a.position?.crouching),'crouch changed posture');
 console.log('PASS actual browser Player: authenticated movement traces replay within 1 mm. Evidence: '+out);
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
