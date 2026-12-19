// Unit tests for the mobile-first rendering layer (adapted from hermes adapter patterns).
import {
  POST_CHUNK_MAX,
  POST_CONTENT_INVALID_RE,
  stripMarkdown,
  buildPostRows,
  buildPostPayload,
  splitLongText,
  utf8ByteLength,
  truncateUtf8,
  splitMarkdownChunks,
} from './render.mjs';

let failures = 0;
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${detail}`); }
};

console.log('stripMarkdown');
check('bold stripped', stripMarkdown('**重要**内容') === '重要内容');
check('inline code stripped', stripMarkdown('run `npm test`') === 'run npm test');
check('link becomes label (url)', stripMarkdown('[文档](https://x.com)') === '文档 (https://x.com)');
check('heading hash removed', stripMarkdown('# 标题') === '标题');
check('quote marker removed', stripMarkdown('> 引用') === '引用');
check('list dash becomes bullet', stripMarkdown('- 项目') === '• 项目');
check('numbered list kept', stripMarkdown('1. 第一') === '· 第一');
check('fence content kept, fences dropped', stripMarkdown('```js\nconst a = 1;\n```') === 'const a = 1;');
check('strikethrough stripped', stripMarkdown('~~删~~') === '删');

console.log('buildPostRows (code block isolation)');
const rows1 = buildPostRows('开头\n```python\nprint(1)\n```\n结尾');
check('3 rows: prose / isolated code block / prose', rows1.length === 3, `got ${rows1.length}`);
check('row0 has 开头', rows1[0][0].text.includes('开头'));
check('row1 keeps the whole fence block intact', rows1[1][0].text.includes('```python') && rows1[1][0].text.includes('print(1)') && rows1[1][0].text.includes('```'));
check('row2 has 结尾', rows1[2][0].text.includes('结尾'));
check('md tag used', rows1.every((r) => r[0].tag === 'md'));

console.log('buildPostPayload');
check('table → null (plain text)', buildPostPayload('| a | b |\n|---|---|\n| 1 | 2 |') === null);
check('non-table → post payload', buildPostPayload('**加粗**').startsWith('{"zh_cn":'));

console.log('splitLongText');
const long = Array.from({ length: 30 }, (_, i) => `line-${i}-${'x'.repeat(500)}`).join('\n');
const parts = splitLongText(long, POST_CHUNK_MAX);
check('splits into multiple chunks', parts.length > 1, `got ${parts.length}`);
check('each chunk <= max', parts.every((p) => p.length <= POST_CHUNK_MAX));
check('no content lost', parts.join('\n') === long);
check('short text returns single chunk', splitLongText('hi', POST_CHUNK_MAX).length === 1);
const giantLine = 'y'.repeat(POST_CHUNK_MAX * 2 + 10);
const hardParts = splitLongText(giantLine, POST_CHUNK_MAX);
check('over-long single line hard-split', hardParts.every((p) => p.length <= POST_CHUNK_MAX) && hardParts.join('') === giantLine, `got ${hardParts.length} parts`);

console.log('POST_CONTENT_INVALID_RE & UTF-8 / Markdown chunking');
check('POST_CONTENT_INVALID_RE exported and matches', POST_CONTENT_INVALID_RE.test('content format of the post type is incorrect'));
check('utf8ByteLength counts Chinese as 3 bytes', utf8ByteLength('你好') === 6);
const truncated = truncateUtf8('中'.repeat(100), 60, '...');
check('truncateUtf8 respects byte ceiling', utf8ByteLength(truncated) <= 60 && truncated.endsWith('...'));
const fencedDoc = `开头\n\`\`\`ts\n${Array.from({ length: 40 }, (_, i) => `const line${i} = "${'a'.repeat(30)}";`).join('\n')}\n\`\`\`\n结尾`;
const mdParts = splitMarkdownChunks(fencedDoc, 500);
check('splitMarkdownChunks splits long fenced doc', mdParts.length > 2, `got ${mdParts.length}`);
check('splitMarkdownChunks keeps every chunk within byte limit', mdParts.every((p) => utf8ByteLength(p) <= 500));
check('splitMarkdownChunks closes and reopens code fences', mdParts[0].trimEnd().endsWith('```') && mdParts[1].startsWith('```ts\n'));

if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log('\nAll render tests passed');
