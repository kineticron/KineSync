import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import sharp from 'sharp'
import ts from 'typescript'

const html = readFileSync(resolve('out/index.html'), 'utf8')
const css = readFileSync(resolve('app/globals.css'), 'utf8')

test('the exported flip pairs each renderer with its matched recording and lazy poster', async () => {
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
    const media = `previews/renderers/promise-${renderer}`
    const face = section.split(`renderer-flip-face-${renderer}"`)[1]
    assert.ok(face, renderer)
    const poster = face.match(/^[^<]*<div[^>]*>\s*(<img[^>]*>)/)?.[1]
    assert.ok(poster, renderer)
    assert.match(poster, /\balt=""/)
    assert.match(poster, /\bloading="lazy"/)
    assert.ok(poster.includes(`/${media}.webp"`), renderer)
    const { format, width, height } = await sharp(
      resolve('out', `${media}.webp`)
    ).metadata()
    assert.deepEqual([format, width, height], ['webp', 720, 1566], renderer)

    const video = face.match(/<video\b[\s\S]*?<\/video>/)?.[0]
    assert.ok(video, renderer)
    assert.match(video, /\bpreload="none"/)
    assert.ok(video.includes(`/${media}.webp"`), renderer)
    const sources = video.match(/<source\b[^>]*>/g) ?? []
    for (const extension of ['webm', 'mp4']) {
      const file = `${media}.${extension}`
      assert.ok(
        sources.some(
          (source) =>
            source.includes(`/${file}"`) &&
            source.includes(`type="video/${extension}"`)
        ),
        file
      )
      assert.ok(statSync(resolve('out', file)).size > 0, file)
    }
  }
})

test('the decorative perspective layer lets clicks reach the playback control', () => {
  assert.match(
    css,
    /\.renderer-flip-perspective\s*\{[^}]*pointer-events:\s*none;/
  )
})

function mountRendererFlip({
  unloadedAmll = false,
  reducedMotion = false
} = {}) {
  const video = (currentTime, ready = true) => ({
    HAVE_NOTHING: 0,
    NETWORK_LOADING: 2,
    currentTime,
    duration: ready ? 9 : NaN,
    readyState: ready ? 2 : 0,
    networkState: 1,
    preload: 'none',
    loads: 0,
    paused: true,
    starts: [],
    displayedTime: currentTime,
    load() {
      this.loads++
      this.networkState = this.NETWORK_LOADING
      this.currentTime = 0
    },
    finishLoad() {
      assert.equal(this.networkState, this.NETWORK_LOADING)
      this.readyState = 2
      this.duration = 9
      this.networkState = 1
      this.displayedTime = this.currentTime
    },
    play() {
      this.starts.push(this.currentTime)
      this.paused = false
      return Promise.resolve()
    },
    pause() {
      this.paused = true
    }
  })
  const spicy = video(0, !reducedMotion)
  const amll = unloadedAmll ? video(0, false) : video(8.1665)
  let top = 0
  const stage = {
    dataset: { renderer: 'spicy' },
    style: { setProperty() {} },
    getBoundingClientRect: () => ({ height: 100 })
  }
  const refs = [
    { current: { getBoundingClientRect: () => ({ top, height: 200 }) } },
    { current: stage },
    {
      current: {
        querySelector: (selector) => (selector.includes('spicy') ? spicy : amll)
      }
    },
    { current: null }
  ]
  const events = new Map()
  let runFrame
  let clickPlayback
  const renderElement = (type, props) => {
    if (type === 'button') clickPlayback = props.onClick
  }
  const modules = {
    react: {
      useRef: () => refs.shift(),
      useState: (initial) => [initial, () => {}],
      useEffect: (effect) => effect()
    },
    'react/jsx-runtime': { jsx: renderElement, jsxs: renderElement },
    './renderer-media': {
      rendererMedia: {
        spicy: { mp4: '/spicy.mp4', poster: '/spicy.webp' },
        amll: { mp4: '/amll.mp4', poster: '/amll.webp' }
      }
    }
  }
  const { outputText } = ts.transpileModule(
    readFileSync(resolve('app/renderer-phone-flip.tsx'), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2020
      }
    }
  )
  const exports = {}
  runInNewContext(outputText, {
    exports,
    require: (name) => modules[name],
    process: { env: {} },
    document: { hidden: false, addEventListener() {} },
    window: {
      matchMedia: () => ({ matches: reducedMotion, addEventListener() {} }),
      addEventListener: (name, listener) => events.set(name, listener)
    },
    getComputedStyle: () => ({ top: '0px' }),
    requestAnimationFrame(callback) {
      runFrame = callback
      return 1
    },
    IntersectionObserver: class {
      constructor(callback) {
        this.callback = callback
      }
      observe() {
        this.callback([{ isIntersecting: true }])
      }
    }
  })
  exports.RendererPhoneFlip()
  runFrame()

  function scrollTo(trackTop) {
    top = trackTop
    events.get('scroll')()
    runFrame()
  }
  return { spicy, amll, stage, clickPlayback, scrollTo }
}

test('flipping while paused transfers the playhead before the next Play click', () => {
  const { spicy, amll, stage, clickPlayback, scrollTo } = mountRendererFlip()
  assert.equal(spicy.paused, false)
  spicy.currentTime = 7.3483
  clickPlayback()

  scrollTo(-75)
  assert.equal(stage.dataset.renderer, 'amll')
  assert.equal(amll.currentTime, 7.3483)
  assert.equal(amll.paused, true)
  assert.deepEqual(amll.starts, [])

  clickPlayback()
  assert.deepEqual(amll.starts, [7.3483])

  amll.currentTime = 7.75
  scrollTo(-25)
  assert.equal(amll.paused, true)
  assert.deepEqual(spicy.starts, [0, 7.75])
})

test('a cold paused face loads the latest requested frame without playing', () => {
  const { spicy, amll, clickPlayback, scrollTo } = mountRendererFlip({
    unloadedAmll: true
  })
  spicy.currentTime = 6.949
  clickPlayback()
  scrollTo(-75)
  assert.equal(amll.preload, 'auto')
  assert.equal(amll.loads, 1)
  assert.equal(amll.currentTime, 6.949)
  assert.equal(amll.displayedTime, 0)

  scrollTo(-25)
  clickPlayback()
  spicy.currentTime = 7.3483
  clickPlayback()
  scrollTo(-75)
  amll.finishLoad()
  assert.equal(amll.loads, 1)
  assert.equal(amll.displayedTime, 7.3483)
  assert.equal(amll.paused, true)
  assert.deepEqual(amll.starts, [])

  clickPlayback()
  assert.deepEqual(amll.starts, [7.3483])
})

test('reduced motion switches faces with both recordings still unloaded', () => {
  const { spicy, amll, stage, scrollTo } = mountRendererFlip({
    unloadedAmll: true,
    reducedMotion: true
  })
  scrollTo(-75)
  assert.equal(stage.dataset.renderer, 'amll')
  for (const video of [spicy, amll]) {
    assert.equal(video.preload, 'none')
    assert.equal(video.loads, 0)
    assert.deepEqual(video.starts, [])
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
