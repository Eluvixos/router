const allowedDevOrigins = ['localhost', '127.0.0.1', 'eluvix.local'];
for (const raw of [process.env.NEXTAUTH_URL, process.env.BIND_HOST, process.env.ELUVIX_HOST]) {
  if (!raw) continue;
  try {
    const host = raw.includes('://') ? new URL(raw).hostname : raw;
    const clean = host.replace(/^\[|\]$/g, '');
    if (clean && !allowedDevOrigins.includes(clean)) {
      allowedDevOrigins.push(clean);
    }
  } catch {}
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  allowedDevOrigins,
  serverExternalPackages: ['@eluvixos/router-core', 'better-sqlite3'],
  async rewrites() {
    return [
      {
        source: '/v1/:path*',
        destination: '/api/v1/:path*',
      },
    ];
  },
  // Security headers for the session-cookie-authenticated dashboard.
  // HSTS only takes effect over the TLS port (3588); browsers ignore it
  // over plain HTTP, so it is harmless on the loopback HTTP port.
  // CSP keeps 'unsafe-inline' for scripts/styles: Next.js emits inline
  // runtime scripts, and a nonce-based policy would break the build.
  // frame-ancestors 'self' (mirrored by X-Frame-Options: SAMEORIGIN)
  // keeps the dashboard from being framed by another origin.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-Frame-Options',
            value: 'SAMEORIGIN',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'Content-Security-Policy',
            value:
              "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'self'; base-uri 'self'; form-action 'self'",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
