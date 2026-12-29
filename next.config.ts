import type { NextConfig } from "next";
import { PROXY_CSP } from "./src/lib/csp";

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  images: { unoptimized: true },
  // Smaller responses on loopback (explicit; also the Next default).
  compress: true,
  typescript: { ignoreBuildErrors: false },
  reactStrictMode: true,
  distDir: ".next-build",
  experimental: {
    optimizePackageImports: [
      "lucide-react",
      "framer-motion",
      "date-fns",
      "recharts",
      "react-syntax-highlighter",
      "@tanstack/react-virtual",
      "@tanstack/react-query",
    ],
  },
  // Prisma ships `turbopackIgnore: true`, so Turbopack would otherwise bundle
  // the client and its dynamic requires would resolve against the BUILD
  // machine's node_modules at runtime (breaking portability and re-reading the
  // dev repo's .env via Prisma's dotenv loader). Marking these external forces
  // runtime `require()` against the standalone's own node_modules, where
  // scripts/nextjs-build.mjs copies them.
  serverExternalPackages: [
    "@prisma/client",
    "@prisma/engines",
    ".prisma/client",
  ],
  // The standalone output is bundled wholesale into the desktop installer
  // (tauri.conf.json resources), so the trace must NEVER include dev/test
  // artifacts, the repo's own sources, or heavy build dirs. `prisma/` and
  // `public/` are re-copied explicitly by scripts/nextjs-build.mjs.
  outputFileTracingRoot: __dirname,
  outputFileTracingExcludes: {
    "*": [
      ".git/**",
      // NOTE: `.next-build/**` must NOT be excluded — with `distDir:
      // ".next-build"` the standalone's own runtime dist lives at
      // `<standalone>/.next-build/` (server chunks, manifests, static/).
      // Only exclude the repo-root artifacts traced alongside it.
      "src/**",
      "tests/**",
      "src/test/**",
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.spec.ts",
      "**/*.spec.tsx",
      "scripts/**",
      "hermos-website/**",
      "src-tauri/**",
      "public/**",
      "prisma/**",
      "*.log",
      ".env*",
      // CI droppings at the repo root (e.g. rustup-init.exe) must never be
      // traced into the installer bundle.
      "rustup-init.exe",
      "eslint.config.mjs",
      "tailwind.config.ts",
      "postcss.config.mjs",
      "components.json",
      "vitest.config.mts",
      "vitest.perf.config.mts",
      "tsconfig.json",
      "next-env.d.ts",
      "package-lock.json",
      "README.md",
      "LICENSE",
      "AGENTS.md",
      "dev_start.bat",
      "dev_start.sh",
      ".gitattributes",
      ".gitignore",
    ],
  },
  async headers() {
    return [
      {
        // Anti-caching for root HTML document: WebView2 / Chromium must never
        // serve a stale cached index HTML across desktop app updates.
        source: "/",
        headers: [
          { key: "Cache-Control", value: "no-store, no-cache, must-revalidate, proxy-revalidate" },
          { key: "Pragma", value: "no-cache" },
          { key: "Expires", value: "0" },
        ],
      },
      {
        // Document CSP + HSTS are set per-request by src/proxy.ts (nonce-based,
        // see that file). This block carries only the static hardening headers
        // that apply to every response including API/static routes.
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=()" },
          { key: "X-DNS-Prefetch-Control", value: "off" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
        ],
      },
      {
        // The headless browser proxy serves third-party HTML in an iframe.
        // The proxy route handler itself sets the authoritative CSP headers
        // (see src/lib/csp.ts PROXY_CSP); this config entry is defense-in-depth
        // for error / non-GET paths. Both import the same constant so they
        // cannot drift.
        source: "/api/browser/proxy",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          {
            key: "Content-Security-Policy",
            value: PROXY_CSP,
          },
        ],
      },
    ];
  },
};

export default nextConfig;
