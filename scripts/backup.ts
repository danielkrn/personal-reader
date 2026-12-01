import { DatabaseSync, constants } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const legacyTables = ['captures', 'categories', 'articles', 'article_versions', 'jobs', 'analysis_runs'] as const;
export const diagnosticTables = [...legacyTables, 'diagnostic_events'] as const;
export const tables = [...diagnosticTables, 'article_deletions'] as const;
const schemas = [
  `CREATE TABLE captures(id TEXT,telegram_update_id INTEGER,telegram_message_id INTEGER,submitted_url TEXT,captured_at TEXT,raw_object_key TEXT,forwarded_text TEXT,media_json TEXT,created_at TEXT,raw_update_json TEXT,source_archive_object_key TEXT)`,
  `CREATE TABLE categories(id TEXT,name TEXT,color TEXT,created_at TEXT)`,
  `CREATE TABLE articles(id TEXT,current_version_id TEXT,captured_at TEXT,archived INTEGER,bookmarked INTEGER,assessments_visible INTEGER,category_id TEXT,topics_json TEXT,manual_order INTEGER,created_at TEXT,updated_at TEXT,reading_position_json TEXT)`,
  `CREATE TABLE article_versions(id TEXT,article_id TEXT,capture_id TEXT,revision INTEGER,title TEXT,generated_title INTEGER,source_name TEXT,author TEXT,published_at TEXT,reading_minutes INTEGER,source_url TEXT,canonical_url TEXT,document_json TEXT,document_object_key TEXT,metadata_json TEXT,raw_html_object_key TEXT,input_hash TEXT,created_at TEXT,original_url TEXT)`,
  `CREATE TABLE jobs(id TEXT,article_id TEXT,capture_id TEXT,revision_id TEXT,stage TEXT,status TEXT,lease_token TEXT,lease_expires_at TEXT,heartbeat_at TEXT,attempt INTEGER,retry_after TEXT,input_hash TEXT,error_code TEXT,provenance_json TEXT,created_at TEXT,updated_at TEXT,policy_snapshot_json TEXT,pending_object_keys_json TEXT,pending_object_uploading INTEGER)`,
  `CREATE TABLE analysis_runs(id TEXT,revision_id TEXT,stage TEXT,status TEXT,input_hash TEXT,provenance_json TEXT,result_json TEXT,assessments_json TEXT,created_at TEXT)`,
  `CREATE TABLE diagnostic_events(id TEXT,event_at TEXT,stage TEXT,kind TEXT,severity TEXT,code TEXT,job_id TEXT,article_id TEXT,revision_id TEXT,run_id TEXT,attempt INTEGER,model TEXT,backend TEXT,duration_ms INTEGER,input_tokens INTEGER,output_tokens INTEGER,cached_input_tokens INTEGER,usage_status TEXT,created_at TEXT)`,
  `CREATE TABLE article_deletions(article_id TEXT,started_at TEXT,object_keys_json TEXT,capture_ids_json TEXT,state TEXT,error_code TEXT,completed_at TEXT)`
];
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
export type BackupObject = { bytes: Uint8Array };
export type BackupTransport = { exportSql(): Promise<string>; getObject(bucket: string, key: string): Promise<BackupObject> };
export type BackupResult = { status: 'written' | 'already_exists'; files: number; destination: string };

function imageType(bytes: Uint8Array): string | null {
  if(bytes.length>=3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'image/jpeg';
  if(bytes.length>=8&&[137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v))return 'image/png';
  if(bytes.length>=6&&['GIF87a','GIF89a'].includes(new TextDecoder().decode(bytes.subarray(0,6))))return 'image/gif';
  if(bytes.length>=12&&new TextDecoder().decode(bytes.subarray(0,4))==='RIFF'&&new TextDecoder().decode(bytes.subarray(8,12))==='WEBP')return 'image/webp';
  if(bytes.length>=12&&new TextDecoder().decode(bytes.subarray(4,12)).includes('ftypavif'))return 'image/avif';
  return null;
}
function skipSpace(s:string,i:number){while(/\s/.test(s[i]??''))i++;return i;}
function readLiteral(s:string,i:number):{value:string;next:number}|null{
  if(s[i]!=="'")return null;let value='';i++;
  while(i<s.length){if(s[i]==="'"){if(s[i+1]==="'"){value+="'";i+=2;continue;}return{value,next:i+1};}value+=s[i++];}
  throw new Error('Unterminated SQL string literal in D1 export');
}
function readNewlineExpression(s:string,start:number):{value:string;next:number}|null{
  if(s.slice(start,start+8)!=='replace(')return null;
  let i=skipSpace(s,start+8);let input:string;
  const nested=readNewlineExpression(s,i);
  if(nested){input=nested.value;i=nested.next;}else{const literal=readLiteral(s,i);if(!literal)return null;input=literal.value;i=literal.next;}
  i=skipSpace(s,i);if(s[i++]!==',')return null;i=skipSpace(s,i);
  const escape=readLiteral(s,i);if(!escape)return null;i=skipSpace(s,escape.next);if(s[i++]!==',')return null;i=skipSpace(s,i);
  if(s.slice(i,i+5)!=='char(')return null;i=skipSpace(s,i+5);let n='';while(/[0-9]/.test(s[i]??''))n+=s[i++];i=skipSpace(s,i);if(s[i++]!==')')return null;i=skipSpace(s,i);if(s[i++]!==')')return null;
  const replacements:Record<string,string>={'\\n':'\n','\\r':'\r'};
  const expected:Record<string,string>={'10':'\\n','13':'\\r'};
  if(!expected[n]||escape.value!==expected[n])throw new Error('Unsupported SQL function expression in D1 export');
  return{value:input.split(escape.value).join(replacements[escape.value]),next:i};
}
/** Split by statement boundaries outside SQL string literals, then normalize only the exporter's known newline expression. */
export function decodeD1Export(sql:string):Record<string,unknown[]> {
  if(Buffer.byteLength(sql)>512*1024*1024)throw new Error('D1 export exceeds local processing bound');
  if(typeof DatabaseSync.prototype.setAuthorizer!=='function')throw new Error('Restricted SQLite authorizer unavailable; backup decoder is closed');
  const statements:string[]=[];let start=0;let inString=false;
  for(let i=0;i<sql.length;i++){
    if(sql[i]==="'"){if(inString&&sql[i+1]==="'"){i++;continue;}inString=!inString;continue;}
    if(sql[i]===';'&&!inString){const piece=sql.slice(start,i+1).trim();if(piece)statements.push(piece);start=i+1;}
  }
  if(inString)throw new Error('Unterminated SQL string literal in D1 export');
  if(sql.slice(start).trim())throw new Error('D1 export contains an unterminated SQL statement');
  if(!/^PRAGMA\s+defer_foreign_keys\s*=\s*TRUE\s*;$/i.test(statements[0]??''))throw new Error('Unexpected D1 export preamble');
  const db=new DatabaseSync(':memory:',{allowExtension:false});
  try{
    for(const schema of schemas)db.exec(schema);
    const allowed=new Set<string>(tables);
    db.setAuthorizer((action,arg1)=>action===constants.SQLITE_INSERT&&arg1!==null&&allowed.has(arg1)?constants.SQLITE_OK:constants.SQLITE_DENY);
    for(const [index,raw]of statements.slice(1).entries()){
      if(Buffer.byteLength(raw)>4*1024*1024)throw new Error('D1 export statement exceeds local processing bound');
      let normalized='';
      for(let i=0;i<raw.length;){if(raw[i]==="'"){const literal=readLiteral(raw,i)!;normalized+=raw.slice(i,literal.next);i=literal.next;continue;}const expression=readNewlineExpression(raw,i);if(expression){normalized+="'"+expression.value.replace(/'/g,"''")+"'";i=expression.next;continue;}normalized+=raw[i++];}
      const insertMatch=normalized.match(/^INSERT\s+INTO\s+"([A-Za-z_][A-Za-z0-9_]*)"\s*\(/i);
      if(!insertMatch||!allowed.has(insertMatch[1]))throw new Error(`Unexpected D1 export statement ${index+1}`);
      db.exec(normalized);
    }
    db.setAuthorizer(null);
    const records:Record<string,unknown[]>={};
    for(const table of tables)records[table]=db.prepare(`SELECT * FROM ${table}`).all();
    return records;
  }finally{db.close();}
}

export async function runBackup(options:{destination:string;bucket:string;accountId:string;transport:BackupTransport}):Promise<BackupResult>{
  if(!/^[-a-f0-9]{16,64}$/i.test(options.accountId)||!/^[A-Za-z0-9_-]{1,64}$/.test(options.bucket))throw new Error('Invalid source account/bucket provenance');
  const destination=resolve(options.destination);await mkdir(dirname(destination),{recursive:true});
  try{await stat(join(destination,'manifest.json'));return{status:'already_exists',files:0,destination};}catch{/* no completed backup */}
  const stage=`${destination}.partial-${process.pid}-${Date.now()}`;await mkdir(stage,{recursive:false});
  try{
    const records=decodeD1Export(await options.transport.exportSql());
    const roles=new Map<string,{kind:'telegram'|'source-archive'|'document'|'raw'|'image';declaredType?:string}>();
    const add=(key:unknown,kind:NonNullable<ReturnType<typeof roles.get>>['kind'],declaredType?:string)=>{if(typeof key!=='string'||!key||!/^[-A-Za-z0-9_./]+$/.test(key)||key.split('/').includes('..'))throw new Error('Invalid referenced R2 object key');const prior=roles.get(key);if(prior&&prior.kind!==kind)throw new Error(`Conflicting R2 object roles: ${key}`);roles.set(key,{kind,declaredType:declaredType??prior?.declaredType});};
    for(const c of records.captures as any[]){if(c.raw_object_key)add(c.raw_object_key,'telegram');if(c.source_archive_object_key)add(c.source_archive_object_key,'source-archive');}
    for(const v of records.article_versions as any[]){add(v.document_object_key,'document');if(v.raw_html_object_key)add(v.raw_html_object_key,'raw');const doc=JSON.parse(v.document_json);if(!Array.isArray(doc.blocks))throw new Error('Invalid document blocks');for(const b of doc.blocks)if(b.type==='image'&&b.objectKey!=='')add(b.objectKey,'image');}
    const fileEntries:{key:string;path:string;sha256:string;byteLength:number;httpMetadata:{contentType:string;contentDisposition:string;cacheControl?:string}}[]=[];const fetched=new Set<string>();
    while([...roles.keys()].some((key)=>!fetched.has(key))){const key=[...roles.keys()].sort().find((k)=>!fetched.has(k))!;const role=roles.get(key)!;const object=await options.transport.getObject(options.bucket,key);const bytes=object.bytes;
      if(role.kind==='source-archive'){
        const archive=JSON.parse(Buffer.from(bytes).toString('utf8')) as {rawTelegramKey?:string;rawSourceKey?:string;documentKey?:string;images?:{objectKey?:string;contentType?:string}[]};
        add(archive.rawTelegramKey,'telegram');add(archive.rawSourceKey,'raw');add(archive.documentKey,'document');for(const image of archive.images??[])add(image.objectKey,'image',image.contentType);
      }
      let contentType='application/octet-stream';let contentDisposition='attachment; filename="source-capture.bin"';let cacheControl:string|undefined;
      if(role.kind==='telegram'){contentType='application/json';contentDisposition='attachment; filename="telegram-update.json"';}
      if(role.kind==='source-archive'){contentType='application/json';contentDisposition='attachment; filename="source-archive.json"';}
      if(role.kind==='document'){contentType='application/json';contentDisposition='attachment; filename="article-document.json"';}
      if(role.kind==='image'){const actual=imageType(bytes);if(!actual||role.declaredType&&role.declaredType!==actual)throw new Error(`Invalid or mismatched image metadata: ${key}`);contentType=actual;contentDisposition='inline';cacheControl='private, max-age=31536000, immutable';}
      const index=fileEntries.length;const rel=`objects/${index}`;await mkdir(join(stage,'objects'),{recursive:true});await writeFile(join(stage,rel),bytes,{flag:'wx'});
      fileEntries.push({key,path:rel,sha256:sha(bytes),byteLength:bytes.byteLength,httpMetadata:{contentType,contentDisposition,...(cacheControl?{cacheControl}:{})}});fetched.add(key);
    }
    const manifest={format:'personal-reader-backup-v4',createdAt:new Date().toISOString(),accountId:options.accountId,bucket:options.bucket,tables,records,files:fileEntries};
    await writeFile(join(stage,'manifest.json'),JSON.stringify(manifest,null,2),{flag:'wx'});await rename(stage,destination);return{status:'written',files:fileEntries.length,destination};
  }catch(error){await rm(stage,{recursive:true,force:true});throw error;}
}
