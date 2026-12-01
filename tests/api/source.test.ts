import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { claimJob, handleProcessorRoute } from '../../src/api/jobs.ts';
import { publishSource, readArticleImage, readSourceObject, readCaptureArchive } from '../../src/api/source.ts';
import { CLEANUP_PROMPT_VERSION, READER_POLICY_VERSION } from '../../src/shared/reader-policy.ts';
import { createInitialHandlers } from '../../src/processor/capture.ts';
import { createCaptureHandler } from '../../src/processor/capture.ts';
import { createHttpProcessorClient, runSupervisor } from '../../src/processor/main.ts';
import { baseEnv, SQLiteD1 } from './sqlite-d1.ts';
import { tables, runBackup } from '../../scripts/backup.ts';
import { runRestore } from '../../scripts/restore.ts';

describe('immutable source publication and object retrieval', () => {
  let env: ReturnType<typeof baseEnv>;
  beforeEach(() => { env = baseEnv(); });
  afterEach(() => env.DB.close());

  it('publishes the source revision and cleanup job atomically; stores raw and document objects independently', async () => {
    await env.DB.prepare(`INSERT INTO captures (id, captured_at, submitted_url, raw_update_json, forwarded_text)
      VALUES ('capture-pub', '2026-11-30T00:00:00Z', NULL, '{"update_id":1}', 'saved text')`).run();
    await env.DB.prepare(`INSERT INTO jobs (id, capture_id, stage, status, created_at)
      VALUES ('job-pub', 'capture-pub', 'capture', 'queued', '2026-11-30T00:00:00Z')`).run();
    await env.DB.prepare(`INSERT INTO articles (id, captured_at, archived, bookmarked, assessments_visible, topics_json)
      VALUES ('article-capture-pub', '2026-11-30T00:00:00Z', 1, 1, 0, '["saved-topic"]')`).run();
    const lease = await claimJob(env, new Date('2026-11-30T00:01:00Z'), 'lease-pub-123456789012345');
    const document = { blocks: [{ id: 'p1', type: 'paragraph', text: 'Original wording.' }, { id: 'image-1', type: 'image', objectKey: 'telegram-image-1', alt: 'Lake', caption: 'Morning' }], completeness: 'complete' as const,
      sourceMetadata: { title: null, author: null, siteName: null, publishedAt: null } };
    const png = Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
    const rawSourceUrl = 'https://cdn.syndication.twimg.com/tweet-result?id=2125696384003371454';
    const payload = { leaseToken: lease!.leaseToken, rawUpdateJson: '{"update_id":1}', rawHtmlBase64: btoa('{"post":"raw capture"}'), sourceContentType: 'application/json', rawSourceUrl,
      finalUrl: null, document, media: [{ id: 'telegram-image-1', base64: btoa(String.fromCharCode(...png)), contentType: 'image/png', alt: 'Lake', caption: 'Morning', sourceUrl: null }] };
    const result = await publishSource(env, 'job-pub', payload, new Date('2026-11-30T00:02:00Z'));
    expect(result).toBe('ok');
    expect(await publishSource(env, 'job-pub', payload, new Date('2026-11-30T00:03:00Z'))).toBe('ok');
    const article = await env.DB.prepare('SELECT current_version_id, archived, bookmarked, assessments_visible, topics_json FROM articles WHERE id = ?').bind('article-capture-pub').first<Record<string, unknown>>();
    expect(article).toMatchObject({ current_version_id: 'version-capture-pub', archived: 1, bookmarked: 1, assessments_visible: 0, topics_json: '["saved-topic"]' });
    const version = await env.DB.prepare('SELECT original_url, source_url, document_json, raw_html_object_key, document_object_key, metadata_json FROM article_versions WHERE id = ?').bind('version-capture-pub').first<Record<string, unknown>>();
    expect(version?.original_url).toBeNull();
    expect(version?.source_url).toBe('');
    expect(JSON.parse(String(version?.document_json)).blocks[1].objectKey).toContain('/images/telegram-image-1');
    expect(JSON.parse(String(version?.metadata_json))).toMatchObject({ sourceContentType: 'application/json', rawSourceUrl });
    expect((await env.DB.prepare("SELECT stage, status FROM jobs WHERE stage = 'cleanup'").first<{ stage: string; status: string }>())).toEqual({ stage: 'cleanup', status: 'queued' });
    const cleanupPolicy = await env.DB.prepare("SELECT policy_snapshot_json FROM jobs WHERE stage = 'cleanup'").first<{ policy_snapshot_json: string }>();
    expect(JSON.parse(cleanupPolicy!.policy_snapshot_json)).toMatchObject({ version: READER_POLICY_VERSION, promptVersion: CLEANUP_PROMPT_VERSION, promptHash: expect.any(String), categories: [], preferences: [] });
    expect(env.files.size).toBe(4);
    const raw = await readSourceObject(env, 'version-capture-pub', 'raw');
    expect(raw.headers.get('content-type')).toBe('application/octet-stream');
    expect(raw.headers.get('content-disposition')).toContain('attachment');
    expect(await raw.text()).toBe('{"post":"raw capture"}');
    const archive = await readSourceObject(env, 'version-capture-pub', 'telegram');
    expect(await archive.text()).toBe('{"update_id":1}');
    const image = await readArticleImage(env, 'version-capture-pub', 'telegram-image-1');
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(image.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('archives inaccessible non-HTML content with truthful MIME provenance', async () => {
    const url = 'https://files.example/report.pdf';
    await env.DB.prepare('INSERT INTO captures (id,captured_at,submitted_url,raw_update_json,forwarded_text) VALUES (?,?,?,?,?)')
      .bind('capture-pdf','2026-11-30T00:00:00Z',url,'{"update_id":2}',null).run();
    await env.DB.prepare("INSERT INTO jobs (id,capture_id,stage,status,created_at) VALUES ('job-pdf','capture-pdf','capture','queued','2026-11-30T00:00:00Z')").run();
    const lease = await claimJob(env,new Date('2026-11-30T00:01:00Z'),'lease-pdf-123456789012345');
    const result = await publishSource(env,'job-pdf',{leaseToken:lease!.leaseToken,rawUpdateJson:'{"update_id":2}',rawHtmlBase64:btoa('%PDF-inaccessible-source'),sourceContentType:'application/pdf',rawSourceUrl:url,finalUrl:url,
      document:{blocks:[],captureKind:'blocked_link',completeness:'incomplete',warnings:['source_unavailable'],sourceMetadata:{title:null,author:null,siteName:null,publishedAt:null}}},new Date('2026-11-30T00:02:00Z'));
    expect(result).toBe('ok');
    const version=await env.DB.prepare("SELECT metadata_json FROM article_versions WHERE capture_id='capture-pdf'").first<{metadata_json:string}>();
    expect(JSON.parse(version!.metadata_json)).toMatchObject({sourceContentType:'application/pdf',rawSourceUrl:url,availability:'incomplete'});
    const capture=await env.DB.prepare("SELECT raw_object_key FROM captures WHERE id='capture-pdf'").first<{raw_object_key:string}>();
    expect(await env.ARTICLE_FILES.get(capture!.raw_object_key)).not.toBeNull();
  });

  it('rejects malformed ordered-list numbering before publication', async () => {
    const leaseToken = 'invalid-list-lease-token-123456';
    for (const list of [
      { id:'bad-start', type:'list', ordered:true, start:-1000001, items:['one'] },
      { id:'bad-continuation', type:'list', ordered:true, start:1, continuation:'true', items:['one'] },
      { id:'bad-values', type:'list', ordered:true, start:1, itemValues:[1,2], items:['one'] },
    ]) expect(await publishSource(env,'no-job',{leaseToken,rawUpdateJson:'{}',document:{blocks:[list]}},new Date('2026-11-30T00:01:00Z'))).toBe('invalid');
  });

  it('deduplicates exact fetched URLs into source history while retaining captures, preferences, and unchanged reading position', async () => {
    const publish = async (captureId: string, jobId: string, url: string, captureKind: 'fetched_link'|'telegram_post' = 'fetched_link', body='Same fetched story.') => {
      const rawUpdateJson = JSON.stringify({ update_id: captureId, message: { text: `A note ${url}` } });
      await env.DB.prepare('INSERT INTO captures (id,captured_at,submitted_url,raw_update_json,forwarded_text) VALUES (?,?,?,?,?)')
        .bind(captureId, '2026-11-30T00:00:00Z', url, rawUpdateJson, `A note ${url}`).run();
      await env.DB.prepare("INSERT INTO jobs (id,capture_id,stage,status,attempt,lease_token,lease_expires_at) VALUES (?,?,'capture','processing',1,?,'2026-11-30T00:10:00Z')")
        .bind(jobId, captureId, `${jobId}-lease-token-123456`).run();
      const payload = { leaseToken: `${jobId}-lease-token-123456`, rawUpdateJson,
        rawHtmlBase64: btoa('<article><p>Same fetched story.</p></article>'), finalUrl: url, canonicalUrl: 'https://example.test/canonical',
        document: { blocks: [{ id: 'p1', type: 'paragraph', text: body }], captureKind, completeness: 'complete', sourceMetadata: { title: 'Story', author: null, siteName: 'Example', publishedAt: null } } };
      return { result: await publishSource(env, jobId, payload, new Date('2026-11-30T00:02:00Z')), payload };
    };
    const url = 'https://example.test/story?edition=1';
    const articleIdFor=(submittedUrl:string)=>`article-${createHash('sha256').update(submittedUrl).digest('hex')}`;
    await env.DB.prepare("INSERT INTO categories (id,name) VALUES ('saved-category','Saved')").run();
    expect((await publish('cap-url-1','job-url-1',url)).result).toBe('ok');
    await env.DB.prepare("UPDATE articles SET archived=1,bookmarked=1,assessments_visible=0,category_id='saved-category',topics_json='[\"saved\"]',manual_order=12,reading_position_json=? WHERE id=?")
      .bind(JSON.stringify({ revisionId:'version-cap-url-1',blockId:'p1',fraction:0.55 }),articleIdFor(url)).run();
    const repeated = await publish('cap-url-2','job-url-2',url);
    expect(repeated.result).toBe('ok');
    expect(await publishSource(env,'job-url-2',repeated.payload,new Date('2026-11-30T00:03:00Z'))).toBe('ok');
    expect((await publish('cap-query','job-query','https://example.test/story?edition=2')).result).toBe('ok');
    expect((await publish('cap-post','job-post',url,'telegram_post','First explicit supplied post.')).result).toBe('ok');
    expect((await publish('cap-post-2','job-post-2',url,'telegram_post','Second explicit supplied post.')).result).toBe('ok');
    expect((await env.DB.prepare('SELECT count(*) AS n FROM articles').first<{n:number}>())?.n).toBe(4);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM article_versions WHERE original_url=?').bind(url).first<{n:number}>())?.n).toBe(4);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM captures WHERE id IN (?,?,?,?)').bind('cap-url-1','cap-url-2','cap-post','cap-post-2').first<{n:number}>())?.n).toBe(4);
    expect((await env.DB.prepare('SELECT article_id FROM article_versions WHERE capture_id IN (?,?) ORDER BY capture_id').bind('cap-post','cap-post-2').all()).results).toEqual([{article_id:'article-cap-post'},{article_id:'article-cap-post-2'}]);
    const preferences = await env.DB.prepare("SELECT id,current_version_id,archived,bookmarked,assessments_visible,category_id,topics_json,manual_order,reading_position_json FROM articles WHERE id=?").bind(articleIdFor(url)).first<Record<string,unknown>>();
    expect(preferences).toMatchObject({ id:articleIdFor(url),current_version_id:'version-cap-url-2',archived:1,bookmarked:1,assessments_visible:0,category_id:'saved-category',topics_json:'["saved"]',manual_order:12,reading_position_json:JSON.stringify({revisionId:'version-cap-url-2',blockId:'p1',fraction:0.55}) });
    const capture = await env.DB.prepare("SELECT raw_object_key FROM captures WHERE id='cap-url-2'").first<{raw_object_key:string}>();
    expect(await env.ARTICLE_FILES.get(capture!.raw_object_key)).not.toBeNull();
    expect((await env.DB.prepare("SELECT status,article_id,revision_id FROM jobs WHERE id='job-url-2'").first<Record<string,unknown>>())).toMatchObject({status:'ready',article_id:articleIdFor(url),revision_id:'version-cap-url-2'});
    const changed=await publish('cap-url-3','job-url-3',url,'fetched_link','Changed fetched contents.');
    expect(changed.result).toBe('ok');
    const changedPreferences=await env.DB.prepare('SELECT current_version_id,reading_position_json FROM articles WHERE id=?').bind(articleIdFor(url)).first<Record<string,unknown>>();
    expect(changedPreferences).toMatchObject({current_version_id:'version-cap-url-3',reading_position_json:JSON.stringify({revisionId:'version-cap-url-2',blockId:'p1',fraction:0.55})});
    expect((await env.DB.prepare('SELECT count(*) AS n FROM article_versions WHERE original_url=?').bind(url).first<{n:number}>())?.n).toBe(5);
    const raceUrl='https://example.test/story?edition=race';
    const concurrent=await Promise.all([publish('cap-race-1','job-race-1',raceUrl),publish('cap-race-2','job-race-2',raceUrl)]);
    expect(concurrent.map(item=>item.result)).toEqual(['ok','ok']);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM articles WHERE id=?').bind(articleIdFor(raceUrl)).first<{n:number}>())?.n).toBe(1);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM article_versions WHERE article_id=?').bind(articleIdFor(raceUrl)).first<{n:number}>())?.n).toBe(2);
    expect((await env.DB.prepare("SELECT status FROM jobs WHERE id IN ('job-race-1','job-race-2') ORDER BY id").all()).results).toEqual([{status:'ready'},{status:'ready'}]);
  });

  it('promotes only an empty exact-URL blocked article when full fetched content becomes available', async () => {
    const url = 'https://www.linkedin.com/posts/example-post';
    const publish = async (captureId: string, jobId: string, captureKind: 'blocked_link'|'supplied_fallback'|'telegram_post'|'fetched_link', blocks: unknown[], completeness: 'complete'|'incomplete') => {
      await env.DB.prepare('INSERT INTO captures (id,captured_at,submitted_url,raw_update_json) VALUES (?,?,?,?)')
        .bind(captureId,'2026-11-30T00:00:00Z',url,JSON.stringify({update_id:captureId})).run();
      const token = `${jobId}-lease-token-123456`;
      await env.DB.prepare("INSERT INTO jobs (id,capture_id,stage,status,attempt,lease_token,lease_expires_at) VALUES (?,?,'capture','processing',1,?,'2026-11-30T00:10:00Z')")
        .bind(jobId,captureId,token).run();
      return publishSource(env,jobId,{leaseToken:token,rawUpdateJson:JSON.stringify({update_id:captureId}),rawHtmlBase64:btoa('<html>synthetic capture</html>'),finalUrl:url,
        document:{captureKind,completeness,blocks,sourceMetadata:{title:'Synthetic LinkedIn post',author:null,siteName:'LinkedIn',publishedAt:null}}},new Date('2026-11-30T00:02:00Z'));
    };

    await env.DB.prepare("INSERT INTO categories (id,name) VALUES ('linkedin-category','LinkedIn')").run();
    expect(await publish('blocked-capture','blocked-job','blocked_link',[],'incomplete')).toBe('ok');
    const originalArticleId = 'article-blocked-capture';
    await env.DB.prepare(`UPDATE articles SET archived=1,bookmarked=1,assessments_visible=0,category_id='linkedin-category',
      topics_json='["kept-topic"]',manual_order=17 WHERE id=?`).bind(originalArticleId).run();
    const oldVersion = await env.DB.prepare('SELECT id,document_object_key,raw_html_object_key FROM article_versions WHERE article_id=?').bind(originalArticleId).first<{id:string;document_object_key:string;raw_html_object_key:string}>();
    await env.DB.prepare("INSERT INTO analysis_runs (id,revision_id,stage,status,input_hash,provenance_json,result_json,assessments_json) VALUES ('blocked-analysis',?,'cleanup','accepted','blocked-hash','{}','{}','[]')")
      .bind(oldVersion!.id).run();
    const oldDocumentObject = await env.ARTICLE_FILES.get(oldVersion!.document_object_key);
    const oldRawObject = await env.ARTICLE_FILES.get(oldVersion!.raw_html_object_key);
    expect(oldDocumentObject).not.toBeNull(); expect(oldRawObject).not.toBeNull();

    expect(await publish('fetched-capture','fetched-job','fetched_link',[{id:'p1',type:'paragraph',text:'Full public post text.'}],'complete')).toBe('ok');
    const after = await env.DB.prepare(`SELECT id,current_version_id,archived,bookmarked,assessments_visible,category_id,topics_json,manual_order
      FROM articles WHERE id=?`).bind(originalArticleId).first<Record<string,unknown>>();
    expect(after).toMatchObject({id:originalArticleId,current_version_id:'version-fetched-capture',archived:1,bookmarked:1,assessments_visible:0,
      category_id:'linkedin-category',topics_json:'["kept-topic"]',manual_order:17});
    expect(await env.DB.prepare('SELECT count(*) AS n FROM articles').first()).toMatchObject({n:1});
    expect(await env.DB.prepare('SELECT id FROM article_versions WHERE id=?').bind(oldVersion!.id).first()).not.toBeNull();
    expect(await env.DB.prepare("SELECT id FROM analysis_runs WHERE id='blocked-analysis'").first()).not.toBeNull();
    expect(await env.ARTICLE_FILES.get(oldVersion!.document_object_key)).not.toBeNull();
    expect(await env.ARTICLE_FILES.get(oldVersion!.raw_html_object_key)).not.toBeNull();
  });

  it('does not promote supplied fallback, nonempty blocked captures, or Telegram posts by URL alone', async () => {
    const url = 'https://www.linkedin.com/posts/shared-link';
    const publish = async (captureId:string,jobId:string,captureKind:'supplied_fallback'|'blocked_link'|'telegram_post'|'fetched_link',blocks:unknown[])=>{
      await env.DB.prepare('INSERT INTO captures (id,captured_at,submitted_url,raw_update_json) VALUES (?,?,?,?)').bind(captureId,'2026-11-30T00:00:00Z',url,'{}').run();
      const token=`${jobId}-lease-token-123456`;
      await env.DB.prepare("INSERT INTO jobs (id,capture_id,stage,status,attempt,lease_token,lease_expires_at) VALUES (?,?,'capture','processing',1,?,'2026-11-30T00:10:00Z')").bind(jobId,captureId,token).run();
      return publishSource(env,jobId,{leaseToken:token,rawUpdateJson:'{}',rawHtmlBase64:btoa('<html>synthetic</html>'),finalUrl:url,
        document:{captureKind,completeness:captureKind==='telegram_post'||captureKind==='fetched_link'?'complete':'incomplete',blocks,
          sourceMetadata:{title:'Synthetic',author:null,siteName:'LinkedIn',publishedAt:null}}},new Date('2026-11-30T00:02:00Z'));
    };
    expect(await publish('fallback-other','fallback-other-job','supplied_fallback',[{id:'fallback',type:'paragraph',text:'Supplied text'}])).toBe('ok');
    expect(await publish('blocked-nonempty','blocked-nonempty-job','blocked_link',[{id:'blocked',type:'paragraph',text:'Partial text'}])).toBe('ok');
    expect(await publish('telegram-post','telegram-post-job','telegram_post',[{id:'post',type:'paragraph',text:'Forwarded post'}])).toBe('ok');
    const idsBefore = (await env.DB.prepare('SELECT id,current_version_id FROM articles ORDER BY id').all<{id:string;current_version_id:string}>()).results;
    expect(await publish('fetched-public','fetched-public-job','fetched_link',[{id:'full',type:'paragraph',text:'Full public fetched text'}])).toBe('ok');
    expect((await env.DB.prepare('SELECT count(*) AS n FROM articles').first<{n:number}>())?.n).toBe(4);
    for (const prior of idsBefore) expect(await env.DB.prepare('SELECT current_version_id FROM articles WHERE id=?').bind(prior.id).first()).toEqual({current_version_id:prior.current_version_id});
    expect(await env.DB.prepare("SELECT id FROM articles WHERE id LIKE 'article-fetched-public'").first()).toBeNull();
    const fetchedId=`article-${createHash('sha256').update(url).digest('hex')}`;
    expect(await env.DB.prepare('SELECT id,current_version_id FROM articles WHERE id=?').bind(fetchedId).first()).toEqual({id:fetchedId,current_version_id:'version-fetched-public'});
  });

  it('keeps blocked-link supplied caption and photo reachable through capture, publication, backup, and restore',async()=>{
    const privateUrl='https://www.linkedin.com/posts/example';
    const rawUpdate=JSON.stringify({update_id:901,message:{message_id:4,caption:`My field notes ${privateUrl}`,caption_entities:[],photo:[{file_id:'photo-file'}]}});
    await env.DB.prepare(`INSERT INTO captures(id,telegram_update_id,telegram_message_id,submitted_url,captured_at,forwarded_text,media_json,raw_update_json)
      VALUES('fallback-capture',901,4,?,'2026-11-30T00:00:00Z',?,?,?)`)
      .bind(privateUrl,`My field notes ${privateUrl}`,JSON.stringify([{fileId:'photo-file',fileUniqueId:'photo-unique',kind:'photo',mimeType:null}]),rawUpdate).run();
    await env.DB.prepare("INSERT INTO jobs(id,capture_id,stage,status,created_at) VALUES('fallback-job','fallback-capture','capture','queued','2026-11-30T00:00:00Z')").run();
    const lease=await claimJob(env,new Date('2026-11-30T00:01:00Z'),'fallback-lease-token-123456');
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,7,8,9]);
    const client={readCapture:async()=>({captureId:'fallback-capture',submittedUrl:privateUrl,capturedAt:'2026-11-30T00:00:00Z',forwardedText:`My field notes ${privateUrl}`,mediaJson:JSON.stringify([{fileId:'photo-file',fileUniqueId:'photo-unique',kind:'photo',mimeType:null}]),rawUpdateJson:rawUpdate}),
      readTelegramMedia:async()=>({bytes:png,contentType:'image/png'}),publishSource:async(_lease:unknown,payload:Record<string,unknown>)=>await publishSource(env,'fallback-job',{...payload,leaseToken:lease!.leaseToken} as never,new Date('2026-11-30T00:02:00Z'))==='ok'} as never;
    const loginHtml='<html><body>Sign in to LinkedIn</body></html>';
    const handler=createCaptureHandler(client,{fetchSource:async(url,options)=>({submittedUrl:url,finalUrl:url,status:200,contentType:'text/html',rawBytes:new TextEncoder().encode(loginHtml),rawHtml:loginHtml,text:null,media:[],capturedAt:options?.capturedAt??'2026-11-30T00:00:00Z'})});
    await handler(lease!,new AbortController().signal);
    const version=await env.DB.prepare("SELECT id,document_json FROM article_versions WHERE article_id='article-fallback-capture'").first<{id:string;document_json:string}>();
    const savedDocument=JSON.parse(version!.document_json);expect(savedDocument).toMatchObject({captureKind:'supplied_fallback',completeness:'incomplete',warnings:['source_blocked']});
    expect(savedDocument.blocks[0].text).toBe(`My field notes ${privateUrl}`);expect(savedDocument.blocks[1]).toMatchObject({type:'image',caption:`My field notes ${privateUrl}`});
    const imageBlock=savedDocument.blocks.find((block:{type:string})=>block.type==='image');expect(imageBlock.objectKey).not.toBe('');
    const root=await mkdtemp(join(tmpdir(),'reader-fallback-roundtrip-'));const backupDir=join(root,'backup');
    try{
      const quoted=(value:unknown)=>value===null?'NULL':typeof value==='number'?String(value):`'${String(value).replace(/'/g,"''")}'`;
      let sql='PRAGMA defer_foreign_keys=TRUE;\n';for(const table of tables){const rows=await env.DB.prepare(`SELECT * FROM ${table}`).all<Record<string,unknown>>();for(const row of rows.results){const cols=Object.keys(row);sql+=`INSERT INTO "${table}" (${cols.map(col=>`"${col}"`).join(',')}) VALUES (${cols.map(col=>quoted(row[col])).join(',')});\n`;}}
      const backup=await runBackup({destination:backupDir,bucket:'personal-reader-files',accountId:'0123456789abcdef',transport:{async exportSql(){return sql;},async getObject(_bucket,key){const object=await env.ARTICLE_FILES.get(key);if(!object)throw new Error(`missing ${key}`);return{bytes:new Uint8Array(await new Response(object.body).arrayBuffer())};}}});
      expect(backup.status).toBe('written');
      const manifest=JSON.parse(await readFile(join(backupDir,'manifest.json'),'utf8')) as {files:{key:string;path:string;sha256:string;byteLength:number;httpMetadata:{contentType:string;contentDisposition:string;cacheControl?:string}}[]};
      const restored=baseEnv();const stored=new Map<string,{bytes:Uint8Array;httpMetadata:{contentType:string;contentDisposition:string;cacheControl?:string}}>();
      try{
        const query=async(statement:string,params:unknown[])=>{
          if(statement==='SELECT name FROM d1_migrations')return ['0001.sql','0002_capture_raw_telegram_update.sql','0003_original_url_nullable.sql','0004_cleanup_policy_snapshot.sql','0005_reading_position.sql','0006_plain_text_search.sql','0007_fact_check_active_job.sql','0008_capture_source_archive.sql','0009_diagnostic_events.sql','0010_article_deletion.sql'].map(name=>({name}));
          const prepared=restored.DB.prepare(statement).bind(...params);if(statement.startsWith('SELECT'))return(await prepared.all()).results;await prepared.run();return[];
        };
        const result=await runRestore({directory:backupDir,accountId:'fedcba9876543210',bucket:'personal-reader-recovery',databaseId:'fedcba9876543210',transport:{query,async getObject(key){return stored.get(key)??null;},async putObject(key,object){stored.set(key,{bytes:object.bytes.slice(),httpMetadata:{...object.httpMetadata}});await restored.ARTICLE_FILES.put(key,object.bytes,{httpMetadata:object.httpMetadata});}}});
        expect(result.records).toBeGreaterThan(0);
        const restoredVersion=await restored.DB.prepare('SELECT document_json FROM article_versions WHERE id=?').bind(version!.id).first<{document_json:string}>();expect(JSON.parse(restoredVersion!.document_json)).toEqual(savedDocument);
        const restoredImage=await readArticleImage(restored as never,version!.id,imageBlock.objectKey.split('/').at(-1)!);expect(new Uint8Array(await restoredImage.arrayBuffer())).toEqual(png);
        expect((await restored.DB.prepare("SELECT article_id FROM article_search WHERE article_search MATCH 'field' ").all()).results).toEqual([{article_id:'article-fallback-capture'}]);
        expect(manifest.files.some(file=>file.key==='')).toBe(false);
      }finally{restored.DB.close();}
    }finally{await rm(root,{recursive:true,force:true});}
  });

  it('rejects stale publication before writing source objects', async () => {
    await env.DB.prepare("INSERT INTO captures (id, captured_at) VALUES ('stale-capture', '2026-11-30T00:00:00Z')").run();
    await env.DB.prepare("INSERT INTO jobs (id, capture_id, stage, status, lease_token, lease_expires_at) VALUES ('stale-job', 'stale-capture', 'capture', 'processing', 'current-lease-token', '2026-11-30T00:01:00Z')").run();
    const result = await publishSource(env, 'stale-job', { leaseToken: 'old-lease-token-1234567890', rawUpdateJson: '{}', document: { blocks: [] } }, new Date('2026-11-30T00:00:30Z'));
    expect(result).toBe('stale');
    expect(env.files.size).toBe(0);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM article_versions').first<{ n: number }>())?.n).toBe(0);
  });

  it('archives a source that exceeds the conservative D1 row budget and records terminal failure', async () => {
    await env.DB.prepare("INSERT INTO captures (id,captured_at,submitted_url,raw_update_json,forwarded_text) VALUES ('large-capture','2026-11-30T00:00:00Z','https://example.test/large','{}','note')").run();
    await env.DB.prepare("INSERT INTO jobs (id,capture_id,stage,status,attempt,lease_token,lease_expires_at) VALUES ('large-job','large-capture','capture','processing',1,'large-lease-token-123456789','2026-11-30T00:10:00Z')").run();
    const text = 'x'.repeat(1_910_000);
    const payload={ leaseToken: 'large-lease-token-123456789', rawUpdateJson: '{"update_id":7}', rawHtmlBase64: btoa('<p>exact raw</p>'), finalUrl: 'https://example.test/large', canonicalUrl: null,
      document: { blocks: [{ id: 'p1', type: 'paragraph', text }], completeness: 'complete', sourceMetadata: { title: null, author: null, siteName: null, publishedAt: null } } };
    const result = await publishSource(env, 'large-job', payload, new Date('2026-11-30T00:01:00Z'));
    expect(result).toBe('source_storage_limit');
    const objectCount=env.files.size;
    expect(await publishSource(env,'large-job',payload,new Date('2026-11-30T00:02:00Z'))).toBe('source_storage_limit');
    expect(env.files.size).toBe(objectCount);
    expect(await env.DB.prepare('SELECT current_version_id FROM articles WHERE id=?').bind('article-large-capture').first()).toBeNull();
    expect(await env.DB.prepare('SELECT count(*) AS n FROM article_versions').first<{ n: number }>()).toMatchObject({ n: 0 });
    expect(await env.DB.prepare('SELECT status,error_code,lease_token FROM jobs WHERE id=?').bind('large-job').first()).toMatchObject({ status: 'failed', error_code: 'source_storage_limit', lease_token: null });
    const capture = await env.DB.prepare('SELECT raw_object_key,source_archive_object_key FROM captures WHERE id=?').bind('large-capture').first<{ raw_object_key: string; source_archive_object_key: string }>();
    expect(capture?.source_archive_object_key).toContain('source-archive.json');
    const response = await readCaptureArchive(env, 'large-capture');
    expect(response.headers.get('content-disposition')).toContain('attachment');
    const archive = JSON.parse(await response.text());
    expect(archive).toMatchObject({ captureId: 'large-capture', submittedUrl: 'https://example.test/large', inputHash: expect.any(String), rawSourceKey: expect.any(String), documentKey: expect.any(String), images: [] });
    expect(await (await readCaptureArchive(env,'large-capture','raw')).text()).toBe('<p>exact raw</p>');
    expect(await (await readCaptureArchive(env,'large-capture','telegram')).text()).toBe('{"update_id":7}');
    expect(JSON.parse(await (await readCaptureArchive(env,'large-capture','document')).text()).blocks[0].text).toBe(text);
  });

  it('rechecks the lease at D1 commit time after private object uploads complete', async () => {
    await env.DB.prepare("INSERT INTO captures (id, captured_at) VALUES ('expired-capture', '2026-11-30T00:00:00Z')").run();
    await env.DB.prepare("INSERT INTO jobs (id, capture_id, stage, status, attempt, lease_token, lease_expires_at) VALUES ('expired-job', 'expired-capture', 'capture', 'processing', 1, 'expired-lease-token-123', '2026-11-30T00:03:00.000Z')").run();
    let commitNow = new Date('2026-11-30T00:02:00Z');
    const put = env.ARTICLE_FILES.put;
    env.ARTICLE_FILES.put = async (...args) => { const result = await put.apply(env.ARTICLE_FILES, args); commitNow = new Date('2026-11-30T00:04:00Z'); return result; };
    const result = await publishSource(env, 'expired-job', { leaseToken: 'expired-lease-token-123', rawUpdateJson: '{}', document: { blocks: [{ id: 'p1', type: 'paragraph', text: 'Should stay unpublished.' }] } }, new Date('2026-11-30T00:02:00Z'), () => commitNow);
    expect(result).toBe('stale');
    expect((await env.DB.prepare("SELECT status FROM jobs WHERE id = 'expired-job'").first<{ status: string }>())?.status).toBe('processing');
    expect((await env.DB.prepare('SELECT count(*) AS n FROM article_versions').first<{ n: number }>())?.n).toBe(0);
  });

  it('isolates overlapping lease object writes and keeps the winning document retrievable', async () => {
    await env.DB.prepare("INSERT INTO captures (id, captured_at, raw_update_json) VALUES ('race-capture', '2026-11-30T00:00:00Z', '{}')").run();
    await env.DB.prepare("INSERT INTO jobs (id, capture_id, stage, status, created_at) VALUES ('race-job', 'race-capture', 'capture', 'queued', '2026-11-30T00:00:00Z')").run();
    const first = await claimJob(env, new Date('2026-11-30T00:00:00Z'), 'race-lease-first-12345678');
    let signalOld!: () => void; let releaseOld!: () => void;
    const oldStarted = new Promise<void>((resolve) => { signalOld = resolve; });
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    const put = env.ARTICLE_FILES.put;
    env.ARTICLE_FILES.put = async (key, ...rest) => {
      if (key.includes('/attempt-1/') && key.endsWith('/document.json')) { signalOld(); await oldGate; }
      return put.call(env.ARTICLE_FILES, key, ...rest);
    };
    let oldCommitTime = new Date('2026-11-30T00:01:00Z');
    const oldPayload = { leaseToken: first!.leaseToken, rawUpdateJson: '{}', document: { blocks: [{ id: 'p1', type: 'paragraph', text: 'Old body.' }] } };
    const oldPublish = publishSource(env, 'race-job', oldPayload, new Date('2026-11-30T00:01:00Z'), () => oldCommitTime);
    await oldStarted;
    const second = await claimJob(env, new Date('2026-11-30T00:11:00Z'), 'race-lease-second-12345678');
    expect(second?.attempt).toBe(2);
    const newPayload = { leaseToken: second!.leaseToken, rawUpdateJson: '{}', document: { blocks: [{ id: 'p1', type: 'paragraph', text: 'New body.' }] } };
    expect(await publishSource(env, 'race-job', newPayload, new Date('2026-11-30T00:12:00Z'), () => new Date('2026-11-30T00:12:00Z'))).toBe('ok');
    oldCommitTime = new Date('2026-11-30T00:22:00Z');
    releaseOld();
    expect(await oldPublish).toBe('stale');
    const row = await env.DB.prepare("SELECT document_object_key, document_json FROM article_versions WHERE id = 'version-race-capture'").first<{ document_object_key: string; document_json: string }>();
    const object = await env.ARTICLE_FILES.get(row!.document_object_key);
    expect(row!.document_object_key).not.toContain('/attempt-1/');
    expect(await new Response(object!.body).text()).toContain('New body.');
    expect(JSON.parse(row!.document_json).blocks[0].text).toBe('New body.');
  });

  it('serves referenced legacy immutable image keys while rejecting unreferenced names', async () => {
    await env.DB.prepare("INSERT INTO captures (id, captured_at) VALUES ('legacy-capture', '2025-01-01T00:00:00Z')").run();
    await env.DB.prepare("INSERT INTO articles (id, captured_at) VALUES ('legacy-article', '2025-01-01T00:00:00Z')").run();
    const legacyKey = 'articles/legacy-article/revisions/legacy-version/images/image-1';
    const document = JSON.stringify({ blocks: [{ id: 'image-1', type: 'image', objectKey: legacyKey, alt: 'Old image', caption: null }] });
    await env.DB.prepare(`INSERT INTO article_versions
      (id, article_id, capture_id, revision, title, source_name, source_url, document_json, document_object_key, metadata_json, input_hash)
      VALUES ('legacy-version', 'legacy-article', 'legacy-capture', 1, 'Legacy', 'Example', 'https://example.test', ?, 'legacy-document', '{}', 'legacy-hash')`).bind(document).run();
    await env.DB.prepare("UPDATE articles SET current_version_id = 'legacy-version' WHERE id = 'legacy-article'").run();
    const png = Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
    env.files.set(legacyKey, { bytes: png, contentType: 'image/png' });

    const response = await readArticleImage(env, 'legacy-version', 'image-1');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toContain('private');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
    expect((await readArticleImage(env, 'legacy-version', 'unreferenced')).status).toBe(404);
  });

  it('runs the live-lease HTTP capture handler through SQLite and publishes before cleanup', async () => {
    // Workerd/Miniflare reports total SQLite changes, including FTS trigger writes.
    env.DB.reportTotalChanges = true;
    let finishChangeCount: number | undefined;
    const nativeBatch = env.DB.batch.bind(env.DB);
    env.DB.batch = async (statements) => {
      const results = await nativeBatch(statements);
      const finishIndex = statements.findIndex((statement) => statement._sql.includes('UPDATE jobs SET status = ?, article_id = ?'));
      if (finishIndex >= 0) finishChangeCount = results[finishIndex]?.meta?.changes;
      return results;
    };
    const rawUpdate = JSON.stringify({ update_id: 71, message: { message_id: 9, text: 'Café 😀\n\nRepeated text.' } });
    await env.DB.prepare(`INSERT INTO captures (id, captured_at, forwarded_text, raw_update_json)
      VALUES ('int-capture', '2026-11-30T00:00:00Z', 'Café 😀\n\nRepeated text.', ? )`).bind(rawUpdate).run();
    await env.DB.prepare("INSERT INTO jobs (id, capture_id, stage, status, created_at) VALUES ('int-job', 'int-capture', 'capture', 'queued', '2026-11-30T00:00:00Z')").run();
    const sourceResponses: number[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      const response = await handleProcessorRoute(request, env, path);
      if (path.endsWith('/source')) sourceResponses.push(response.status);
      return response;
    };
    const client = createHttpProcessorClient('https://reader.test', 'processor-secret', fetcher);
    const controller = new AbortController();
    await runSupervisor(client, createInitialHandlers(client), { signal: controller.signal,
      wait: async (_milliseconds, signal) => {
        if (signal === controller.signal) { controller.abort(); return; }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      } });
    const article = await env.DB.prepare(`SELECT a.current_version_id, v.original_url, v.document_json FROM articles a JOIN article_versions v ON v.id = a.current_version_id WHERE a.id = 'article-int-capture'`).first<{ current_version_id: string; original_url: string | null; document_json: string }>();
    expect(article?.current_version_id).toBe('version-int-capture');
    expect(article?.original_url).toBeNull();
    expect(JSON.parse(article!.document_json).blocks.map((block: { text?: string }) => block.text).filter(Boolean)).toEqual(['Café 😀', 'Repeated text.']);
    expect((await env.DB.prepare("SELECT status FROM jobs WHERE id = 'int-job'").first<{ status: string }>())?.status).toBe('ready');
    expect((await env.DB.prepare("SELECT status FROM jobs WHERE stage = 'cleanup'").first<{ status: string }>())?.status).toBe('queued');
    expect(env.files.size).toBe(3);
    expect(finishChangeCount).toBeGreaterThan(1);
    expect(sourceResponses).toEqual([200]);
  });

  it('backfills nullable source addresses while preserving immutable trigger coverage', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(readFileSync(resolve('migrations/0001.sql'), 'utf8'));
      db.exec("INSERT INTO captures(id,captured_at) VALUES('old-capture','2026-11-30')");
      db.exec("INSERT INTO articles(id,captured_at) VALUES('old-article','2026-11-30')");
      db.exec("INSERT INTO article_versions(id,article_id,capture_id,revision,title,source_name,source_url,document_json,document_object_key,metadata_json,input_hash) VALUES('old-version','old-article','old-capture',1,'T','S','https://example.test','{}','doc','{}','hash')");
      db.exec(readFileSync(resolve('migrations/0003_original_url_nullable.sql'), 'utf8'));
      expect((db.prepare('SELECT original_url FROM article_versions WHERE id = ?').get('old-version') as { original_url: string }).original_url).toBe('https://example.test');
      expect(() => db.prepare("UPDATE article_versions SET title='Tampered' WHERE id='old-version'").run()).toThrow(/immutable/);
    } finally { db.close(); }
  });
});
