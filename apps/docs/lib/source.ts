import { loader } from 'fumadocs-core/source';
import { lucideIconsPlugin } from 'fumadocs-core/source/lucide-icons';
import { brandIconsPlugin } from './brand-icons';
import { docsContentRoute, docsImageRoute, docsRoute, siteUrl } from './shared';
import { defineDocs } from 'fumadocs-mdx/macro';
import { metaSchema, pageSchema } from 'fumadocs-core/source/schema';

const docs = defineDocs({
  dir: 'content/docs',
  docs: {
    schema: pageSchema,
    lastModified: true,
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
  meta: {
    schema: metaSchema,
  },
});

export const source = loader({
  baseUrl: docsRoute,
  source: docs.toFumadocsSource(),
  plugins: [brandIconsPlugin(), lucideIconsPlugin()],
});

export function getPageImageUrl(page: (typeof source)['$inferPage']) {
  const segments = [...page.slugs, 'image.png'];
  return {
    segments,
    url: '/' + [page.locale, ...docsImageRoute.split('/'), ...segments].filter(Boolean).join('/'),
  };
}

export function getPageMarkdownUrl(page: (typeof source)['$inferPage']) {
  const segments = [...page.slugs, 'content.md'];
  return {
    segments,
    url: '/' + [page.locale, ...docsContentRoute.split('/'), ...segments].filter(Boolean).join('/'),
  };
}

// Turn "./other.mdx#part" links into absolute page URLs, so a crawler that reads the
// Markdown copy never resolves them against the wrong base.
export function absolutizeDocLinks(markdown: string, pageUrl: string): string {
  const base = new URL(`${pageUrl.replace(/\/$/, '')}/`, siteUrl);
  return markdown.replace(/\]\(((?:\.\.?\/)[^)\s#]*?)\.mdx?(#[^)\s]*)?\)/g, (_m, rel: string, hash = '') => {
    const target = new URL(`${rel}`, new URL('../', base));
    const path = target.pathname.replace(/\/index$/, '').replace(/\/$/, '');
    return `](${siteUrl}${path}${hash})`;
  });
}

export async function getLLMText(page: (typeof source)['$inferPage']) {
  const processed = await page.data.getText('processed');
  return `# ${page.data.title} (${siteUrl}${page.url})\n\n${absolutizeDocLinks(processed, page.url)}`;
}
