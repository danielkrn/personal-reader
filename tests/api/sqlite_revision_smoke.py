import json
import sqlite3
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
MIGRATION = ROOT / "migrations" / "0001.sql"
DETAIL_QUERY = """
SELECT a.current_version_id, v.title, v.source_name, v.source_url, v.canonical_url, v.document_json
FROM articles a
JOIN article_versions v ON v.id = a.current_version_id AND v.article_id = a.id
WHERE a.id = ?
"""
ANALYSIS_QUERY = """
SELECT run.id, run.stage, run.assessments_json FROM analysis_runs run
WHERE run.revision_id = ? AND run.status = 'accepted' AND NOT EXISTS (
  SELECT 1 FROM analysis_runs newer
  WHERE newer.revision_id = run.revision_id AND newer.stage = run.stage AND newer.status = 'accepted'
    AND (newer.created_at > run.created_at OR (newer.created_at = run.created_at AND newer.id > run.id))
)
ORDER BY run.stage ASC, run.created_at DESC, run.id DESC
"""


class RevisionPersistenceSmoke(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.executescript(MIGRATION.read_text())
        self.db.execute("INSERT INTO captures(id,captured_at) VALUES('c1','2026-11-30')")
        self.db.execute("INSERT INTO articles(id,captured_at) VALUES('a','2026-11-30')")

    def add_version(self, version_id, revision, url, canonical, text):
        document = '{"blocks":[{"text":"' + text + '"}]}'
        self.db.execute(
            """INSERT INTO article_versions
            (id,article_id,capture_id,revision,title,generated_title,source_name,author,published_at,reading_minutes,
             source_url,canonical_url,document_json,document_object_key,metadata_json,input_hash)
            VALUES(?,?,?,?,?,?,?,NULL,NULL,4,?,?,?,?,?,?)""",
            (version_id, "a", "c1", revision, "Title " + version_id, 0, "Source " + version_id,
             url, canonical, document, "docs/" + version_id, "{}", "hash-" + version_id),
        )

    def add_analysis(self, run_id, revision_id, stage, status, assessments, input_hash, created_at='2026-11-30T10:00:00Z'):
        self.db.execute(
            """INSERT INTO analysis_runs
            (id,revision_id,stage,status,input_hash,provenance_json,assessments_json,created_at)
            VALUES(?,?,?,?,?,'{}',?,?)""",
            (run_id, revision_id, stage, status, input_hash, assessments, created_at),
        )

    def current_assessments(self, article_id):
        revision_id = self.db.execute("SELECT current_version_id FROM articles WHERE id=?", (article_id,)).fetchone()[0]
        rows = self.db.execute(ANALYSIS_QUERY, (revision_id,)).fetchall()
        return [item for row in rows for item in json.loads(row[2])]

    def test_detail_uses_current_source_revision_and_its_latest_analysis(self):
        self.add_version("v1", 1, "https://source.test/one", "https://canon.test/one", "revisiononeword")
        self.db.execute("UPDATE articles SET current_version_id='v1' WHERE id='a'")
        self.add_analysis("r1", "v1", "fact-check", "accepted", '["assessment one"]', "h1")
        self.add_version("v2", 2, "https://source.test/two?x=2", "https://canon.test/two", "revisiontwoword")
        self.db.execute("UPDATE articles SET current_version_id='v2',bookmarked=1,assessments_visible=0 WHERE id='a'")
        self.add_analysis("r2", "v2", "fact-check", "accepted", '["assessment two"]', "h2", "2026-11-30T11:00:00Z")
        self.add_analysis("c2a", "v2", "cleanup", "accepted", '["cleanup assessment"]', "c2a", "2026-11-30T11:00:00Z")
        self.add_analysis("c2z", "v2", "cleanup", "accepted", '["latest cleanup assessment"]', "c2z", "2026-11-30T11:00:00Z")
        self.add_analysis("pending-fact", "v2", "fact-check", "pending", '["pending assessment"]', "p1", "2026-11-30T12:00:00Z")
        self.add_analysis("rejected-clean", "v2", "cleanup", "rejected", '["rejected assessment"]', "rj1", "2026-11-30T12:00:00Z")
        row = self.db.execute(DETAIL_QUERY, ("a",)).fetchone()
        self.assertEqual(row[0:5], ("v2", "Title v2", "Source v2", "https://source.test/two?x=2", "https://canon.test/two"))
        self.assertIn("revisiontwoword", row[5])
        self.assertEqual(self.current_assessments("a"), ["latest cleanup assessment", "assessment two"])
        self.assertNotIn("assessment one", self.current_assessments("a"))

        self.add_analysis("c3", "v2", "cleanup", "accepted", '[]', "c3", "2026-11-30T13:00:00Z")
        self.assertEqual(self.current_assessments("a"), ["assessment two"])
        self.add_analysis("r3", "v2", "fact-check", "accepted", '["reanalysis"]', "h3", "2026-11-30T14:00:00Z")
        row = self.db.execute(DETAIL_QUERY, ("a",)).fetchone()
        self.assertEqual(row[0], "v2")
        self.assertIn("revisiontwoword", row[5])
        self.assertEqual(self.current_assessments("a"), ["reanalysis"])
        self.assertEqual(self.db.execute("SELECT bookmarked,assessments_visible FROM articles WHERE id='a'").fetchone(), (1, 0))
        self.assertEqual(self.db.execute("SELECT count(*) FROM article_search WHERE article_search MATCH 'revisiononeword'").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT count(*) FROM article_search WHERE article_search MATCH 'revisiontwoword'").fetchone()[0], 1)

        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE article_versions SET source_url='https://tampered.test' WHERE id='v2'")
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE analysis_runs SET assessments_json='[]' WHERE id='r2'")

    def test_article_cannot_point_to_another_articles_revision(self):
        self.add_version("v1", 1, "https://source.test/one", None, "body")
        self.db.execute("UPDATE articles SET current_version_id='v1' WHERE id='a'")
        self.db.commit()
        self.db.execute("INSERT INTO articles(id,captured_at,current_version_id) VALUES('b','2026-11-30','v1')")
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.commit()


if __name__ == "__main__":
    unittest.main()
