import { describe, expect, it } from 'vitest';
import { reportFileName, standaloneHtml } from './reportExport';

const page = (overrides: Partial<Parameters<typeof standaloneHtml>[0]> = {}) =>
  standaloneHtml({ title: 'run report', css: 'body{color:red}', body: '<main>hi</main>', base: 'http://restless.example/', ...overrides });

describe('standaloneHtml', () => {
  it('should put the page css and the report markup in one document', () => {
    const html = page();
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<style>body{color:red}');
    expect(html).toContain('<body><main>hi</main></body>');
  });

  it('should point relative links and font urls at the app', () => {
    expect(page()).toContain('<base href="http://restless.example/">');
  });

  it('should hide the page actions and show every collapsed section', () => {
    const html = page();
    expect(html).toContain('[data-export="omit"]{display:none!important}');
    expect(html).toContain('.MuiCollapse-root{height:auto!important;visibility:visible!important}');
  });

  it('should escape the title and base', () => {
    const html = page({ title: 'a <b> & "c"', base: 'http://x/"><script>' });
    expect(html).toContain('<title>a &lt;b&gt; &amp; &quot;c&quot;</title>');
    expect(html).not.toContain('"><script>');
  });

  it('should not let css text end the style element early', () => {
    const html = page({ css: 'a::after{content:"</style><script>"}' });
    expect(html).not.toContain('</style><script>');
    expect(html.match(/<\/style>/gi)).toHaveLength(1);
  });
});

describe('reportFileName', () => {
  it('should name the file after the run', () => {
    expect(reportFileName('5dc60e8e-c0f0-46ff-8eed-0b8837dc47d8')).toBe('restless-run-5dc60e8e-c0f0-46ff-8eed-0b8837dc47d8.html');
  });
});
