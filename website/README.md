# KineSync website

A static Next.js landing page for GitHub Pages. Built with React, Motion, and Lucide icons.

## Develop

Use Node 22 or newer.

```sh
npm ci
npm run dev
```

Open http://localhost:3000/KineSync/.

## Validate and export

```sh
npm run build
npm run typecheck
npm test
npm run format:check
```

The exported site is in `out/`. The default base path is `/KineSync`. Set `NEXT_PUBLIC_BASE_PATH` to an empty string when hosting at a domain root. The canonical URL, sitemap, and structured data should also be updated for a different host.

Run `npm run preview` to serve the production export at http://127.0.0.1:3100/KineSync/. Use this build for performance inspection rather than the development server.

## Deployment

The GitHub Pages workflow builds and checks the static export before deploying. Pull requests only build. Repository administrators must enable GitHub Pages with GitHub Actions as the source.

## Design and accessibility

The website uses the native onboarding palette and frosted glass surfaces. [Design references](design/REFERENCES.md) document inspiration from Apple Music, Apple iOS, Raycast, the frontend-design skill, and guides to avoiding generic AI design for every major element and motion treatment. The landing page uses real iPhone captures for the player, translated lyrics, landscape mode, and the FAQ illustration. The hero and social card show the Spicy player. The vault has a labeled layout preview.

The scroll-driven renderer comparison plays two matched iPhone recordings from `public/previews/renderers/`. The screenshots and comparison share the same iPhone 16 Pro chassis profile. Reduced motion uses a still-image crossfade, and playback pauses when the comparison leaves the viewport or the tab is hidden.

The website tests verify the static export, screenshot dimensions and captions, and renderer comparison behavior. Core content and download links are rendered into the HTML. FAQ answers use native disclosures.

Fonts are served locally. No analytics, tracking scripts, or external font requests are included.

Social metadata, a canonical URL, robots rules, a sitemap, and SoftwareApplication structured data are included. Do not add fabricated ratings or unverified performance claims.
