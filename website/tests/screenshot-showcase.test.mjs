import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'

const output = resolve('out')
const html = readFileSync(resolve(output, 'index.html'), 'utf8')

test('the screenshot showcase exports four uncropped captures in the shared phone frame', async () => {
  const section = html.match(
    /<section\b[^>]*\bid="screenshots"[^>]*>[\s\S]*?<\/section>/
  )?.[0]
  assert.ok(section)
  assert.match(section, /aria-labelledby="screenshots-title"/)
  assert.doesNotMatch(
    section,
    /renderer-flip-status|renderer-flip-camera|status-bar-mask/
  )

  const figures = section.match(/<figure\b[\s\S]*?<\/figure>/g) ?? []
  const captures = [
    ['spicy', 603, 1311, 'Do For Love'],
    ['amll', 603, 1311, 'GAGA'],
    ['translations', 603, 1311, 'GERONIMO!'],
    ['landscape', 1311, 603, 'YES IT IS']
  ]
  assert.equal(figures.length, captures.length)
  for (const [index, [name, width, height, title]] of captures.entries()) {
    const figure = figures[index]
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
