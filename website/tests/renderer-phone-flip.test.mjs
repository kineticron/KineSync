import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'

const html = readFileSync(resolve('out/index.html'), 'utf8')
const css = readFileSync(resolve('app/globals.css'), 'utf8')

test('the exported flip names both renderers and includes lazy, decorative posters', () => {
  const section = html.match(
    /<section[^>]*aria-labelledby="renderer-flip-title"[^>]*>[\s\S]*?<\/section>/
  )?.[0]
  assert.ok(section)
  assert.match(section, /<h2 id="renderer-flip-title">[^<]+<\/h2>/)
  for (const [renderer, label] of [
    ['spicy', 'Spicy'],
    ['amll', 'AMLL']
  ]) {
    assert.ok(section.includes(`data-label="${renderer}">${label}</li>`))
    const face = section.split(`renderer-flip-face-${renderer}"`)[1]
    assert.ok(face, renderer)
    const poster = face.match(/^[^<]*<div[^>]*>\s*(<img[^>]*>)/)?.[1]
    assert.ok(poster, renderer)
    assert.match(poster, /\balt=""/)
    assert.match(poster, /\bloading="lazy"/)
  }
})

test('the iPhone 16 Pro model gives both faces an equal bezel and an exact portrait viewport', () => {
  const rule = (selector) => {
    const block = css.split(`${selector} {`)[1]
    assert.ok(block, selector)
    return block.split('}')[0].replace(/\s+/g, '')
  }

  const model = rule('.renderer-flip')
  assert.ok(model.includes('--phone-body-width:71.5;'))
  assert.ok(model.includes('--phone-body-height:149.6;'))
  assert.ok(model.includes('--phone-screen-width:1206;'))
  assert.ok(model.includes('--phone-screen-height:2622;'))

  const body = rule('.renderer-flip-phone')
  assert.ok(
    body.includes(
      'aspect-ratio:var(--phone-body-width)/var(--phone-body-height);'
    )
  )
  assert.ok(
    body.includes(
      '--phone-unit:calc(var(--phone-width)/var(--phone-body-width));'
    )
  )
  assert.ok(
    body.includes(
      '--phone-bezel:calc(var(--phone-unit)*(var(--phone-body-width)*var(--phone-screen-height)-var(--phone-body-height)*var(--phone-screen-width))/(2*(var(--phone-screen-height)-var(--phone-screen-width))));'
    )
  )
  const face = rule('.renderer-flip-face')
  assert.ok(face.includes('padding:var(--phone-bezel);'))
  assert.ok(face.includes('place-items:center;'))

  const screen = rule('.renderer-flip-screen')
  assert.ok(screen.includes('width:100%;'))
  assert.ok(
    screen.includes(
      'aspect-ratio:var(--phone-screen-width)/var(--phone-screen-height);'
    )
  )
  assert.ok(
    screen.includes(
      'border-radius:calc(var(--phone-radius)-var(--phone-bezel));'
    )
  )
  assert.match(
    css,
    /\.renderer-flip-screen img,\s*\.renderer-flip-screen video\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*object-fit:\s*contain;/
  )
})

test('the face offsets and side rails scale from the iPhone 16 Pro depth', () => {
  assert.match(css, /--phone-body-depth:\s*8\.25;/)
  assert.match(
    css,
    /--phone-depth:\s*calc\(var\(--phone-unit\)\s*\*\s*var\(--phone-body-depth\)\);/
  )
  assert.match(
    css,
    /--phone-half-depth:\s*calc\(var\(--phone-depth\)\s*\/\s*2\);/
  )
  assert.match(
    css,
    /\.renderer-flip-face-spicy\s*\{\s*transform:\s*translateZ\(var\(--phone-half-depth\)\);/
  )
  assert.match(
    css,
    /\.renderer-flip-face-amll\s*\{\s*transform:\s*rotateY\(180deg\) translateZ\(var\(--phone-half-depth\)\);/
  )
  assert.match(
    css,
    /\.renderer-flip-rail\s*\{[^}]*width:\s*var\(--phone-depth\);/
  )
})

test('the AMLL face counter-rotates and reduced motion crossfades flat screens', () => {
  assert.match(
    css,
    /\.renderer-flip-phone\s*\{[^}]*transform-style:\s*preserve-3d/
  )
  assert.match(
    css,
    /\.renderer-flip-face\s*\{[^}]*backface-visibility:\s*hidden/
  )
  assert.match(
    css,
    /\.renderer-flip-face-amll\s*\{[^}]*transform:\s*rotateY\(180deg\)/
  )
  const reduced = css.split('@media (prefers-reduced-motion: reduce)')[1]
  assert.ok(reduced)
  assert.match(
    reduced,
    /\.renderer-flip-phone\s*,\s*\.renderer-flip-phone \.renderer-flip-face\s*\{\s*transform:\s*none/
  )
  assert.match(
    reduced,
    /\.renderer-flip-face-amll\s*\{\s*opacity:\s*var\(--phone-fade/
  )
})

test('the Vault exports the verified album covers as compact decorative WebPs', async () => {
  const covers = resolve('out/covers')
  const sources = JSON.parse(
    readFileSync(resolve(covers, 'artwork-sources.json'), 'utf8')
  )
  assert.equal(sources.source, 'iTunes Lookup API')
  assert.deepEqual(
    sources.artwork.map(({ file, track, artist, album }) => [
      file,
      track,
      artist,
      album
    ]),
    [
      ['blinding-lights.webp', 'Blinding Lights', 'The Weeknd', 'After Hours'],
      ['racks.webp', 'Racks', 'slayr', 'Half Blood (BloodLuxe)'],
      ['geronimo.webp', 'Geronimo!', 'DPR LIVE', 'Is Anybody Out There?']
    ]
  )

  const images = html.match(/<img[^>]*class="file-cover"[^>]*>/g) ?? []
  assert.equal(images.length, 3)
  for (const [
    index,
    { file, trackId, lookupUrl }
  ] of sources.artwork.entries()) {
    const image = images[index]
    assert.ok(image.includes(`/covers/${file}"`), file)
    assert.match(image, /\balt=""/)
    assert.equal(new URL(lookupUrl).searchParams.get('id'), String(trackId))
    const path = resolve(covers, file)
    assert.ok(statSync(path).size < 50_000, file)
    const { format, width, height } = await sharp(path).metadata()
    assert.deepEqual([format, width, height], ['webp', 256, 256], file)
  }
})
