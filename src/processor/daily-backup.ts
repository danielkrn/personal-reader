import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';

const day = 24 * 60 * 60 * 1000;
const defaultRetryDelay = 6 * 60 * 60 * 1000;
export type BackupRunState='complete'|'failed'|'aborted';
export type DailyBackupOptions={command?:string;args?:(directory:string)=>string[];attemptTimeoutMs?:number;termGraceMs?:number;retryDelayMs?:number;intervalMs?:number;wait?:(ms:number,signal:AbortSignal)=>Promise<void>};
export function backupChildEnvironment(source:NodeJS.ProcessEnv=process.env):NodeJS.ProcessEnv{return Object.fromEntries(['PATH','HOME','CLOUDFLARE_ACCOUNT_ID','READER_BACKUP_ACCOUNT_ID','CLOUDFLARE_API_TOKEN'].flatMap((key)=>source[key]?[[key,source[key]!]]:[]));}
function abortableWait(ms:number,signal:AbortSignal):Promise<void>{return new Promise((resolveWait,reject)=>{if(signal.aborted)return reject(signal.reason);const timer=setTimeout(done,ms);function done(){signal.removeEventListener('abort',stop);resolveWait();}function stop(){clearTimeout(timer);signal.removeEventListener('abort',stop);reject(signal.reason);}signal.addEventListener('abort',stop,{once:true});});}
function groupExists(pid:number):boolean{try{process.kill(-pid,0);return true;}catch(error){return(error as NodeJS.ErrnoException).code==='EPERM';}}
function signalTree(pid:number,signal:'SIGTERM'|'SIGKILL'){
 if(process.platform==='win32'){const args=['/PID',String(pid),'/T',...(signal==='SIGKILL'?['/F']:[])];try{spawn('taskkill',args,{stdio:'ignore',windowsHide:true});}catch{}return;}
 try{process.kill(-pid,signal);}catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error;}
}
async function terminateTree(pid:number,graceMs:number,waitForExit:Promise<void>):Promise<void>{
 signalTree(pid,'SIGTERM');
 await Promise.race([waitForExit,new Promise<void>((resolveWait)=>setTimeout(resolveWait,graceMs))]);
 if(process.platform!=='win32'){
   if(groupExists(pid))signalTree(pid,'SIGKILL');
   await waitForExit;
   // Do not resolve/retry while a nested Wrangler/npm descendant can still touch the backup.
   const deadline=Date.now()+2_000;while(groupExists(pid)&&Date.now()<deadline){signalTree(pid,'SIGKILL');await new Promise((resolveWait)=>setTimeout(resolveWait,50));}
 }else await waitForExit;
}
function run(directory:string,signal:AbortSignal,options:DailyBackupOptions):Promise<BackupRunState>{
 const command=options.command??'npm';const args=options.args?.(directory)??['run','backup','--',directory];
 const env=options.command?process.env:backupChildEnvironment();
 return new Promise((resolveRun)=>{
  const child=spawn(command,args,{cwd:process.cwd(),env,stdio:'inherit',detached:process.platform!=='win32',windowsHide:true});
  let exitCode:number|null|undefined;let stopped=false;let reason:'timeout'|'abort'|undefined;let teardown:Promise<void>|undefined;let doneExit!:()=>void;const waitForExit=new Promise<void>((resolveExit)=>{doneExit=resolveExit;});
  let timeout:ReturnType<typeof setTimeout>|undefined;
  const finish=()=>{if(timeout)clearTimeout(timeout);signal.removeEventListener('abort',onAbort);resolveRun(reason==='abort'?'aborted':reason==='timeout'?'failed':exitCode===0?'complete':'failed');};
  const stop=(why:'timeout'|'abort')=>{if(stopped)return;stopped=true;reason=why;if(timeout)clearTimeout(timeout);signal.removeEventListener('abort',onAbort);if(child.pid)teardown=terminateTree(child.pid,options.termGraceMs??500,waitForExit).then(()=>{if(exitCode!==undefined)finish();});else finish();};
  const onAbort=()=>stop('abort');signal.addEventListener('abort',onAbort,{once:true});
  child.once('error',()=>{exitCode=1;doneExit();if(!stopped)finish();});
  child.once('exit',(code)=>{exitCode=code;doneExit();if(stopped){void teardown?.then(finish);}else finish();});
  if(signal.aborted){stop('abort');return;}
  timeout=setTimeout(()=>stop('timeout'),options.attemptTimeoutMs??30*60*1000);
 });
}
/** Writes at most one dated backup per day. A failed/timeout attempt waits six hours before retrying. */
export async function runDailyBackup(root:string,signal:AbortSignal,status:(message:string)=>void=()=>{},options:DailyBackupOptions={}):Promise<void>{
 const wait=options.wait??abortableWait;let delay=0;
 while(!signal.aborted){try{if(delay)await wait(delay,signal);}catch{return;}if(signal.aborted)return;
  const stamp=new Date().toISOString().slice(0,10);const result=await run(resolve(root,stamp),signal,options);
  if(result==='aborted'){status('backup_cancelled');return;}status(result==='complete'?`backup_complete:${stamp}`:'backup_failed:retry_in_6h');delay=result==='complete'?(options.intervalMs??day):(options.retryDelayMs??defaultRetryDelay);
 }
}
