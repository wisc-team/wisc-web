# wisc-web

Use Node.js 22 or newer. Run `npm ci` and `npm run dev` to build and preview the site locally.

The build reads the launcher team's `launcher-preview` branch and generates WebP sizes alongside the full PNGs. When a capture is unavailable, it uses the most recent successful fetch from the local build cache if present. Otherwise, that preview is omitted. Set `SKIP_REMOTE_ASSETS=1` for a build without launcher previews.

In Vercel, set `SITE_URL` to the public production origin if it differs from the project's default production URL. The build uses it for canonical links, social previews, and the sitemap. After publishing, submit `/sitemap.xml` and inspect the home and download URLs in Google Search Console.
