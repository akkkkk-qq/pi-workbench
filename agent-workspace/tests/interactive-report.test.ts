import test from 'node:test';
import assert from 'node:assert/strict';
import {mobileHtmlProblem} from '../src/mobile-report.mjs';

const marker = `<meta content='interactive' name="work-pi-artifact">`;
const strictPolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'";
function page(policy = strictPolicy, body = '<script>void 0</script>', declaration = marker) {
  const meta = policy ? `<meta content="${policy}" http-equiv='Content-Security-Policy'>` : '';
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width">${declaration}${meta}</head><body>${body}</body></html>`;
}

test('交互页仅凭 head 声明和严格 CSP 放行内联脚本', () => {
  assert.equal(mobileHtmlProblem(Buffer.from(page())), undefined);
  assert.match(mobileHtmlProblem(page('', '')) ?? '', /缺少.*CSP/);
  assert.match(mobileHtmlProblem(page(strictPolicy, undefined, marker + '<script></script>')) ?? '', /首个脚本/);
  for (const fake of ['', `<!--${marker}-->`, `<title>${marker}</title>`, `</head><body>${marker}`]) {
    assert.match(mobileHtmlProblem(page(strictPolicy, undefined, fake)) ?? '', /不应包含脚本/);
  }
});

test('交互页拒绝缺失、放宽或覆盖的 CSP 指令', () => {
  for (const directive of strictPolicy.split('; ')) {
    const name = directive.split(' ')[0];
    for (const replacement of ['', directive + ' https:']) {
      assert.match(mobileHtmlProblem(page(strictPolicy.replace(directive, replacement))) ?? '', new RegExp(name));
    }
  }
  for (const source of ["'unsafe-eval'", '*', 'https://example.test']) {
    assert.match(mobileHtmlProblem(page(strictPolicy.replace('script-src', 'script-src ' + source))) ?? '', /script-src/);
  }
  for (const extra of ['script-src-elem https:', "script-src 'unsafe-inline'"]) {
    assert.match(mobileHtmlProblem(page(strictPolicy + '; ' + extra)) ?? '', /script-src/);
  }
});

test('交互页拒绝外部脚本与 iframe', () => {
  for (const tag of ['<script src=x></script>', '<SCRIPT data-a=">" SRC = "x"></SCRIPT>', '<script/src></script>']) {
    assert.match(mobileHtmlProblem(page(strictPolicy, tag)) ?? '', /src/);
  }
  assert.match(mobileHtmlProblem(page(strictPolicy, '<iframe></iframe>')) ?? '', /iframe/);
});
