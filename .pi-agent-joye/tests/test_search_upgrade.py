"""Search upgrade regressions, isolated from the live index."""
import importlib.util
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("search", Path(__file__).parents[1] / "scripts/pi-search.py")
search = importlib.util.module_from_spec(spec)
spec.loader.exec_module(search)

class SearchUpgrade(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        search.INDEX_DB = self.root / "index.db"
        self.db = search.connect()

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def seed(self, sid, text):
        path = self.root / (sid + ".jsonl")
        path.write_text(json.dumps({"type": "session", "id": sid, "timestamp": "2026-09-13", "cwd": str(self.root)}) + "\n" +
            json.dumps({"type": "message", "message": {"role": "user", "content": text}}) + "\n", encoding="utf8")
        search.index_one(self.db, path)
        self.db.commit()
        return path

    def test_skip_does_not_parse(self):
        path = self.seed("one", "hello")
        with patch.object(search, "session_meta", side_effect=AssertionError("parsed unchanged file")):
            self.assertEqual(search.index_one(self.db, path), ("one", False))

    def test_cjk_substring_and_short_term_include_both_forms(self):
        self.seed("one", "之前讨论过会话搜索功能")
        self.seed("two", "会话搜索")
        self.assertEqual({r[0] for r in search.match_keyword(self.db, "会话搜索", 20)}, {"one", "two"})
        self.assertEqual({r[0] for r in search.match_keyword(self.db, "会话", 20)}, {"one", "two"})

    def test_trigram_update_delete(self):
        self.seed("one", "紫罗兰独角兽协议")
        self.seed("one", "青色凤凰备忘录完全替换")
        self.assertFalse(search.match_keyword(self.db, "独角兽", 20))
        self.assertTrue(search.match_keyword(self.db, "凤凰备忘", 20))
        search.delete_fts(self.db, "one")
        self.assertFalse(search.match_keyword(self.db, "凤凰备忘", 20))

    def test_legacy_index_backfilled(self):
        self.seed("old", "旧会话中文检索内容")
        self.db.execute("DROP TABLE fts_trigram")
        self.db.commit()
        self.db.close()
        self.db = search.connect()
        self.assertTrue(search.match_keyword(self.db, "中文检索", 20))

    def test_bm25_prefers_concentrated_match_and_deduplicates(self):
        self.seed("short", "quartz recall")
        self.seed("long", "quartz " + "filler " * 1000)
        rows = search.match_keyword(self.db, "quartz", 20)
        self.assertEqual(rows[0][0], "short")
        grouped = search.aggregate(rows + rows, ["quartz"])
        self.assertEqual(len(grouped[0][1]["snips"]), 1)

    def test_spaces_split_chinese_and_keep_path(self):
        self.assertEqual(search.split_tokens("会话搜索 上下文 Telegram"), ["会话搜索", "上下文", "Telegram"])
        self.assertEqual(search.split_tokens("D:/Game/work-pi"), ["D:/Game/work-pi"])

if __name__ == "__main__":
    unittest.main()
