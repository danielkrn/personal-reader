import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { restoreTransport, withWranglerConfig } from '../scripts/wrangler-transport.ts';
import { readWranglerConfig, sourceBucketFromConfig } from '../scripts/config.ts';

describe('installed Wrangler transport contract',()=>{
 it('does not rely on unsupported bucket-list flags and uses supported bucket-info JSON for backup preflight',()=>{
  const listHelp=execFileSync(resolve('node_modules/.bin/wrangler'),['r2','bucket','list','--help'],{encoding:'utf8'});
  expect(listHelp).toContain('List R2 buckets');expect(listHelp).not.toMatch(/--remote|--json/);
  const infoHelp=execFileSync(resolve('node_modules/.bin/wrangler'),['r2','bucket','info','--help'],{encoding:'utf8'});
  expect(infoHelp).toContain('--json');
 });
 it('requires authenticated explicit bucket preflight before exposing restore transport',async()=>{
  let verified=0;const transport=await restoreTransport('/tmp/pinned-wrangler.jsonc','target-bucket',async()=>[],async()=>{verified++;});
  expect(verified).toBe(1);expect(transport).toHaveProperty('getObject');expect(transport).toHaveProperty('putObject');
  await expect(restoreTransport('/tmp/pinned-wrangler.jsonc','target-bucket',async()=>[],async()=>{throw new Error('wrong account or bucket');})).rejects.toThrow('wrong account or bucket');
 });
 it('reads operator JSONC comments and trailing commas, but rejects malformed or invalid destinations',async()=>{
  const config=readWranglerConfig(`{\n // primary target\n "r2_buckets": [{"binding":"ARTICLE_FILES","bucket_name":"reader-bucket",}],\n "description":"https://host/a//b /* stays data */",\n}`);
  expect(config.r2_buckets?.[0].bucket_name).toBe('reader-bucket');
  expect((config as any).description).toBe('https://host/a//b /* stays data */');
  expect(sourceBucketFromConfig(`{ // backup source\n "r2_buckets": [{"bucket_name":"reader-source",}],}`)).toBe('reader-source');
  expect(()=>sourceBucketFromConfig('{"r2_buckets":[{"bucket_name":"REPLACE_WITH_BUCKET"}]}')).toThrow('Configure the source R2 bucket');
  const root=await import('node:fs/promises').then((fs)=>fs.mkdtemp('/tmp/reader-jsonc-'));
  try{
   const sourceConfig=`${root}/wrangler.jsonc`;await (await import('node:fs/promises')).writeFile(sourceConfig,`{ /* owner config */ "r2_buckets": [{"bucket_name":"${'reader-bucket'}",}],}`);
   await expect(withWranglerConfig('01234567-89ab-cdef-0123-456789abcdef','target-bucket',async()=>{},{includeD1:false,configFile:sourceConfig})).resolves.toBeUndefined();
   await (await import('node:fs/promises')).writeFile(sourceConfig,'{"r2_buckets":[,]}');
   await expect(withWranglerConfig('01234567-89ab-cdef-0123-456789abcdef','target-bucket',async()=>{},{includeD1:false,configFile:sourceConfig})).rejects.toThrow('Invalid Wrangler JSONC');
  }finally{await (await import('node:fs/promises')).rm(root,{recursive:true,force:true});}
 });
});
