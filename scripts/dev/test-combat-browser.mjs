// Run with PB_PLAYWRIGHT_MODULE pointing to an installed Playwright index.mjs.
// Records rendered online combat against an authenticated local match fixture.
import {spawn} from 'node:child_process';
import {mkdir,writeFile,open,readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
const root=fileURLToPath(new URL('../..',import.meta.url));
const out=path.resolve(process.env.PB_MOVE_EVIDENCE??path.join(root,'.audit/game-verify/combat-'+new Date().toISOString().replaceAll(':','-')));
await mkdir(out,{recursive:true});
const {chromium}=await import(process.env.PB_PLAYWRIGHT_MODULE?pathToFileURL(process.env.PB_PLAYWRIGHT_MODULE).href:'playwright');
const children=[],handles=[];
async function start(name,args){const h=await open(path.join(out,name+'.log'),'w');handles.push(h);const p=spawn(process.execPath,args,{cwd:root,env:{...process.env,PB_VITE_HMR:'0'},stdio:['ignore',h.fd,h.fd]});children.push(p);}
async function until(f){for(let i=0;i<200;i++){try{if(await f())return;}catch{}await new Promise(r=>setTimeout(r,100));}throw Error('local fixture not ready');}
const touchEntry=process.env.PB_MOVE_TOUCH==='1';
let browser,context,page;const errors=[],actions=[];
try{
 await start('vite',['node_modules/vite/bin/vite.js','--host','127.0.0.1','--port','18016','--strictPort']);
 await start('fixture',['--experimental-transform-types','--no-warnings','server/test/combat-browser.fixture.ts']);
 await until(async()=>{const r=await fetch('http://127.0.0.1:18016');return r.ok&&(await(await fetch('http://127.0.0.1:18017/session')).json()).ready;});
 browser=await chromium.launch({headless:process.env.PB_MOVE_HEADED!=='1',args:['--window-size=1280,720','--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-dev-shm-usage']});
 context=await browser.newContext({viewport:{width:1280,height:720},hasTouch:true,recordVideo:{dir:out,size:{width:1280,height:720}}});page=await context.newPage();
 const html=(await readFile(path.join(root,'index.html'),'utf8')).replace('<script type="module" src="/src/boot.ts"></script>','');
 const entry=path.join(out,'entry.html');await writeFile(entry,html);
 page.on('pageerror',e=>errors.push(e.message));page.on('requestfailed',r=>console.log('request failed',r.url(),r.failure()?.errorText));page.on('console',m=>{if(m.type()==='error')console.log('browser',m.text());});
 await page.goto('http://127.0.0.1:18016/'+path.relative(root,entry));
 const setup=await(await fetch('http://127.0.0.1:18017/session')).json();
 await page.evaluate(async({session})=>{
  const {PbBattleNet}=await import('/src/net/battle.ts');const {startGame}=await import('/src/main.ts');
  const net=new PbBattleNet({session,roster:[],serverUrl:'ws://127.0.0.1:18017'});await net.connect();net.setRespawnCount(1);
  const events=[];net.onCombatEvent(e=>events.push(e));
  const handle=await startGame({net,map:'nstation',localTeam:1,localName:'Authority test',botCount:0,match:{countdown:0,killLimit:99,timeLimit:600}});
  window.__pbCombatVerify={net,handle,events};
 },setup);
 await page.mouse.move(640,360);await page.getByRole('button',{name:/^(Click|Tap) to play$/}).tap();await page.waitForTimeout(2200);
 const cdp=await context.newCDPSession(page);
 async function fire(ms){const b=await page.getByRole('button',{name:'Fire',exact:true}).boundingBox();assert.ok(b);await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:b.x+b.width/2,y:b.y+b.height/2}]});await page.waitForTimeout(ms);await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
 const read=()=>page.evaluate(()=>({feet:window.__pb.player.sim.feet(true),yaw:window.__pb.player.yaw,pitch:window.__pb.player.pitch,hud:window.__pb.weapons.getState(),events:window.__pbCombatVerify.events}));
 const session=await(await fetch('http://127.0.0.1:18017/session')).json();
 const initial=await read();await page.screenshot({path:path.join(out,'before.png')});
 // Aim using normal mouse movement; read-only camera observations determine the relative move.
 const aim=await page.evaluate(center=>{const g=window.__pb,eye=g.player.eyePosition(g.player.velocity.clone()),{lookScale}=window.__pbSettings??{};return{eye:{x:eye.x,y:eye.y,z:eye.z},yaw:g.player.yaw,pitch:g.player.pitch};},session.prop.center);
 const {k}=await page.evaluate(async()=>{const s=await import('/src/gameplay/settings.ts');return{k:s.lookScale(s.getSettings())};});
 const dx=session.prop.center[0]-aim.eye.x,dz=session.prop.center[2]-aim.eye.z,desiredPitch=Math.atan2(session.prop.center[1]-aim.eye.y,Math.hypot(dx,dz));
 const desiredYaw=Math.atan2(-dx,-dz);let mouseX=640-Math.atan2(Math.sin(desiredYaw-aim.yaw),Math.cos(desiredYaw-aim.yaw))/k,mouseY=360-(desiredPitch-aim.pitch)/k;
 await page.mouse.move(mouseX,mouseY,{steps:8});await page.waitForTimeout(300);
 actions.push({action:'fire at billboard',time:Date.now(),state:await read()});
 await fire(900);await page.waitForTimeout(700);
 const afterFire=await read(),serverFire=await(await fetch('http://127.0.0.1:18017/state')).json();
 await writeFile(path.join(out,'fire.json'),JSON.stringify({initial,aim,desiredPitch,desiredYaw,afterFire,serverFire},null,2));
 await page.screenshot({path:path.join(out,'after-fire.png')});
 assert.ok(serverFire.props.broken.includes(0),'server broke the real billboard');
 assert.ok(serverFire.combat.items.find(i=>i.weapon===103037).ammo<initial.hud.ammo,'server charged ammo');
 actions.push({action:'reload',time:Date.now()});await page.keyboard.press('r');await page.waitForTimeout(3500);
 const reloaded=await read(),serverReload=await(await fetch('http://127.0.0.1:18017/state')).json();
 assert.equal(serverReload.combat.items.find(i=>i.weapon===103037).ammo,30,'server reload completed');
 await page.screenshot({path:path.join(out,'reloaded.png')});
 actions.push({action:'select primary and drop weapon',time:Date.now()});
 await page.keyboard.press('1');await page.waitForTimeout(1200);await page.keyboard.press('g');await page.waitForTimeout(900);
 const dropped=await(await fetch('http://127.0.0.1:18017/state')).json();
 await writeFile(path.join(out,'dropped.json'),JSON.stringify(dropped,null,2));
 assert.ok(dropped.drops.some(d=>!d.taken&&d.ammo?.weapon===103037),'server owns the dropped weapon');
 assert.ok(!dropped.combat.items.some(i=>i.weapon===103037),'drop removes server inventory');
 await page.mouse.move(640,700);await page.waitForTimeout(250);
 await page.screenshot({path:path.join(out,'dropped.png')});
 actions.push({action:'walk toward drop for automatic pickup',time:Date.now()});
 await page.keyboard.down('w');await page.waitForTimeout(250);await page.keyboard.up('w');await page.waitForTimeout(1200);
 const picked=await(await fetch('http://127.0.0.1:18017/state')).json();
 await writeFile(path.join(out,'picked.json'),JSON.stringify(picked,null,2));
 assert.ok(picked.combat.items.some(i=>i.weapon===103037),'server validated automatic pickup');
 await page.screenshot({path:path.join(out,'picked.png')});
 await page.mouse.move(640,330);await page.waitForTimeout(250);
 actions.push({action:'select grenade and release throw',time:Date.now()});await page.keyboard.press('4');await page.waitForTimeout(1100);await fire(400);await page.waitForTimeout(1200);
 await page.screenshot({path:path.join(out,'grenade.png')});await page.waitForTimeout(9000);
 const thrown=await read();assert.ok(thrown.events.some(e=>e.kind==='projectile'&&e.phase==='spawn'),'server spawned projectile');assert.ok(thrown.events.some(e=>e.kind==='projectile'&&e.phase==='explode'),'server detonated projectile');
 await page.screenshot({path:path.join(out,'after-explosion.png')});
 const final=await(await fetch('http://127.0.0.1:18017/finish',{method:'POST'})).json();
 await writeFile(path.join(out,'results.json'),JSON.stringify({actions,initial,afterFire,reloaded,thrown,serverFire,serverReload,errors,...final},null,2));assert.deepEqual(errors,[]);
 console.log('PASS online Player: server props, ammo/reload, drop/pickup and projectile simulation. Evidence: '+out);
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
