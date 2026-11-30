import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runBackup } from './backup.ts';
import { backupTransport, withWranglerConfig } from './wrangler-transport.ts';
import { sourceBucketFromConfig } from './config.ts';
const output=process.argv[2];if(!output)throw new Error('Usage: npm run backup -- <directory>');
const accountId=process.env.READER_BACKUP_ACCOUNT_ID??process.env.CLOUDFLARE_ACCOUNT_ID;if(!accountId)throw new Error('Set READER_BACKUP_ACCOUNT_ID to the Cloudflare account that owns D1 and R2');
const bucket=sourceBucketFromConfig(await readFile(resolve('wrangler.jsonc'),'utf8'));
await withWranglerConfig(accountId,bucket,async(configPath)=>{const transport=await backupTransport(configPath,bucket);const result=await runBackup({destination:output,bucket,accountId,transport});console.log(result.status==='already_exists'?`Dated backup already exists: ${result.destination}`:`Backup written: ${result.destination} (${result.files} referenced objects)`);});
