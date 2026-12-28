# wisc-web

Use Node.js 22 or newer. Run `npm ci` and `npm run dev` to build and preview the site locally.

The site loads the latest stable launcher screenshots from the public `launcher-preview` branch through `/api/preview`. The launcher publishes all four screenshots together. A new launcher release needs no website redeployment or deploy hook. Browser and CDN caches may take several minutes to refresh.

The build prepares WebP images up to 2200 pixels wide and mobile detail crops. For fresh captures it includes each PNG's public GitHub ETag in the responsive image URLs. On a cache miss, `/api/preview` checks that identifier with GitHub. An unchanged image uses the prebuilt WebP. A changed image is resized from the new PNG. Both responses are cached for five minutes. Full-size links always request the original PNG.

If GitHub is unavailable, the endpoint redirects to the matching local size without caching the error. Builds can fall back to the local build cache or bundled samples. These fallbacks carry no revision, so the endpoint still requests fresh captures. Set `SKIP_REMOTE_ASSETS=1` to skip downloads at build time. Run `node --test tests/preview.test.mjs` to check the handler and page markup.

The official origin is `https://wisc.is-a.software`. The build uses it for canonical links, social previews, and the sitemap. If Vercel has a production `SITE_URL` override, set it to the official origin. Local builds can override `SITE_URL` for testing.

Set the Supabase Auth Site URL to the official origin. Allow `https://wisc.is-a.software/account` for Google sign-in and `https://wisc.is-a.software/account/reset` for password reset. The OAuth callback returns to the same site origin that started sign-in so the browser can recover the launcher's pending request. Keep redirect URLs for any Vercel aliases or local previews that still use accounts.

After publishing, submit `/sitemap.xml` and inspect the home and download URLs in Google Search Console.
