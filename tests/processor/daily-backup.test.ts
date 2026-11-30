import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupChildEnvironment, runDailyBackup } from '../../src/processor/daily-backup.ts';

async function waitForFile(path:string,timeout=2000){const end=Date.now()+timeout;while(Date.now()<end){try{return await readFile(path,'utf8')}catch{}await new Promise((r)=>setTimeout(r,10));}throw new Error(`Timed out waiting for ${path}`);}
async function expectDead(pid:number){let alive=true;for(let i=0;i<100;i++){try{process.kill(pid,0);}catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH'){alive=false;break;}}await new Promise((r)=>setTimeout(r,20));}expect(alive).toBe(false);}

describe('daily backup process tree cleanup',()=>{
 it('passes only the required operator credentials to the backup child',()=>{
  expect(backupChildEnvironment({PATH:'/bin',HOME:'/tmp',CLOUDFLARE_ACCOUNT_ID:'acct',READER_BACKUP_ACCOUNT_ID:'acct',CLOUDFLARE_API_TOKEN:'operator-token',OPENAI_API_KEY:'model-secret',READER_PROCESSOR_TOKEN:'processor-secret'})).toEqual({PATH:'/bin',HOME:'/tmp',CLOUDFLARE_ACCOUNT_ID:'acct',READER_BACKUP_ACCOUNT_ID:'acct',CLOUDFLARE_API_TOKEN:'operator-token'});
 });
 it('kills npm-style descendants on timeout before recording the six-hour retry',async()=>{
  const root=await mkdtemp(join(tmpdir(),'reader-backup-timeout-'));try{
   const pidFile=join(root,'pids.json'),heartbeat=join(root,'heartbeat.txt');const controller=new AbortController();const delays:number[]=[];const statuses:string[]=[];
   const task=runDailyBackup(root,controller.signal,(x)=>statuses.push(x),{command:process.execPath,args:()=>[join(process.cwd(),'tests/processor/fixtures/long-backup-child.mjs'),pidFile,heartbeat],attemptTimeoutMs:180,termGraceMs:80,retryDelayMs:6*60*60*1000,wait:async(ms)=>{delays.push(ms);controller.abort();throw new Error('cancel retry wait');}});
   const pids=JSON.parse(await waitForFile(pidFile)) as {parent:number;descendant:number};await task;
   expect(statuses).toEqual(['backup_failed:retry_in_6h']);expect(delays).toEqual([6*60*60*1000]);
   await expectDead(pids.parent);await expectDead(pids.descendant);const before=await readFile(heartbeat);await new Promise((r)=>setTimeout(r,120));expect(await readFile(heartbeat)).toEqual(before);
  }finally{await rm(root,{recursive:true,force:true});}
 });

 it('waits for descendants to die on processor abort before returning',async()=>{
  const root=await mkdtemp(join(tmpdir(),'reader-backup-abort-'));try{
   const pidFile=join(root,'pids.json'),heartbeat=join(root,'heartbeat.txt');const controller=new AbortController();const statuses:string[]=[];const delays:number[]=[];
   const task=runDailyBackup(root,controller.signal,(x)=>statuses.push(x),{command:process.execPath,args:()=>[join(process.cwd(),'tests/processor/fixtures/long-backup-child.mjs'),pidFile,heartbeat],attemptTimeoutMs:5000,termGraceMs:80,wait:async(ms)=>{delays.push(ms);throw new Error('should not wait before first run');}});
   const pids=JSON.parse(await waitForFile(pidFile)) as {parent:number;descendant:number};controller.abort('shutdown');await task;
   expect(statuses).toEqual(['backup_cancelled']);expect(delays).toEqual([]);await expectDead(pids.parent);await expectDead(pids.descendant);
  }finally{await rm(root,{recursive:true,force:true});}
 });
});
