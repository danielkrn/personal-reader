import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BackupTransport } from './backup.ts';
import type { RestoreTransport, StoredObject } from './restore.ts';
import { readWranglerConfig } from './config.ts';

type Config = { name?:string;compatibility_date?:string;d1_databases?:{binding:string;database_name:string;database_id:string;migrations_dir?:string}[];r2_buckets?:{binding:string;bucket_name:string}[] };
export async function withWranglerConfig(accountId:string,bucket:string,work:(configPath:string)=>Promise<void>,options:{includeD1?:boolean;configFile?:string}={}):Promise<void>{
  if(!/^[a-f0-9-]{16,64}$/i.test(accountId)||!/^[A-Za-z0-9_-]{1,64}$/.test(bucket))throw new Error('Invalid explicit Cloudflare account or R2 bucket identifier');
  const original=readWranglerConfig(await readFile(options.configFile??resolve('wrangler.jsonc'),'utf8')) as Config;
  const d1=options.includeD1===false?undefined:original.d1_databases?.[0];if(options.includeD1!==false&&(!d1||!d1.database_id||d1.database_id.includes('REPLACE_WITH')))throw new Error('Configure the source D1 database ID in wrangler.jsonc first');
  const context=await mkdtemp(join(tmpdir(),'personal-reader-wrangler-'));
  const configPath=join(context,'wrangler.jsonc');
  const config={name:original.name??'personal-reader-operator',compatibility_date:original.compatibility_date??'2026-06-10',account_id:accountId,...(d1?{d1_databases:[d1]}:{}),r2_buckets:[{binding:'ARTICLE_FILES',bucket_name:bucket}]};
  await writeFile(configPath,JSON.stringify(config));
  try{await work(configPath);}finally{await rm(context,{recursive:true,force:true});}
}
function invoke(configPath:string,...args:string[]):Buffer{return execFileSync('npx',['wrangler','--config',configPath,...args],{stdio:['ignore','pipe','pipe']});}
async function readRemoteObject(configPath:string,bucket:string,key:string):Promise<Uint8Array|null>{
  const temp=await mkdtemp(join(tmpdir(),'personal-reader-r2-get-'));const file=join(temp,'object');
  try{try{invoke(configPath,'r2','object','get',`${bucket}/${key}`,'--remote','--file',file);}catch(error){const e=error as NodeJS.ErrnoException&{stderr?:Buffer};const diagnostic=String(e.stderr??'');if(diagnostic.includes('The specified key does not exist.'))return null;throw new Error(`R2 read failed for ${key}: ${diagnostic.slice(0,300)}`);}return new Uint8Array(await readFile(file));}finally{await rm(temp,{recursive:true,force:true});}
}
export async function backupTransport(configPath:string,bucket:string):Promise<BackupTransport>{
  const bucketInfo=JSON.parse(invoke(configPath,'r2','bucket','info',bucket,'--json').toString('utf8')) as {name?:string};if(bucketInfo.name!==bucket)throw new Error(`R2 bucket preflight returned an unexpected bucket: ${bucket}`);
  return{async exportSql(){const temp=await mkdtemp(join(tmpdir(),'personal-reader-d1-export-'));const file=join(temp,'ordinary.sql');try{invoke(configPath,'d1','export','personal-reader','--remote','--no-schema','--skip-confirmation','--output',file,...(['captures','categories','articles','article_versions','jobs','analysis_runs','diagnostic_events','article_deletions'].flatMap((table)=>['--table',table])));return await readFile(file,'utf8');}finally{await rm(temp,{recursive:true,force:true});}},async getObject(targetBucket,key){const bytes=await readRemoteObject(configPath,targetBucket,key);if(!bytes)throw new Error(`Referenced R2 object is missing: ${key}`);return{bytes};}};
}
export type RealD1Query=(sql:string,params:unknown[])=>Promise<unknown[]>;
export async function restoreTransport(configPath:string,bucket:string,query:RealD1Query,verifyBucket:()=>Promise<void>):Promise<RestoreTransport>{
  // Wrangler's bucket-list command has no JSON or remote flags in the installed CLI; the caller verifies the explicit account with the authenticated API.
  await verifyBucket();
  return{query,async getObject(key){const bytes=await readRemoteObject(configPath,bucket,key);if(!bytes)return null;return{bytes,httpMetadata:{contentType:'application/octet-stream',contentDisposition:'attachment'}};},async putObject(key,object){const temp=await mkdtemp(join(tmpdir(),'personal-reader-r2-put-'));const file=join(temp,'object');try{await writeFile(file,object.bytes);const args=['r2','object','put',`${bucket}/${key}`,'--remote','--file',file,'--content-type',object.httpMetadata.contentType,'--content-disposition',object.httpMetadata.contentDisposition];if(object.httpMetadata.cacheControl)args.push('--cache-control',object.httpMetadata.cacheControl);invoke(configPath,...args);}finally{await rm(temp,{recursive:true,force:true});}}};
}
export type { StoredObject };
