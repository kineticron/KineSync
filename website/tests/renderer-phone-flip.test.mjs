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
