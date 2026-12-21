import importlib.util
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('knowledge', Path(__file__).resolve().parents[1] / 'scripts' / 'knowledge-search.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class KnowledgeTests(unittest.TestCase):
    def test_lifecycle_and_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / '文章'
            root.mkdir()
            db = Path(tmp) / 'index.db'
            post = root / '测试.md'
            post.write_text('---\ntitle: Hermes 资料\ntags: [记忆]\n---\n[来源](https://example.com/source)\n## 冻结快照\n即时保存，不变的是提示快照。\n```python\n# 不是小节\n```\n', encoding='utf8')
            result = module.search(root, db, 'Hermes 冻结')
            self.assertTrue(result['ok'])
            self.assertEqual(result['changed'], 1)
            hit = result['results'][0]
            self.assertEqual(hit['heading'], '冻结快照')
            self.assertEqual(hit['lineStart'], 6)
            self.assertEqual(hit['path'], str(post))
            self.assertEqual(hit['sources'], ['https://example.com/source'])
            self.assertIn('# 不是小节', hit['snippet'])
            self.assertEqual(module.search(root, db, '冻结')['changed'], 0)
            post.write_text('## 新内容\n紫罗兰星云 100%\n', encoding='utf8')
            self.assertFalse(module.search(root, db, '冻结')['results'])
            self.assertTrue(module.search(root, db, '星云')['results'])
            self.assertFalse(module.search(root, db, '100_')['results'])
            self.assertTrue(module.search(root, db, '100%')['results'])
            post.unlink()
            self.assertFalse(module.search(root, db, '星云')['results'])

    def test_invalid_article_removes_stale_hits(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'posts'
            root.mkdir()
            post = root / 'a.md'
            db = Path(tmp) / 'db'
            post.write_text('## apple\ntext', encoding='utf8')
            self.assertTrue(module.search(root, db, 'apple')['results'])
            post.write_bytes(b'\xff')
            result = module.search(root, db, 'apple')
            self.assertFalse(result['ok'])
            self.assertFalse(result['results'])
            self.assertEqual(result['errors'][0]['path'], str(post))


if __name__ == '__main__':
    unittest.main()
