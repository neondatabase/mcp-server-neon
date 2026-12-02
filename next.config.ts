import type { NextConfig } from 'next';
import { SKILL_ROOTS } from './mcp/skills/roots';

const nextConfig: NextConfig = {
  // NextRequest rewrites the first 127.x.x.x, [::1], or localhost anywhere in
  // the URL to `localhost`, query string included. With this set,
  // `request.url` keeps the raw URL, so OAuth can store a loopback
  // `redirect_uri` exactly as the client sent it (RFC 6749 §4.1.3).
  // `request.nextUrl` is rewritten either way; don't read it for query values.
  skipProxyUrlNormalize: true,

  // The MCP route reads the skill files with `fs`, which the file trace does
  // not follow. Keys are picomatch globs, so the brackets are escaped.
  outputFileTracingIncludes: {
    '/api/\\[transport\\]': SKILL_ROOTS.map((root) => `${root}/**/*`),
  },

  // Serverless deployment on Vercel - do not use 'export' mode
  // API routes require dynamic server-side rendering

  // Redirect root path to Neon docs (single source of truth; there is no landing page)
  async redirects() {
    return [
      {
        source: '/',
        destination: 'https://neon.com/docs/ai/neon-mcp-server',
        permanent: true,
      },
    ];
  },

  // Public paths → App Router handlers. `/mcp` is the live transport.
  // `/sse` and `/message` still rewrite so retired clients get the 410 body
  // instead of a Next 404.
  async rewrites() {
    return [
      {
        source: '/mcp',
        destination: '/api/mcp',
      },
      {
        source: '/sse',
        destination: '/api/sse',
      },
      {
        source: '/message',
        destination: '/api/message',
      },
      {
        source: '/health',
        destination: '/api/health',
      },
    ];
  },
};

export default nextConfig;
