import type { CaptureStatus, D1Database } from '../shared/contracts.ts';

export async function listUnpublishedCaptures(db: D1Database): Promise<CaptureStatus[]> {
  const result = await db.prepare(`SELECT c.id, c.submitted_url AS submittedUrl, c.captured_at AS capturedAt, j.status, j.error_code AS errorCode
    FROM captures c JOIN jobs j ON j.id = (
      SELECT latest.id FROM jobs latest WHERE latest.capture_id = c.id AND latest.stage = 'capture'
      ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1
    )
    WHERE j.status IN ('queued', 'processing', 'failed')
      AND NOT EXISTS (SELECT 1 FROM article_versions v WHERE v.capture_id = c.id)
    ORDER BY c.captured_at DESC, c.id DESC LIMIT 50`).all<CaptureStatus>();
  return result.results.map((capture)=>capture.errorCode?capture:{id:capture.id,submittedUrl:capture.submittedUrl,capturedAt:capture.capturedAt,status:capture.status});
}
