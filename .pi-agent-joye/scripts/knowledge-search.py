"""Local Markdown section search. Standard library only; index is disposable."""
import argparse
import hashlib
import json
import re
import sqlite3
import sys
from pathlib import Path


def sections(path, text):
    lines = text.splitlines()
    meta = {}
    start = 0
    if lines and lines[0].strip() == '---':
        end = next((i for i in range(1, len(lines)) if lines[i].strip() == '---'), None)
        if end is None:
            raise ValueError('unclosed front matter')
        for line in lines[1:end]:
            key, sep, value = line.partition(':')
            if sep:
                meta[key.strip()] = value.strip().strip('\"\'')
        start = end + 1
    title = meta.get('title', path.stem)
    sources = list(dict.fromkeys(re.findall(r'\]\((https?://[^\s)]+)\)', text)))
    heading = title
    section_start = start
    fence = None
    for i in range(start, len(lines)):
        marker = re.match(r'^\s{0,3}(`{3,}|~{3,})', lines[i])
        if marker:
            token = marker.group(1)
            if fence is None:
                fence = token
            elif token[0] == fence[0] and len(token) >= len(fence):
                fence = None
            continue
        h = re.match(r'^#{1,6}\s+(.+)', lines[i]) if fence is None else None
        if h:
            if i > section_start:
                yield title, meta.get('tags', ''), heading, section_start + 1, i, '\n'.join(lines[section_start:i]), sources
            heading = h.group(1).strip()
            section_start = i
    if section_start < len(lines):
        yield title, meta.get('tags', ''), heading, section_start + 1, len(lines), '\n'.join(lines[section_start:]), sources


def search(roots, db_path, query, limit=5):
    roots = [Path(r).resolve(strict=True) for r in roots]
    if not roots or any(not r.is_dir() for r in roots):
        raise ValueError('knowledge root must be a directory')
    terms = list(dict.fromkeys(query.split()))
    if not terms or len(query) > 500:
        raise ValueError('query must contain 1–500 characters')
    db_path = Path(db_path)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(db_path, timeout=5)
    try:
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, digest TEXT)')
        db.execute('CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY, path TEXT, title TEXT, tags TEXT, heading TEXT, line_start INTEGER, line_end INTEGER, body TEXT, sources TEXT)')
        db.execute('CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(title,tags,heading,body)')
        changed = 0
        errors = []
        with db:
            db.execute('BEGIN IMMEDIATE')
            seen = set()
            candidates = []
            for root in roots:
                candidates.extend(p for p in root.rglob('*.md') if p.resolve().is_relative_to(root))
            for path in sorted(set(candidates)):
                key = str(path)
                seen.add(key)
                try:
                    raw = path.read_bytes()
                    digest = hashlib.sha256(raw).hexdigest()
                    old = db.execute('SELECT digest FROM files WHERE path=?', (key,)).fetchone()
                    if old and old[0] == digest:
                        continue
                    rows = list(sections(path, raw.decode('utf-8-sig')))
                except (OSError, UnicodeError, ValueError) as e:
                    errors.append({'path': key, 'error': str(e)})
                    rows = []
                    digest = ''  # retry on next search; remove stale searchable content
                db.execute('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE path=?)', (key,))
                db.execute('DELETE FROM chunks WHERE path=?', (key,))
                for title, tags, heading, first, last, body, sources in rows:
                    cur = db.execute('INSERT INTO chunks(path,title,tags,heading,line_start,line_end,body,sources) VALUES(?,?,?,?,?,?,?,?)', (key,title,tags,heading,first,last,body,json.dumps(sources)))
                    db.execute('INSERT INTO chunks_fts(rowid,title,tags,heading,body) VALUES(?,?,?,?,?)', (cur.lastrowid,title,tags,heading,body))
                db.execute('INSERT OR REPLACE INTO files VALUES(?,?)', (key,digest))
                changed += 1
            for (key,) in db.execute('SELECT path FROM files').fetchall():
                if key not in seen:
                    db.execute('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE path=?)', (key,))
                    db.execute('DELETE FROM chunks WHERE path=?', (key,))
                    db.execute('DELETE FROM files WHERE path=?', (key,))
                    changed += 1
        match = ' AND '.join('"' + t.replace('"', '""') + '"' for t in terms)
        # FTS tokenization discards punctuation; literal symbol queries use LIKE.
        ids = [] if any(re.search(r'[^\w\s]', t) or '_' in t for t in terms) else [r[0] for r in db.execute('SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT ?', (match,limit))]
        # Merge substring matches even when FTS returned partial results (Chinese).
        clauses = ['(title || char(10) || tags || char(10) || heading || char(10) || body) LIKE ? ESCAPE \'\\\'' for _ in terms]
        patterns = ['%' + t.replace('\\','\\\\').replace('%','\\%').replace('_','\\_') + '%' for t in terms]
        fallback = db.execute('SELECT id FROM chunks WHERE ' + ' AND '.join(clauses) + ' ORDER BY path,line_start LIMIT ?', (*patterns,limit)).fetchall()
        ids = list(dict.fromkeys(ids + [r[0] for r in fallback]))[:limit]
        results = []
        for ident in ids:
            row = db.execute('SELECT path,title,heading,line_start,line_end,body,sources FROM chunks WHERE id=?', (ident,)).fetchone()
            path,title,heading,first,last,body,sources = row
            body_lines = body.splitlines()
            hit = next((i for i,line in enumerate(body_lines) if any(t.casefold() in line.casefold() for t in terms)), 0)
            offset = max(0, hit - 2)
            snippet = '\n'.join(body_lines[offset:offset+12])
            results.append(dict(path=path,title=title,heading=heading,lineStart=first,lineEnd=last,snippetLineStart=first+offset,snippet=snippet[:1800],truncated=len(snippet)>1800 or offset+12<len(body_lines),sources=json.loads(sources)))
        return dict(ok=not errors,changed=changed,errors=errors,results=results)
    finally:
        db.close()


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', action='append', required=True)
    parser.add_argument('--db', required=True)
    parser.add_argument('--query', required=True)
    parser.add_argument('--limit', type=int, default=5, choices=range(1,11))
    args = parser.parse_args()
    try:
        result = search(args.root,args.db,args.query,args.limit)
    except Exception as e:
        result = dict(ok=False,error=f'{type(e).__name__}: {e}',results=[])
    print(json.dumps(result,ensure_ascii=False))
    raise SystemExit(0 if result['ok'] else 1)
