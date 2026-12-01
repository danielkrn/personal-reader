import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBackup, decodeD1Export, type BackupTransport } from '../scripts/backup.ts';
import { runRestore, type RestoreManifest, type RestoreTransport, type StoredObject } from '../scripts/restore.ts';
import { readArticleImage } from '../src/api/source.ts';
import { baseEnv } from './api/sqlite-d1.ts';
import { withWranglerConfig, restoreTransport } from '../scripts/wrangler-transport.ts';

const now='2026-11-30T00:00:00.000Z';const imageBytes=Uint8Array.from([137,80,78,71,13,10,26,10,0,1,2]);
function quote(value:string){let cr=false,lf=false;let escaped=value.replace(/'|(\n)|(\r)/g,(_match,newline,carriage)=>{if(newline){lf=true;return'\\n';}if(carriage){cr=true;return'\\r';}return"''";});let text=`'${escaped}'`;if(cr)text=`replace(${text},'\\r',char(13))`;if(lf)text=`replace(${text},'\\n',char(10))`;return text;}
function insert(table:string,values:(string|number|null)[]){return `INSERT INTO "${table}" (${columns[table].map((x)=>`"${x}"`).join(',')}) VALUES(${values.map((v)=>typeof v==='string'?quote(v):v===null?'NULL':v).join(',')});`;}
const columns:Record<string,string[]>={
 captures:['id','telegram_update_id','telegram_message_id','submitted_url','captured_at','raw_object_key','forwarded_text','media_json','created_at','raw_update_json','source_archive_object_key'],
 categories:['id','name','color','created_at'],
 articles:['id','current_version_id','captured_at','archived','bookmarked','assessments_visible','category_id','topics_json','manual_order','created_at','updated_at','reading_position_json'],
 article_versions:['id','article_id','capture_id','revision','title','generated_title','source_name','author','published_at','reading_minutes','source_url','canonical_url','document_json','document_object_key','metadata_json','raw_html_object_key','input_hash','created_at','original_url'],
 jobs:[],analysis_runs:['id','revision_id','stage','status','input_hash','provenance_json','result_json','assessments_json','created_at']
};
function exporterFixture(){
 const text='First line with apostrophe: it\'s fine.\r\nВторая строка — café.'+'x'.repeat(120_000);
 const doc=JSON.stringify({blocks:[{id:'p1',type:'paragraph',text},{id:'legacy-list',type:'list',ordered:false,items:['the report','the report'],links:[{exactText:'the report',url:'https://example.test/legacy'}]},{id:'scoped-list',type:'list',ordered:true,items:['See the report'],links:[{exactText:'the report',url:'https://example.test/scoped',start:4,end:14,itemIndex:0}]},{id:'ordered-prefix',type:'list',ordered:true,start:4,items:['before an image']},{id:'ordered-continuation',type:'list',ordered:true,start:4,continuation:true,items:['after the image']},{id:'custom-list-value',type:'list',ordered:true,start:9,itemValues:[9,null],items:['Explicit nine','Ten']},{id:'img1',type:'image',objectKey:'articles/a1/revisions/v1/images/img1',alt:'A chart',caption:'Chart caption',sourceUrl:'https://images.example/chart',width:640,height:480},{id:'img-missing',type:'image',objectKey:'',alt:'Unavailable image',caption:'Original caption',sourceUrl:'https://images.example/missing'}],completeness:'incomplete',warnings:['one_or_more_images_unavailable'],sourceMetadata:{title:'Title',author:null,siteName:'Notes',publishedAt:null}});
 const rawTelegram='{"update_id":7,"message":{"text":"Saved note"}}';
 const statements=[
  insert('captures',['capture1',7,8,'https://example.test/original?edition=1',now,'captures/capture1/telegram.json','note with literal \\n characters','[]',now,rawTelegram,null]),
  insert('categories',['cat1',"Notes\r\nO'Brien; café",null,now]),
  insert('articles',['a1','v1',now,1,1,0,'cat1','["topic"]',4,now,now,'{"revisionId":"v1","blockId":"p1","fraction":0.5}']),
  insert('article_versions',['v1','a1','capture1',1,'Title',0,'Field Notes',"Author\\alias",null,2,'https://example.test/original?edition=1','https://example.test/canonical',doc,'docs/v1.json','{}','raw/v1.html','hash1',now,'https://example.test/original?edition=1']),
  insert('analysis_runs',['run1','v1','cleanup','accepted','hash1','{}','{"decisions":[],"assessments":[],"categorySuggestions":[],"topicSuggestions":[]}','[]',now])
 ];
 return {sql:`PRAGMA defer_foreign_keys=TRUE;\n${statements.join('\n')}`,objects:new Map<string,Uint8Array>([['captures/capture1/telegram.json',new TextEncoder().encode(rawTelegram)],['docs/v1.json',new TextEncoder().encode(doc)],['raw/v1.html',new TextEncoder().encode('<html>raw</html>')],['articles/a1/revisions/v1/images/img1',imageBytes]]),doc,text,rawTelegram};
}
function mockD1(env=baseEnv()){ let mutations=0;return{env,mutations:()=>mutations,async query(sql:string,params:unknown[]=[]):Promise<unknown[]>{if(sql==='SELECT name FROM d1_migrations')return ['0001.sql','0002_capture_raw_telegram_update.sql','0003_original_url_nullable.sql','0004_cleanup_policy_snapshot.sql','0005_reading_position.sql','0006_plain_text_search.sql','0007_fact_check_active_job.sql','0008_capture_source_archive.sql','0009_diagnostic_events.sql','0010_article_deletion.sql'].map(name=>({name}));if(sql.startsWith('SELECT count(*)'))return env.DB.prepare(sql).bind(...params).all().then(x=>x.results);if(sql.startsWith('SELECT'))return env.DB.prepare(sql).bind(...params).all().then(x=>x.results);mutations++;await env.DB.prepare(sql).bind(...params).run();return[];}};}
async function saveManifest(root:string,manifest:RestoreManifest){await mkdir(root,{recursive:true});for(const file of manifest.files){await mkdir(join(root,'objects'),{recursive:true});await writeFile(join(root,file.path),Uint8Array.from({length:file.byteLength},()=>0));}await writeFile(join(root,'manifest.json'),JSON.stringify(manifest));}
const account='01234567-89ab-cdef-0123-456789abcdef',bucket='personal-reader-files',database='12345678-90ab-cdef-0123-456789abcdef',targetAccount='fedcba98-7654-3210-fedc-ba9876543210',targetBucket='personal-reader-recovery',targetDatabase='87654321-0987-6543-2109-876543210987';

let roots:string[]=[];let envs:ReturnType<typeof baseEnv>[]=[];
afterEach(async()=>{for(const root of roots)await rm(root,{recursive:true,force:true});roots=[];for(const env of envs)env.DB.close();envs=[];vi.restoreAllMocks();});

describe('production backup/restore scripts with mocked transports',()=>{
 it('preserves the exporter preamble as a directive and rejects other SQL actions/functions',()=>{
  const preamble='PRAGMA defer_foreign_keys=TRUE;';
  const valid=`${preamble} INSERT INTO "captures" ("id","captured_at","forwarded_text") VALUES('c1','${now}','literal PRAGMA defer_foreign_keys=TRUE; replace(''text'')');`;
  expect((decodeD1Export(valid).captures[0] as any).forwarded_text).toContain('PRAGMA defer_foreign_keys=TRUE;');
  const forbidden=[
   'PRAGMA foreign_keys=OFF;',
   'P R A G M A defer_foreign_keys=TRUE;',
   'ATTACH DATABASE \'/tmp/unsafe.db\' AS bad;',
   'CREATE TABLE bad(value TEXT);',
   'INSERT INTO "captures" ("id") SELECT \'x\';',
   'INSERT INTO "captures" ("id") VALUES(lower(\'x\'));',
   'INSERT INTO "captures" ("id") VALUES(char(12));',
  ];
  for(const statement of forbidden)expect(()=>decodeD1Export(`${preamble}${statement}`)).toThrow();
 });
 it('decodes the installed exporter dialect and restores the article image through the real reader endpoint',async()=>{
  const fixture=exporterFixture();const sql=fixture.sql;
  expect(sql).toContain("replace('Notes\\r\\nO''Brien; café','\\r',char(13))");expect(sql).toContain(",'\\n',char(10))");
  const decoded=decodeD1Export(sql);expect((decoded.captures[0] as any).forwarded_text).toBe('note with literal \\n characters');expect((decoded.categories[0] as any).name).toBe("Notes\r\nO'Brien; café");expect((decoded.article_versions[0] as any).author).toBe('Author\\alias');
  const root=await mkdtemp(join(tmpdir(),'reader-backup-script-'));roots.push(root);const backupDir=join(root,'backup');
  const transport:BackupTransport={async exportSql(){return sql;},async getObject(_bucket,key){const bytes=fixture.objects.get(key);if(!bytes)throw new Error(`missing ${key}`);return{bytes};}};
  const sourceSnapshot=new Map([...fixture.objects].map(([key,value])=>[key,value.slice()]));const backup=await runBackup({destination:backupDir,bucket,accountId:account,transport});expect(backup).toMatchObject({status:'written',files:4});
  const manifest=JSON.parse(await readFile(join(backupDir,'manifest.json'),'utf8')) as RestoreManifest;expect(manifest.format).toBe('personal-reader-backup-v4');expect(manifest.files.find(x=>x.key.endsWith('/img1'))?.httpMetadata).toMatchObject({contentType:'image/png'});
  expect(manifest.files.some(x=>x.key==='')).toBe(false);expect(JSON.parse(String(manifest.records.article_versions[0].document_json)).blocks).toContainEqual({id:'img-missing',type:'image',objectKey:'',alt:'Unavailable image',caption:'Original caption',sourceUrl:'https://images.example/missing'});
  const target=baseEnv();envs.push(target);const d1=mockD1(target);const stored=new Map<string,StoredObject>();const rt:RestoreTransport={query:d1.query,async getObject(key){return stored.get(key)??null;},async putObject(key,obj){stored.set(key,{bytes:obj.bytes.slice(),httpMetadata:{...obj.httpMetadata}});await target.ARTICLE_FILES.put(key,obj.bytes,{httpMetadata:obj.httpMetadata});}};
  expect(manifest).toMatchObject({accountId:account,bucket});const restored=await runRestore({directory:backupDir,accountId:targetAccount,bucket:targetBucket,databaseId:targetDatabase,transport:rt});expect(restored).toEqual({records:5,objects:4});
  const version=await target.DB.prepare("SELECT id FROM article_versions WHERE id='v1'").first<{id:string}>();expect(version?.id).toBe('v1');
  const restoredDocument=await target.DB.prepare("SELECT document_json FROM article_versions WHERE id='v1'").first<{document_json:string}>();expect(restoredDocument?.document_json).toBe(fixture.doc);
  expect(JSON.parse(restoredDocument!.document_json).blocks.filter((block:any)=>block.type==='list').slice(-3)).toEqual([{id:'ordered-prefix',type:'list',ordered:true,start:4,items:['before an image']},{id:'ordered-continuation',type:'list',ordered:true,start:4,continuation:true,items:['after the image']},{id:'custom-list-value',type:'list',ordered:true,start:9,itemValues:[9,null],items:['Explicit nine','Ten']}]);
  const response=await readArticleImage(target as never,'v1','img1');expect(response.status).toBe(200);expect(new Uint8Array(await response.arrayBuffer())).toEqual(imageBytes);expect(response.headers.get('content-type')).toBe('image/png');
  const searchable=await target.DB.prepare("SELECT article_id FROM article_search WHERE article_search MATCH 'café'").all();expect(searchable.results).toEqual([{article_id:'a1'}]);
  const preferences=await target.DB.prepare('SELECT archived,bookmarked,assessments_visible,category_id,topics_json,manual_order,reading_position_json FROM articles WHERE id=?').bind('a1').first();expect(preferences).toMatchObject({archived:1,bookmarked:1,assessments_visible:0,category_id:'cat1',topics_json:'["topic"]',manual_order:4,reading_position_json:'{"revisionId":"v1","blockId":"p1","fraction":0.5}'});
  const saved=await target.DB.prepare("SELECT forwarded_text FROM captures WHERE id='capture1'").first<{forwarded_text:string}>();expect(saved?.forwarded_text).toBe('note with literal \\n characters');
  for(const [key,bytes]of sourceSnapshot)expect(fixture.objects.get(key)).toEqual(bytes);
 });

 it('fails backup closed when a nonempty image object is missing and publishes no manifest',async()=>{
  const fixture=exporterFixture();const root=await mkdtemp(join(tmpdir(),'reader-missing-image-backup-'));roots.push(root);const backupDir=join(root,'backup');
  fixture.objects.delete('articles/a1/revisions/v1/images/img1');
  await expect(runBackup({destination:backupDir,bucket,accountId:account,transport:{async exportSql(){return fixture.sql;},async getObject(_bucket,key){const bytes=fixture.objects.get(key);if(!bytes)throw new Error(`missing ${key}`);return{bytes};}}})).rejects.toThrow(/missing/);
  await expect(readFile(join(backupDir,'manifest.json'))).rejects.toThrow();
 });

 it('rejects malformed present list scope before restore transport or writes',async()=>{
  const fixture=exporterFixture();const root=await mkdtemp(join(tmpdir(),'reader-invalid-list-scope-'));roots.push(root);const backupDir=join(root,'backup');
  await runBackup({destination:backupDir,bucket,accountId:account,transport:{async exportSql(){return fixture.sql;},async getObject(_b,key){return{bytes:fixture.objects.get(key)!};}}});
  const manifest=JSON.parse(await readFile(join(backupDir,'manifest.json'),'utf8')) as RestoreManifest;const version=manifest.records.article_versions[0];const document=JSON.parse(String(version.document_json));document.blocks.find((block:any)=>block.id==='scoped-list').links[0].itemIndex=1;version.document_json=JSON.stringify(document);await writeFile(join(backupDir,'manifest.json'),JSON.stringify(manifest));
  const d1=mockD1();envs.push(d1.env);let queries=0,gets=0,puts=0;const transport:RestoreTransport={async query(sql,params){queries++;return d1.query(sql,params);},async getObject(){gets++;return null;},async putObject(){puts++;}};
  await expect(runRestore({directory:backupDir,accountId:targetAccount,bucket:targetBucket,databaseId:targetDatabase,transport})).rejects.toThrow('Invalid list link scope');
  expect(queries).toBe(0);expect(gets).toBe(0);expect(puts).toBe(0);expect(d1.mutations()).toBe(0);
 });

 it('rejects invalid ordered-list numbering metadata before restore transport or writes',async()=>{
  const fixture=exporterFixture();const root=await mkdtemp(join(tmpdir(),'reader-invalid-list-number-'));roots.push(root);const backupDir=join(root,'backup');
  await runBackup({destination:backupDir,bucket,accountId:account,transport:{async exportSql(){return fixture.sql;},async getObject(_b,key){return{bytes:fixture.objects.get(key)!};}}});
  const manifest=JSON.parse(await readFile(join(backupDir,'manifest.json'),'utf8')) as RestoreManifest;const version=manifest.records.article_versions[0];const document=JSON.parse(String(version.document_json));document.blocks.find((block:any)=>block.id==='ordered-prefix').start=-1000001;document.blocks.find((block:any)=>block.id==='ordered-continuation').continuation='true';version.document_json=JSON.stringify(document);await writeFile(join(backupDir,'manifest.json'),JSON.stringify(manifest));
  const d1=mockD1();envs.push(d1.env);let queries=0,gets=0,puts=0;const transport:RestoreTransport={async query(sql,params){queries++;return d1.query(sql,params);},async getObject(){gets++;return null;},async putObject(){puts++;}};
  await expect(runRestore({directory:backupDir,accountId:targetAccount,bucket:targetBucket,databaseId:targetDatabase,transport})).rejects.toThrow('Invalid document list');
  expect(queries).toBe(0);expect(gets).toBe(0);expect(puts).toBe(0);expect(d1.mutations()).toBe(0);
 });

 it('builds an isolated restore config from explicit target settings without source D1 configuration',async()=>{
  const root=await mkdtemp(join(tmpdir(),'reader-restore-config-'));roots.push(root);const sourceConfig=join(root,'wrangler.jsonc');await writeFile(sourceConfig,JSON.stringify({name:'personal-reader',compatibility_date:'2026-11-30',d1_databases:[{binding:'DB',database_name:'personal-reader',database_id:'REPLACE_WITH_CREATED_D1_DATABASE_ID'}],r2_buckets:[{binding:'ARTICLE_FILES',bucket_name:bucket}]}));
  let generated:{account_id:string;d1_databases?:unknown[];r2_buckets:{bucket_name:string}[]}|undefined;await withWranglerConfig(targetAccount,targetBucket,async(configPath)=>{generated=JSON.parse(await readFile(configPath,'utf8'));},{includeD1:false,configFile:sourceConfig});expect(generated).toMatchObject({account_id:targetAccount,r2_buckets:[{bucket_name:targetBucket}]});expect(generated).not.toHaveProperty('d1_databases');
  let queries=0,verified=0;const transport=await restoreTransport('/unused/target-config.jsonc',targetBucket,async()=>{queries++;return[];},async()=>{verified++;});expect(verified).toBe(1);expect(queries).toBe(0);await expect(restoreTransport('/unused/target-config.jsonc',targetBucket,async()=>{queries++;return[];},async()=>{throw new Error('R2 auth/network failure');})).rejects.toThrow('R2 auth/network failure');expect(queries).toBe(0);expect(transport).toHaveProperty('putObject');
 });

 it.each(['duplicate category name','invalid capture JSON','oversized D1 row'])('rejects %s before any transport call or mutation',async(kind)=>{
  const root=await mkdtemp(join(tmpdir(),'reader-invalid-backup-'));roots.push(root);const records={captures:[] as Record<string,unknown>[],categories:[] as Record<string,unknown>[],articles:[] as Record<string,unknown>[],article_versions:[] as Record<string,unknown>[],jobs:[] as Record<string,unknown>[],analysis_runs:[] as Record<string,unknown>[]};
  if(kind==='duplicate category name')records.categories=[{id:'c1',name:'Same',color:null,created_at:now},{id:'c2',name:'Same',color:null,created_at:now}];
  if(kind==='invalid capture JSON')records.captures=[{id:'c1',telegram_update_id:1,telegram_message_id:null,submitted_url:null,captured_at:now,raw_object_key:null,forwarded_text:null,media_json:'[]',created_at:now,raw_update_json:'{invalid}',source_archive_object_key:null}];
  if(kind==='oversized D1 row')records.categories=[{id:'c1',name:'Legal',color:'x'.repeat(1_950_000),created_at:now}];
  const manifest:RestoreManifest={format:'personal-reader-backup-v2',accountId:account,bucket,tables:['captures','categories','articles','article_versions','jobs','analysis_runs'],records,files:[]};await writeFile(join(root,'manifest.json'),JSON.stringify(manifest));
  const d1=mockD1();envs.push(d1.env);let gets=0,puts=0;const transport:RestoreTransport={query:d1.query,async getObject(){gets++;return null;},async putObject(){puts++;}};
  await expect(runRestore({directory:root,accountId:account,bucket,databaseId:database,transport})).rejects.toThrow();expect(gets).toBe(0);expect(puts).toBe(0);expect(d1.mutations()).toBe(0);
 });

 it('refuses a conflicting destination object before any R2 put or D1 mutation',async()=>{
  const fixture=exporterFixture();const root=await mkdtemp(join(tmpdir(),'reader-conflict-backup-'));roots.push(root);const backupDir=join(root,'backup');await runBackup({destination:backupDir,bucket,accountId:account,transport:{async exportSql(){return fixture.sql;},async getObject(_b,key){return{bytes:fixture.objects.get(key)!};}}});
  const d1=mockD1();envs.push(d1.env);const conflictingKey=JSON.parse(await readFile(join(backupDir,'manifest.json'),'utf8')).files[0].key;const oldBytes=Uint8Array.from([9,8,7]);let puts=0;
  const transport:RestoreTransport={query:d1.query,async getObject(key){return key===conflictingKey?{bytes:oldBytes,httpMetadata:{contentType:'application/octet-stream',contentDisposition:'attachment'}}:null;},async putObject(){puts++;}};
  await expect(runRestore({directory:backupDir,accountId:account,bucket,databaseId:database,transport})).rejects.toThrow('already exists');expect(puts).toBe(0);expect(d1.mutations()).toBe(0);expect(oldBytes).toEqual(Uint8Array.from([9,8,7]));
 });

 it('restores a table above 45 MiB when each row and bound statement is legal',async()=>{
  const root=await mkdtemp(join(tmpdir(),'reader-large-table-'));roots.push(root);const categories=Array.from({length:10_600},(_,i)=>({id:`cat-${i}`,name:`category-${i}`,color:'n'.repeat(4500),created_at:now}));const manifest:RestoreManifest={format:'personal-reader-backup-v2',accountId:account,bucket,tables:['captures','categories','articles','article_versions','jobs','analysis_runs'],records:{captures:[],categories,articles:[],article_versions:[],jobs:[],analysis_runs:[]},files:[]};const json=JSON.stringify(manifest);expect(Buffer.byteLength(JSON.stringify(categories))).toBeGreaterThan(45*1024*1024);await writeFile(join(root,'manifest.json'),json);
  const d1=mockD1();envs.push(d1.env);let categoryWrites=0;const transport:RestoreTransport={async query(sql,params){if(sql.startsWith('SELECT name FROM d1_migrations'))return ['0001.sql','0002_capture_raw_telegram_update.sql','0003_original_url_nullable.sql','0004_cleanup_policy_snapshot.sql','0005_reading_position.sql','0006_plain_text_search.sql','0007_fact_check_active_job.sql','0008_capture_source_archive.sql','0009_diagnostic_events.sql','0010_article_deletion.sql'].map(name=>({name}));if(sql.startsWith('SELECT count(*)'))return[{n:0}];if(sql.startsWith('INSERT INTO categories'))categoryWrites++;return[];},async getObject(){return null;},async putObject(){throw new Error('no objects expected');}};
  const result=await runRestore({directory:root,accountId:account,bucket,databaseId:database,transport});expect(result.records).toBe(10_600);expect(categoryWrites).toBe(10_600);
 });
});
