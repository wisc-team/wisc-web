# wisc-web

Use Node.js 22 or newer. Run `npm ci` and `npm run dev` to build and preview the site locally.

The build reads the launcher team's `launcher-preview` branch and generates WebP sizes alongside the full PNGs. When a capture is unavailable, it uses the most recent successful fetch from the local build cache if present. Otherwise, that preview is omitted. Set `SKIP_REMOTE_ASSETS=1` for a build without launcher previews.

The official origin is `https://wisc.is-a.software`. The build uses it for canonical links, social previews, and the sitemap. If Vercel has a production `SITE_URL` override, set it to the official origin. Local builds can override `SITE_URL` for testing.

Set the Supabase Auth Site URL to the official origin. Allow `https://wisc.is-a.software/account` for Google sign-in and `https://wisc.is-a.software/account/reset` for password reset. The OAuth callback returns to the same site origin that started sign-in so the browser can recover the launcher's pending request. Keep redirect URLs for any Vercel aliases or local previews that still use accounts.

After publishing, submit `/sitemap.xml` and inspect the home and download URLs in Google Search Console.
