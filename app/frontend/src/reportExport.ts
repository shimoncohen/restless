// The copy is static: page actions are hidden and collapsed sections are shown, since nothing in the file can open them.
const EXPORT_CSS = '[data-export="omit"]{display:none!important}.MuiCollapse-root{height:auto!important;visibility:visible!important}.MuiAccordionSummary-expandIconWrapper{display:none}';

const escapeHtml = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);

export function standaloneHtml({ title, css, body, base }: { title: string; css: string; body: string; base: string }): string {
  // `\/` is the same character inside a CSS string, and the only place this text can appear.
  const safeCss = `${css}\n${EXPORT_CSS}`.replace(/<\/style/gi, '<\\/style');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><base href="${escapeHtml(base)}"><title>${escapeHtml(title)}</title><style>${safeCss}</style></head><body>${body}</body></html>`;
}

export const reportFileName = (runId: string): string => `restless-run-${runId}.html`;

function pageCss(doc: Document): string {
  return Array.from(doc.styleSheets)
    .flatMap((sheet) => {
      try {
        return Array.from(sheet.cssRules, (rule) => rule.cssText);
      } catch {
        // Reading a cross-origin sheet's rules throws.
        return [];
      }
    })
    .join('\n');
}

export function downloadReport(runId: string, title: string): void {
  const main = document.querySelector('main');
  if (!main) return;
  const html = standaloneHtml({ title, css: pageCss(document), body: main.outerHTML, base: `${window.location.origin}/` });
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = reportFileName(runId);
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
