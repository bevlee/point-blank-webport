import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, symlink, readlink, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { bootstrapAssets } from './bootstrap-assets.mjs';

test('downloads verified assets, preserves aliases, replaces stale files and fails closed on corruption', async () => {
 const root=await mkdtemp(path.join(tmpdir(),'pb-assets-test-'));let body;
 const server=createServer((req,res)=>{res.writeHead(200);res.end(body);});
 try {
  const source=path.join(root,'source'),target=path.join(root,'target');
  for(const folder of ['maps/nstation','portable/weapons'])await mkdir(path.join(source,folder),{recursive:true});
  await writeFile(path.join(source,'maps/index.json'),JSON.stringify([{id:'nstation'}]));
  for(const file of ['maps/nstation/visual.glb','maps/nstation/collision.glb','portable/weapons/weapons.json']) await writeFile(path.join(source,file),'fixture');
  await symlink('portable',path.join(source,'cross'));
  const archive=path.join(root,'assets.tar.gz');execFileSync('tar',['-czf',archive,'-C',source,'.']);body=await readFile(archive);
  const sha256=createHash('sha256').update(body).digest('hex');
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const url=`http://127.0.0.1:${server.address().port}/archive`;
  await mkdir(target);await writeFile(path.join(target,'stale'),'old');
  const result=await bootstrapAssets({url,sha256,directory:target});assert.equal(result.maps,1);assert.equal(result.bytes,body.length);
  assert.equal(await readlink(path.join(target,'cross')),'portable');assert.equal(await readFile(path.join(target,'cross/weapons/weapons.json'),'utf8'),'fixture');
  assert.equal((await readdir(target)).includes('stale'),false);
  await bootstrapAssets({url,sha256,directory:target});
  await assert.rejects(bootstrapAssets({url,sha256:'0'.repeat(64),directory:target}),/checksum mismatch/);
  assert.deepEqual(await readdir(target),[]);
  await assert.rejects(bootstrapAssets({url:'http://untrusted.invalid/archive',sha256,directory:target}),/requires HTTPS/);
 } finally {await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});}
});
