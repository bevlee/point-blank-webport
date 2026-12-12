import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { pool } from '../src/db.ts';
import { data } from '../src/shared/data.ts';
import { endBattleByCommand } from '../src/game/roomHandlers.ts';
import { parseMyInfoRecord } from '../../src/net/metaGame.ts';
import { MT } from '../src/game/progress.ts';
import { newStat } from '../src/shared/models.ts';
import { Account } from '../src/shared/account.ts';
import { GameClient, gameStates, acceptGame, onlineAccounts, onClose, handleUserEnter, DISCONNECT_GRACE_MS } from '../src/game/gameServer.ts';
import { ChannelModel, GameServerState } from '../src/game/channel.ts';
import { RoomModel, RoomState, SlotState } from '../src/game/roomModel.ts';
import { TcpSession } from '../src/net/tcpSession.ts';
import { PacketReader, PacketWriter } from '../../src/net/packet.ts';
import { mintEnterTicket } from '../src/web/matchTicket.ts';
import { coreDeath } from './fakeRoom.ts';
import { WebSocketServer } from 'ws';
import { WsSocket } from '../src/web/wsSocket.ts';
import { GameClient as BrowserGameClient } from '../../src/net/gameClient.ts';
import { enterTickets } from '../../src/net/connection.ts';

const statements: string[] = [];
const query = mock.method(pool, 'query', async (sql: unknown) => { statements.push(String(sql)); return { rows: [] }; });
after(() => query.mock.restore());
let nextPid = 80000n;
function fixture() {
  const channel = new ChannelModel(); channel.id = 0; channel.serverId = 1;
  const state = new GameServerState({id:1,channelPlayers:100,maxPlayers:100}, [channel]);
  const room = new RoomModel(3, channel, {
    getAccount: id => onlineAccounts.get(id) ?? null,
    send: () => {}, updateStatus: async () => {},
  });
  channel.rooms.push(room); room.state = RoomState.BATTLE; room.roomType = 4; room.mapId = 4; room.generateSeed();
  const sockets: net.Socket[] = [];
  const sent: Uint8Array[] = [];
  function client(id: number) {
    const c = new GameClient(state), sock = new net.Socket(); sockets.push(sock);
    c.session = new TcpSession(sock, id, { firstPacketIds:null, onPacket:()=>{}, onClose:()=>{} });
    mock.method(c.session, 'send', (bytes: Uint8Array) => { sent.push(bytes); });
    mock.method(c.session, 'sendText', () => {});
    state.clients.set(id,c);
    return c;
  }
  const accounts = Array.from({length:4}, (_,slot) => {
    const p = new Account(); p.playerId = ++nextPid; p.username = `U${p.playerId}`; p.nickname = p.username;
    p.channelId = 0; p.serverId = 1; p.room = room; p.slotId = slot; p.isOnline = true;
    p.status.serverId = 1; p.status.channelId = 0; p.status.roomId = 3;
    const c = client(slot+1); c.player = p; p.connection = c; p.session = {sessionId:slot+1,playerId:p.playerId};
    channel.players.push(p.session);
    room.slots[slot].playerId = p.playerId; room.slots[slot].state = SlotState.BATTLE;
    onlineAccounts.set(p.playerId,p);
    return {p,c};
  });
  const disconnect = async (slot:number) => {const c=accounts[slot].c;c.session.closed=true;await onClose(c,true);};
  const resume = async (slot:number,id=10) => {
    const p=accounts[slot].p,c=client(id);
    Object.assign(c.session.sock,{enterTicket:mintEnterTicket(p.playerId)});
    const body=new PacketWriter().writeC(p.username.length).writeS(p.username,p.username.length).writeQ(p.playerId).toBytes();
    await handleUserEnter(c,new PacketReader(body));
    return c;
  };
  return {room,channel,state,accounts,disconnect,resume,sent,async cleanup(){
    for(let i=0;i<accounts.length;i++) {
      const {p}=accounts[i];
      if(p.connection===null && p.room) await resume(i,20+i);
      onlineAccounts.delete(p.playerId);
    }
    room.stopTimers();for(const sock of sockets)sock.destroy();
  }};
}

test('full Game disconnect retains the scoring slot for exactly 30 seconds', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(),{p}=f.accounts[1];
  try {
    await f.disconnect(1);
    assert.equal(p.connection,null);
    assert.equal(onlineAccounts.get(p.playerId),p);
    t.mock.timers.tick(DISCONNECT_GRACE_MS-1);
    assert.equal(f.room.slots[1].playerId,p.playerId);
    coreDeath(f.room,0,1);
    assert.equal(f.room.slots[0].allKills,1,'the attacker earns the kill during grace');
    t.mock.timers.tick(1);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(f.room.slots[1].playerId,0n);
    assert.equal(onlineAccounts.has(p.playerId),false);
    assert.equal(f.room.slots[0].allKills,1,'removal does not undo the confirmed kill');
  } finally {await f.cleanup();}
});

test('authenticated Game reconnect reuses the account, slot and death state; old timeout cannot remove it', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(),{p,c:old}=f.accounts[1];
  try {
    await f.disconnect(1);
    coreDeath(f.room,0,1);
    const deathState=f.room.slots[1].deathState;
    t.mock.timers.tick(29_000);
    const replacement=await f.resume(1);
    assert.equal(replacement.player,p);
    assert.equal(p.connection,replacement);
    assert.equal(p.room,f.room);
    assert.equal(f.room.slots[1].deathState,deathState);
    assert.equal(f.channel.players.filter(s=>s.playerId===p.playerId).length,1);
    assert.equal(f.channel.players.find(s=>s.playerId===p.playerId)?.sessionId,10);
    await onClose(old,true);
    t.mock.timers.tick(31_000);
    assert.equal(onlineAccounts.get(p.playerId),p);
    assert.equal(f.room.slots[1].playerId,p.playerId);
  } finally {await f.cleanup();}
});


test('native soft logout cannot bypass the damageable reconnect window', async () => {
  const f=fixture(),{p,c}=f.accounts[1];
  try {
    c.session.closed=true;
    await onClose(c,false);
    assert.equal(onlineAccounts.get(p.playerId),p);
    assert.equal(p.room,f.room);
    assert.equal(p.connection,null);
    coreDeath(f.room,0,1);
    assert.equal(f.room.slots[0].allKills,1);
  } finally {await f.cleanup();}
});

test('real Game WebSocket client reconnects to its retained server account', async () => {
  const f=fixture(),{p}=f.accounts[1];
  const previous=gameStates.get(1);
  gameStates.set(1,f.state);
  const server=new WebSocketServer({port:0,host:'127.0.0.1'});
  server.on('connection',(ws,request)=>acceptGame(1,new WsSocket(ws,request.socket.remoteAddress) as unknown as net.Socket));
  await new Promise<void>(resolve=>server.on('listening',resolve));
  const address=server.address();
  assert.ok(address && typeof address!=='string');
  const browser=new BrowserGameClient('game1',`ws://127.0.0.1:${address.port}`);
  enterTickets.set(p.playerId,mintEnterTicket(p.playerId));
  const until=async (probe:()=>boolean) => {
    const deadline=Date.now()+3000;
    while(!probe()) {assert.ok(Date.now()<deadline,'server observes connection change');await new Promise(r=>setTimeout(r,10));}
  };
  try {
    await f.disconnect(1);
    await browser.enter(p.username,p.playerId,1);
    assert.equal(browser.conn.gameResumed,true);
    const first=p.connection;
    for(const ws of server.clients)ws.terminate();
    await until(()=>p.connection===null);
    await browser.reconnectBattle();
    assert.equal(browser.conn.gameResumed,true);
    assert.notEqual(p.connection,first);
    assert.equal(onlineAccounts.get(p.playerId),p);
    assert.equal(f.room.slots[1].playerId,p.playerId);
  } finally {
    f.room.state=RoomState.READY;
    browser.conn.onClose=null;browser.conn.close();
    for(const ws of server.clients)ws.terminate();
    await until(()=>p.connection===null);
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await f.cleanup();
    enterTickets.delete(p.playerId);
    if(previous)gameStates.set(1,previous);else gameStates.delete(1);
  }
});


test('disconnect expiry saves earned stats and active quest progress before releasing the slot', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(),{p}=f.accounts[0],s=f.room.slots[0],cards=data.missionCards;
  const start=statements.length;
  try {
    data.missionCards=[{missionId:9998,cardBasicId:0,missionBasicId:0,arrayIdx:0,flag:15,missionLimit:5,missionType:MT.KILL,mapId:0,weaponReq:0,weaponReqId:0}];
    p.statistic.basic=newStat('basic');p.statistic.season=newStat('season');
    p.mission.at(0).cardSetId=9998;s.missions=p.mission.clone();
    coreDeath(f.room,0,1);
    assert.equal(s.missions.current.progress[0],1);
    await f.disconnect(0);
    t.mock.timers.tick(DISCONNECT_GRACE_MS);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(p.room,null);
    assert.equal(p.mission.current.progress[0],1);
    assert.equal(p.statistic.basic.killsCount,1);
    assert.equal(p.statistic.season.killsCount,1);
    assert.equal(p.statistic.basic.escapesCount,1);
    assert.equal(p.statistic.basic.matchWins,0);
    assert.equal(p.statistic.basic.matchDraws,0);
    assert.equal(s.missions,null);
    const writes=statements.slice(start);
    assert.ok(writes.some(sql=>sql.includes("INSERT INTO player_mission_slots")));
    assert.ok(writes.some(sql=>sql.includes("UPDATE player_stat_basics")));
    assert.ok(writes.some(sql=>sql.includes("UPDATE player_stat_seasons")));
  } finally {data.missionCards=cards;await f.cleanup();}
});


test('match completion updates saved counters, win quests and the existing profile packet once', async () => {
  const f=fixture(),{p}=f.accounts[0],s=f.room.slots[0],cards=data.missionCards;
  try {
    data.missionCards=[{missionId:9997,cardBasicId:0,missionBasicId:0,arrayIdx:0,flag:15,missionLimit:3,missionType:MT.WIN,mapId:0,weaponReq:0,weaponReqId:0}];
    p.statistic.basic=newStat('basic');p.statistic.season=newStat('season');
    p.mission.at(0).cardSetId=9997;s.missions=p.mission.clone();
    coreDeath(f.room,0,1);
    endBattleByCommand(f.room);
    assert.equal(p.statistic.basic.killsCount,1);
    assert.equal(p.statistic.basic.matchWins,1);
    assert.equal(p.statistic.basic.matches,1);
    assert.equal(p.mission.current.progress[0],1);
    const records=f.sent.filter(b=>(b[0]|b[1]<<8)===2369).map(b=>parseMyInfoRecord(new PacketReader(b,2)));
    assert.ok(records.some(record=>record.total.kills===1 && record.total.wins===1 && record.season.kills===1));
    endBattleByCommand(f.room);
    assert.equal(p.statistic.basic.killsCount,1);
    assert.equal(p.statistic.basic.matchWins,1);
    assert.equal(p.mission.current.progress[0],1);
  } finally {data.missionCards=cards;await f.cleanup();}
});
