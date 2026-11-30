import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync, constants } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { baseEnv, SQLiteD1 } from './api/sqlite-d1.ts';

const tables = ['captures','categories','articles','article_versions','jobs','analysis_runs'] as const;
type Env = ReturnType<typeof baseEnv>;
async function snapshot(env: Env) {
  const records: Record<string, Record<string, unknown>[]> = {};
  for (const table of tables) records[table] = (await env.DB.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>()).results;
  return records;
}
async function restore(target: Env, records: Record<string, Record<string, unknown>[]>) {
  for (const table of ['captures','categories'] as const) for (const row of records[table]) await insert(target,table,row);
  for (const row of records.articles) await insert(target,'articles',{...row,current_version_id:null});
  for (const row of records.article_versions) await insert(target,'article_versions',row);
  for (const row of records.jobs) await insert(target,'jobs',row);
  for (const row of records.analysis_runs) await insert(target,'analysis_runs',row);
  for (const row of records.articles) if (row.current_version_id) await target.DB.prepare('UPDATE articles SET current_version_id=? WHERE id=?').bind(row.current_version_id,row.id).run();
}
async function insert(target: Env,table:string,row:Record<string,unknown>) {
  const columns=Object.keys(row);const values=columns.map((column)=>row[column]??null);
  await target.DB.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(()=>'?').join(',')})`).bind(...values).run();
}

describe('ordinary-record restore contract',()=>{
  let source:Env|undefined;let target:Env|undefined;
  afterEach(()=>{source?.DB.close();target?.DB.close();source=undefined;target=undefined});
  it('accepts literal inserts into the allowlisted in-memory table and denies untrusted SQL actions',()=>{
    const db=new DatabaseSync(':memory:',{allowExtension:false});
    try{
      db.exec('CREATE TABLE captures(id TEXT,raw_update_json TEXT)');
      const allowed=new Set(['captures']);
      db.setAuthorizer((action,arg1)=>action===constants.SQLITE_INSERT&&allowed.has(String(arg1))?constants.SQLITE_OK:constants.SQLITE_DENY);
      db.exec("INSERT INTO captures VALUES('capture-safe','article text with; semicolon')");
      expect(()=>db.exec('ATTACH DATABASE \'/tmp/never.db\' AS hostile')).toThrow();
      expect(()=>db.exec('CREATE TABLE hostile(value TEXT)')).toThrow();
      expect(()=>db.exec('PRAGMA foreign_keys=OFF')).toThrow();
      expect(()=>db.exec("INSERT INTO captures SELECT 'x','y'")).toThrow();
      db.setAuthorizer(null);
      expect(db.prepare('SELECT * FROM captures').all()).toEqual([{id:'capture-safe',raw_update_json:'article text with; semicolon'}]);
    }finally{db.close()}
  });
  it('restores archived hidden assessments, raw/image objects, a newer analysis and a >100KB source document with searchable text',async()=>{
    source=baseEnv();target=baseEnv();
    const captured='Preserved source wording '.repeat(6_000)+'distinctiveSearchToken';
    const document={blocks:[{id:'p-large',type:'paragraph',text:captured},{id:'img-1',type:'image',objectKey:'images/revision-new/img-1',alt:'Original image',caption:'Original caption'}],completeness:'complete'};
    await source.DB.prepare("INSERT INTO captures(id,captured_at,submitted_url,raw_object_key,forwarded_text,media_json,raw_update_json,source_archive_object_key) VALUES('capture-r','2026-11-30T00:00:00Z','https://example.test/story?edition=1','captures/r/telegram.json','forwarded source note','[]','{\"update_id\":99}','captures/r/archive.json')").run();
    await source.DB.prepare("INSERT INTO categories(id,name) VALUES('cat-r','Archive')").run();
    await source.DB.prepare("INSERT INTO articles(id,captured_at,archived,bookmarked,assessments_visible,category_id,topics_json,manual_order,reading_position_json) VALUES('article-r','2026-11-30T00:00:00Z',1,1,0,'cat-r','[\"field notes\"]',7,'{\"revisionId\":\"version-new\",\"blockId\":\"p-large\",\"fraction\":0.5}')").run();
    await source.DB.prepare(`INSERT INTO article_versions(id,article_id,capture_id,revision,title,generated_title,source_name,author,published_at,source_url,canonical_url,document_json,document_object_key,metadata_json,raw_html_object_key,input_hash,original_url)
      VALUES('version-old','article-r','capture-r',1,'First title',0,'Field Notes',NULL,NULL,'https://example.test/story?edition=1',NULL,'{"blocks":[]}','docs/old.json','{}',NULL,'hash-old','https://example.test/story?edition=1')`).run();
    await source.DB.prepare('INSERT INTO article_versions(id,article_id,capture_id,revision,title,generated_title,source_name,author,published_at,source_url,canonical_url,document_json,document_object_key,metadata_json,raw_html_object_key,input_hash,original_url) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind('version-new','article-r','capture-r',2,'Second title',0,'Field Notes','An Author','2019-04-02','https://example.test/story?edition=1','https://example.test/story',JSON.stringify(document),'docs/new.json','{"documentHash":"hash-doc"}','raw/new.html','hash-new','https://example.test/story?edition=1').run();
    await source.DB.prepare("INSERT INTO jobs(id,article_id,capture_id,revision_id,stage,status,input_hash) VALUES('cleanup-r','article-r','capture-r','version-new','cleanup','ready','hash-new')").run();
    await source.DB.prepare("INSERT INTO analysis_runs(id,revision_id,stage,status,input_hash,provenance_json,result_json,assessments_json) VALUES('analysis-r','version-new','fact_check','accepted','hash-new','{}','{}','[{\"claim\":\"synthetic\"}]')").run();
    await source.DB.prepare("UPDATE articles SET current_version_id='version-old' WHERE id='article-r'").run();
    await source.DB.prepare("UPDATE articles SET current_version_id='version-new' WHERE id='article-r'").run();
    for (const [key,text] of [['captures/r/telegram.json','telegram raw'],['captures/r/archive.json','archive manifest'],['docs/new.json',JSON.stringify(document)],['raw/new.html','raw html'],['images/revision-new/img-1','image bytes']]) await source.ARTICLE_FILES.put(key,text);
    const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
    const telegram='{"update_id":100,"message":{"text":"Huge source"}}';const rawHtml='<html>original large body</html>';const archivedDocument=JSON.stringify({blocks:[{id:'p1',type:'paragraph',text:'Original capture held outside D1.'}],completeness:'incomplete'});
    const archive={schema:'personal-reader-source-archive-v1',captureId:'capture-large',submittedUrl:'https://example.test/huge?original=1',finalUrl:'https://example.test/huge',canonicalUrl:null,capturedAt:'2026-11-30T01:00:00Z',inputHash:'large-input-hash',rawTelegramKey:'captures/large/telegram.json',rawTelegramSha256:hash(telegram),rawSourceKey:'captures/large/source.bin',rawSourceSha256:hash(rawHtml),documentKey:'captures/large/document.json',documentSha256:hash(archivedDocument),images:[]};
    await source.DB.prepare("INSERT INTO captures(id,captured_at,submitted_url,raw_object_key,forwarded_text,media_json,raw_update_json,source_archive_object_key) VALUES('capture-large','2026-11-30T01:00:00Z','https://example.test/huge?original=1','captures/large/telegram.json','Huge source','[]',?,'captures/large/source-archive.json')").bind(telegram).run();
    await source.DB.prepare("INSERT INTO jobs(id,capture_id,stage,status,input_hash,error_code) VALUES('large-failure','capture-large','capture','failed','large-input-hash','source_storage_limit')").run();
    for(const [key,value] of [['captures/large/telegram.json',telegram],['captures/large/source.bin',rawHtml],['captures/large/document.json',archivedDocument],['captures/large/source-archive.json',JSON.stringify(archive)]])await source.ARTICLE_FILES.put(key,value);
    const files=[...source.files].map(([key,value])=>[key,value.bytes.slice()] as const);
    const exported=await snapshot(source);
    await restore(target,exported);
    for(const [key,bytes] of files)await target.ARTICLE_FILES.put(key,bytes);
    const restored=await target.DB.prepare(`SELECT a.archived,a.bookmarked,a.assessments_visible,a.category_id,a.topics_json,a.manual_order,a.reading_position_json,
      v.title,v.revision,v.original_url,v.canonical_url,v.document_json FROM articles a JOIN article_versions v ON v.id=a.current_version_id WHERE a.id='article-r'`).first<Record<string,unknown>>();
    expect(restored).toMatchObject({archived:1,bookmarked:1,assessments_visible:0,category_id:'cat-r',topics_json:'["field notes"]',manual_order:7,title:'Second title',revision:2,original_url:'https://example.test/story?edition=1',canonical_url:'https://example.test/story'});
    expect(restored?.reading_position_json).toContain('p-large');
    expect(String(restored?.document_json)).toBe(JSON.stringify(document));
    expect(String(restored?.document_json).length).toBeGreaterThan(100_000);
    expect((await target.DB.prepare("SELECT article_id FROM article_search WHERE article_search MATCH 'distinctiveSearchToken'").all()).results).toEqual([{article_id:'article-r'}]);
    expect(await target.DB.prepare("SELECT count(*) AS n FROM analysis_runs WHERE revision_id='version-new'").first()).toMatchObject({n:1});
    expect(await target.DB.prepare("SELECT count(*) AS n FROM article_versions").first()).toMatchObject({n:2});
    expect(await target.DB.prepare("SELECT submitted_url,raw_update_json,source_archive_object_key FROM captures WHERE id='capture-large'").first()).toEqual({submitted_url:'https://example.test/huge?original=1',raw_update_json:telegram,source_archive_object_key:'captures/large/source-archive.json'});
    expect(await target.DB.prepare("SELECT status,error_code FROM jobs WHERE id='large-failure'").first()).toEqual({status:'failed',error_code:'source_storage_limit'});
    expect(await target.DB.prepare("SELECT count(*) AS n FROM article_versions WHERE capture_id='capture-large'").first()).toMatchObject({n:0});
    for(const key of ['captures/r/telegram.json','captures/r/archive.json','docs/new.json','raw/new.html','images/revision-new/img-1','captures/large/telegram.json','captures/large/source.bin','captures/large/document.json','captures/large/source-archive.json'])expect(target.files.has(key)).toBe(true);
  });
});
