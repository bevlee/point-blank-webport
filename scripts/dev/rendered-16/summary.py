import json,os,statistics,glob,collections
s=json.load(open('status.json'))
def event(p): return collections.Counter((victim,killer) for _,victims,killer in p['deaths'] for victim in victims)
def kill(p): return collections.Counter((int(v.removeprefix('slot')),int(k.removeprefix('slot'))) for v,k,_ in p['kills'])
files=sorted(glob.glob('sample*.json'), key=lambda f:int(f[6:-5]))
# A player can already be respawning before the first post-countdown sample.
a=next(f for f in files if all(p['inputs'] > 0 for p in json.load(open(f))))
b=next(f for f in reversed(files) if not any(p['end'] for p in json.load(open(f))))
t0,t1=map(os.path.getmtime,[a,b]);dt=t1-t0
z=list(zip(json.load(open(a)),json.load(open(b))))
if os.environ.get("PB_RENDER_COUNT")=="1":
 first,last=[v["graphics"] for v in z[0]]
 dt=(last["last"]-first["last"])/1000
 ready=int(next(l.split()[0] for l in open("live7.log") if "TRACE 0 ready" in l))
 t0=(ready+first["last"]-first["first"])/1000
 t1=t0+dt
cpu=open('cpu7.log').read().splitlines()
samples=[(int(cpu[i]),int(cpu[i+1].split()[1]),int(cpu[i+7])) for i in range(0,len(cpu)-7,8) if t0<=int(cpu[i])<=t1]
result=dict(host='pb.bevsoft.com',revision=os.environ['PB_REVISION'],date_utc=os.environ['PB_DATE'],method='16 isolated Chromium contexts with authenticated guest profiles, scripted controls with WebGL, private 8v8 NStation, mixed UDP conditions',webtransport=open('live7.log').read().count('supports-unreliable'),ended=sum(p['end'] for p in s),scores=[p.get('score') for p in s],winners=[p.get('winner') for p in s],shots=sum(p['shots'] for p in s),hits=sum(len(p['hits']) for p in s),lethal=sum(h[2] for p in s for h in p['hits']),respawns=sum(p['spawns']-1 for p in s),death_counts=[len(p['acks']) for p in s],kill_counts=[len(p['kills']) for p in s],death_reports_agree=all(event(p)==event(s[0]) for p in s),callbacks_match_deaths=[event(p)==kill(p) for p in s],sample_seconds=round(dt,3),updates_per_player_per_second=[round((y['moves']-x['moves'])/dt,2) for x,y in z],median_tick_rate=round(statistics.median(y['tick']-x['tick'] for x,y in z)/dt,2),backend_cpu_cores=round((samples[-1][1]-samples[0][1])/(samples[-1][0]-samples[0][0])/1e6,3) if len(samples)>1 else None,peak_sampled_memory_MiB=round(max(x[2] for x in samples)/1048576,1) if samples else None,backend_samples=samples)
print({k:v for k,v in result.items() if k not in ['backend_samples','scores','winners']})
result['players']=s
result['method']='Production 8v8 NStation, 16 guest contexts in a single Chromium process using ANGLE Vulkan, 640x360 WebGL using startGame and local assets, scripted movement and combat drive network sends. Independent bidirectional UDP relays from spawn onward. Room and authentication connections unshaped. Jitter uniform +/- per direction, random drops per packet.'
result['relays']=rs=json.load(open('relay.json'))
result['groups']=[]
for i in range(0,16,4):
 g=s[i:i+4];r=rs[i:i+4]
 assert all(x['up'] and x['down'] for x in r)
 group=dict(slots=[p['slot'] for p in g],added_rtt_ms=r[0]['delay'],jitter_ms=r[0]['jitter'],loss_pct=r[0]['loss']*100,actual_loss_pct=round(100*sum(x['dropped'] for x in r)/sum(x['up']+x['down'] for x in r),2),median_recent_rtt_ms=statistics.median(v for p in g for v in p['rtt']),moves_per_s=round(statistics.mean(result['updates_per_player_per_second'][i:i+4]),2),shots=sum(p['shots'] for p in g),hits=sum(len(p['hits']) for p in g),kills_received=sum(len(p['kills']) for p in g),received_before_results=sum(p['atEnd']['killCount'] for p in g),connections=sum(p['connections'] for p in g))
 result['groups'].append(group);print(group)
result['lethal_shot_events']=result.pop('lethal')
result['post_test_health']=json.load(open('after.json'))
result['post_end_observation_ms']=3000
result['extra_transport_attempts']=sum(p['connections']-1 for p in s)
result['last_in_play']=json.load(open(b))
result['backend_sample_fields']=['unix_seconds','cpu_microseconds','memory_bytes']
gpu=[int(l.split()[1]) for l in open("gpu.log") if t0<=int(l.split()[0])<=t1]
n=int(os.environ.get("PB_RENDER_COUNT","16"))
assert [bool(p.get("graphics")) for p in s]==[i<n for i in range(16)]
result["method"]+=f" Rendered clients: {n}. Network-only clients: {16-n}."
height=int(os.environ.get("PB_HEIGHT","360"))
result["method"]=result["method"].replace("640x360",f"{height*16//9}x{height}")
if height>=1080:
 for player in s[:n]:
  g=player["graphics"]
  assert (g["width"],g["height"])==(height*16//9,height) and not g["dynamicRes"] and g["sizeMismatches"]==0, "wrong render size"
z=z[:n]
frames=[y['graphics']['frames']-x['graphics']['frames'] for x,y in z]
rates=[round(v/dt,2) for v in frames]
slow=[y['graphics'].get('slow',0)-x['graphics'].get('slow',0) for x,y in z]
result['rendering']=dict(client_fps=rates,median_fps=statistics.median(rates),total_frames=sum(frames),context_losses=sum(p['graphics']['lost'] for p in s[:n]),gpu_mean_percent=round(statistics.mean(gpu),1),slow_frames_over_100ms=sum(slow),triangles=sum(y['graphics']['triangles']-x['graphics']['triangles'] for x,y in z),sample_seconds=dt)
print(result['rendering'])

result['rendering']['max_frame_gap_ms']=max(p['graphics']['maxGap'] for p in s[:n])
result['rendering']['startup_ms']=int(next(l.split()[-1] for l in open('live7.log') if l.startswith('all rendering ')))
if n==1:
 x,y=z[0]
 gaps=sorted(json.load(open('gaps.json'))[x['graphics']['frames']-1:y['graphics']['frames']-1])
 assert len(gaps)==frames[0]
 result['rendering']['frame_time_ms']={str(q):round(gaps[round(q/100*(len(gaps)-1))],2) for q in (50,95,99,100)}
json.dump(result,open('rendered-16.json' ,'w'),indent=2)
assert len(s)==result['webtransport']==result['ended']==16, 'incomplete WebTransport match'
assert not result['rendering']['context_losses'] and min(frames)>0, 'rendering failed'
assert all(p['score']==s[0]['score'] for p in s) and all(p['hudScore']==p['score'] for p in s[:n]), 'score mismatch'
assert result['death_reports_agree'] and all(result['callbacks_match_deaths']), 'missing kill event'
assert all(p['atEnd']['killCount']==len(p['kills']) for p in s), 'late kill event'
assert result['post_test_health']['ok'], 'unhealthy after test'
