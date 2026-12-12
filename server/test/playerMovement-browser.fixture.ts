// Local-only browser verification fixture. Starts an authenticated match link without accounts or a database.
import http from 'node:http';
import { listenMatch, matchEnd, matchHooks, matchKey, matchOpen, matchRespawn, matchMovementOf } from '../src/match/serverMatch.ts';
import { mintMatchTicket } from '../src/web/matchTicket.ts';
const uid=0x100007,seed=(3<<20)|4,key=matchKey(uid,seed),logs:string[]=[];
const session={uniqueRoomId:uid,roomSeed:seed,slot:3,accountId:1,signalTicket:mintMatchTicket(key,3,1n)};
matchHooks.allow=(k,slot,pid)=>k===key&&slot===3&&pid===1n;
matchHooks.leader=()=>3;
matchOpen(uid,seed,{barefistOnly:false},line=>logs.push(line));
matchRespawn(uid,seed,{slot:3,respawnCount:1,accountId:1,weapons:{primary:103037,secondary:202022,melee:301001,explosive:407001,special:0}});
const server=http.createServer((req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','http://127.0.0.1:18016');res.setHeader('Content-Type','application/json');
  if(req.url==='/session')res.end(JSON.stringify({session,ready:!!matchMovementOf(uid,seed,3)}));
  else if(req.url==='/state')res.end(JSON.stringify({state:matchMovementOf(uid,seed,3)}));
  else if(req.url==='/finish'&&req.method==='POST'){matchEnd(uid,seed);res.end(JSON.stringify({logs}));}
  else{res.statusCode=404;res.end('{}');}
});
const stop=listenMatch(server,line=>logs.push(line));
server.listen(18017,'127.0.0.1',()=>console.log('movement browser fixture ready'));
const close=()=>{matchEnd(uid,seed);stop();server.close();};
process.once('SIGTERM',close);process.once('SIGINT',close);
