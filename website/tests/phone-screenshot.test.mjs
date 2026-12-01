import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'

const output = resolve('out')
const html = readFileSync(resolve(output, 'index.html'), 'utf8')

test('the landing page distributes four native phone captures across the relevant sections', async () => {
  const figures =
    html.match(
      /<figure\b[^>]*class="screenshot-shot[^"]*"[^>]*>[\s\S]*?<\/figure>/g
    ) ?? []
  const captures = [
    ['spicy', 603, 1311, 'Do For Love', /<section class="hero">/],
    [
      'translations',
      603,
      1311,
      'GERONIMO!',
      /aria-labelledby="translation-title"/
    ],
    ['landscape', 1311, 603, 'YES IT IS', /<section id="download"/],
    ['amll', 603, 1311, 'GAGA', /<section class="faq-section section">/]
  ]
  assert.equal(figures.length, captures.length)
  for (const [
    index,
    [name, width, height, title, section]
  ] of captures.entries()) {
    const figure = figures[index]
    const preceding = html.slice(0, html.indexOf(figure))
    assert.match(preceding.slice(preceding.lastIndexOf('<section')), section)
    assert.doesNotMatch(
      figure,
      /renderer-flip-status|renderer-flip-camera|status-bar-mask/
    )
    const image = figure.match(/<img\b[^>]*>/)?.[0]
    const path = `previews/screenshot-${name}.webp`
    assert.ok(image, name)
    assert.ok(image.includes(`/${path}"`), name)
    assert.match(image, /\bloading="lazy"/)
    assert.match(image, /\balt="[^"]{20,}"/)
    assert.ok(image.includes(`width="${width}"`), name)
    assert.ok(image.includes(`height="${height}"`), name)
    assert.match(figure, /class="renderer-flip-chassis"/)
    assert.match(figure, /class="renderer-flip-screen"/)
    assert.ok(figure.includes(`<figcaption><strong>${title}</strong>`), name)
    assert.equal(
      figure.includes('screenshot-shot-landscape'),
      name === 'landscape'
    )

    const file = resolve(output, path)
    assert.ok(statSync(file).size < 100_000, path)
    const metadata = await sharp(file).metadata()
    assert.deepEqual(
      [metadata.format, metadata.width, metadata.height],
      ['webp', width, height],
      path
    )
  }
})

test('the export has no emulator captures or retired renderer web views', async () => {
  assert.doesNotMatch(
    html,
    /BlueStacks|previews\/(?:player\.webp|artwork\.webp|(?:spicy|amll)\.html)|renderer-demo|<iframe\b|(?:id|href)="#?(?:experience|screenshots)"/i
  )
  assert.match(html, /id="renderer-preview"/)
  assert.match(html, /href="#renderer-preview"/)
  for (const asset of [
    'player.webp',
    'artwork.webp',
    'spicy.html',
    'amll.html',
    'manifest.json'
  ]) {
    assert.equal(existsSync(resolve(output, 'previews', asset)), false, asset)
  }

  const generator = readFileSync('scripts/social-card.mjs', 'utf8')
  assert.match(generator, /sharp\('public\/previews\/screenshot-amll\.webp'\)/)
  const card = readFileSync(resolve(output, 'social-card.png'))
  assert.deepEqual(card, readFileSync('public/social-card.png'))
  const { format, width, height } = await sharp(card).metadata()
  assert.deepEqual([format, width, height], ['png', 1200, 630])
})
