import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import sharp from 'sharp'
import ts from 'typescript'

const html = readFileSync(resolve('out/index.html'), 'utf8')
const css = readFileSync(resolve('app/globals.css'), 'utf8')

function loadTypeScript(file, globals = {}) {
  const { outputText } = ts.transpileModule(
    readFileSync(resolve('app', file), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2020
      }
    }
  )
  const exports = {}
  runInNewContext(outputText, { ...globals, exports })
  return exports
}

const phoneShape = loadTypeScript('renderer-phone-shape.ts')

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
    const artwork = sharp(resolve('out', `${media}.webp`))
    const { format, width, height } = await artwork.metadata()
    assert.deepEqual([format, width, height], ['webp', 720, 1566], renderer)
    const pixels = await artwork
      .extract({ left: 430, top: 1061, width: 39, height: 38 })
      .removeAlpha()
      .raw()
      .toBuffer()
    for (let i = 0; i < pixels.length; i += 3) {
      const [red, green, blue] = pixels.subarray(i, i + 3)
      assert.ok(
        !(red > 180 && red - Math.max(green, blue) > 110),
        `${renderer} poster contains the recorded red indicator`
      )
    }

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
  reducedMotion = false,
  stickyTop = 0,
  trackHeight = 200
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
  const styles = new Map()
  let top = 0
  let layoutReads = 0
  const stage = {
    dataset: { renderer: 'spicy' },
    style: { setProperty: (name, value) => styles.set(name, value) },
    getBoundingClientRect: () => ({ height: 100 })
  }
  const refs = [
    {
      current: {
        getBoundingClientRect() {
          layoutReads++
          return { top, height: trackHeight }
        }
      }
    },
    { current: stage },
    {
      current: {
        querySelector: (selector) => (selector.includes('spicy') ? spicy : amll)
      }
    },
    { current: null }
  ]
  const events = new Map()
  let frame
  let time = 0
  let updateIntersection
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
    './renderer-phone-shape': phoneShape,
    './renderer-media': {
      rendererMedia: {
        spicy: { mp4: '/spicy.mp4', poster: '/spicy.webp' },
        amll: { mp4: '/amll.mp4', poster: '/amll.webp' }
      }
    }
  }
  const { RendererPhoneFlip } = loadTypeScript('renderer-phone-flip.tsx', {
    require: (name) => modules[name],
    process: { env: {} },
    document: { hidden: false, documentElement: {}, addEventListener() {} },
    window: {
      get scrollY() {
        return -top
      },
      matchMedia: () => ({ matches: reducedMotion, addEventListener() {} }),
      addEventListener: (name, listener) => events.set(name, listener),
      removeEventListener: (name) => events.delete(name)
    },
    getComputedStyle: () => ({ top: `${stickyTop}px` }),
    performance: { now: () => time },
    requestAnimationFrame(callback) {
      frame = callback
      return 1
    },
    cancelAnimationFrame() {
      frame = undefined
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    IntersectionObserver: class {
      constructor(callback) {
        updateIntersection = (isIntersecting) => callback([{ isIntersecting }])
      }
      observe() {
        updateIntersection(true)
      }
    }
  })
  RendererPhoneFlip()

  function advanceFrame(elapsed = 1000 / 60) {
    time += elapsed
    const callback = frame
    frame = undefined
    callback?.(time)
  }
  advanceFrame()

  function scrollTo(trackTop, settle = true) {
    top = trackTop
    events.get('scroll')()
    if (!settle) return
    for (let i = 0; frame && i < 60; i++) advanceFrame()
    assert.equal(frame, undefined, 'the animation should settle')
  }
  return {
    spicy,
    amll,
    stage,
    clickPlayback,
    scrollTo,
    advanceFrame,
    updateIntersection,
    turn: () => Number.parseFloat(styles.get('--phone-turn')),
    physicalYaw: () =>
      stage.dataset.frontFace === 'amll'
        ? 180
        : Number.parseFloat(styles.get('--phone-turn')),
    rotation: () => [
      Number(styles.get('--phone-grazing')) * 4,
      Number.parseFloat(styles.get('--phone-turn')),
      -6 * Number(styles.get('--phone-lean')) + 0
    ],
    layoutReads: () => layoutReads,
    framePending: () => Boolean(frame)
  }
}

test('the flip dampens scroll by elapsed time, settles, and cancels offscreen', () => {
  const faster = mountRendererFlip()
  const slower = mountRendererFlip()
  faster.scrollTo(-25)
  slower.scrollTo(-25)
  const startingYaw = faster.turn()
  const reads = faster.layoutReads()
  faster.scrollTo(-100, false)
  slower.scrollTo(-100, false)
  assert.equal(faster.turn(), startingYaw)
  faster.advanceFrame(8)
  assert.ok(faster.turn() > startingYaw && faster.turn() < 180)
  faster.advanceFrame(8)
  slower.advanceFrame(16)
  assert.ok(Math.abs(faster.turn() - slower.turn()) < 0.00001)
  assert.equal(faster.layoutReads(), reads)

  faster.scrollTo(-100)
  assert.equal(faster.turn(), 0)
  assert.equal(faster.framePending(), false)
  faster.scrollTo(-50, false)
  assert.equal(faster.framePending(), true)
  faster.updateIntersection(false)
  assert.equal(faster.framePending(), false)
})

test('slow frames never advance more than 18 degrees in either direction', () => {
  const flip = mountRendererFlip()
  for (const [target, expected] of [
    [-100, 180],
    [0, 0]
  ]) {
    flip.scrollTo(target, false)
    for (let i = 0; flip.framePending() && i < 60; i++) {
      const before = flip.physicalYaw()
      flip.advanceFrame([55, 70, 142][i % 3])
      assert.ok(Math.abs(flip.physicalYaw() - before) <= 18)
    }
    assert.equal(flip.physicalYaw(), expected)
    assert.equal(flip.framePending(), false)
  }
})

test('the top of the scroll track is upright regardless of the sticky header offset', () => {
  for (const stickyTop of [96, 76]) {
    const flip = mountRendererFlip({ stickyTop, trackHeight: 630 })
    assert.deepEqual(flip.rotation(), [0, 0, 0])
    flip.scrollTo(stickyTop - 530)
    assert.equal(flip.physicalYaw(), 180)
    flip.scrollTo(0)
    assert.deepEqual(flip.rotation(), [0, 0, 0])
    assert.equal(flip.stage.dataset.frontFace, 'spicy')
  }
})

test('settled endpoints are straight and face the selected renderer', () => {
  for (const reducedMotion of [false, true]) {
    const { stage, rotation, scrollTo } = mountRendererFlip({ reducedMotion })
    assert.deepEqual(rotation(), [0, 0, 0])
    assert.equal(stage.dataset.frontFace, 'spicy')
    if (!reducedMotion) {
      scrollTo(-50)
      const [pitch, yaw, lean] = rotation()
      assert.ok(pitch > 0 && yaw > 0 && lean < 0)
    }
    scrollTo(-100)
    assert.deepEqual(rotation(), [0, 0, 0])
    assert.equal(stage.dataset.frontFace, 'amll')
    assert.equal(stage.dataset.renderer, 'amll')
    scrollTo(0)
    assert.deepEqual(rotation(), [0, 0, 0])
    assert.equal(stage.dataset.frontFace, 'spicy')
  }
  assert.match(
    css,
    /transform:\s*rotateZ\(calc\(var\(--phone-lean, 0\) \* -6deg\)\)\s+rotateX\(calc\(var\(--phone-grazing, 0\) \* 4deg\)\)\s+rotateY\(var\(--phone-turn, 0deg\)\);/
  )
  assert.match(
    css,
    /\.renderer-flip-stage\[data-front-face='amll'\]\s*\{\s*--phone-spicy-side:\s*180deg;\s*--phone-amll-side:\s*0deg;/
  )
  assert.match(
    css,
    /\.renderer-flip-chassis\s*\{[^}]*transform:\s*rotateY\(var\(--phone-spicy-side, 0deg\)\);/
  )
})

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
    body.includes(
      '--phone-glass-radius:calc(var(--phone-radius)-var(--phone-bezel));'
    )
  )
  assert.ok(face.includes('clip-path:var(--phone-outline);'))
  assert.ok(screen.includes('clip-path:var(--phone-glass-outline);'))
  assert.match(
    css,
    /\.renderer-flip-screen img,\s*\.renderer-flip-screen video\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*object-fit:\s*contain;/
  )
})

test('the face offsets and perimeter wall span the same iPhone 16 Pro depth', () => {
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
    /\.renderer-flip-face-spicy\s*\{\s*transform:\s*rotateY\(var\(--phone-spicy-side, 0deg\)\)\s+translateZ\(var\(--phone-half-depth\)\);/
  )
  assert.match(
    css,
    /\.renderer-flip-face-amll\s*\{\s*transform:\s*rotateY\(var\(--phone-amll-side, 180deg\)\)\s+translateZ\(var\(--phone-half-depth\)\);/
  )
  assert.match(
    css,
    /\.renderer-flip-wall\s*\{[^}]*height:\s*var\(--phone-depth\);[^}]*rotateZ\(var\(--wall-angle\)\) rotateX\(90deg\);/
  )
})

test('side controls stay clipped to the backface-hidden chassis wall', () => {
  assert.match(
    css,
    /\.renderer-flip-wall\s*\{[^}]*overflow:\s*hidden;[^}]*-webkit-backface-visibility:\s*hidden;[^}]*backface-visibility:\s*hidden;/
  )
  const controls = css.match(
    /\.renderer-flip-wall-right::before\s*\{([^}]+)\}/
  )?.[1]
  assert.ok(controls)
  assert.doesNotMatch(controls, /(?:translate|transform)\s*:/)
})

test('each side joins consecutive points on the concentric chassis outline', () => {
  const { phoneOutline, phoneWalls } = phoneShape
  const body = phoneOutline['--phone-outline']
  assert.equal(
    phoneOutline['--phone-glass-outline'],
    body.replaceAll('--phone-radius', '--phone-glass-radius')
  )
  const radius = 11.5
  const width = 71.5
  const height = 149.6
  const inset = /calc\((0% \+|100% -) var\(--phone-radius\) \* ([\d.]+)\)/g
  function coordinate(expression, size) {
    if (expression.endsWith('%')) return (parseFloat(expression) / 100) * size
    const [, edge, amount] = [...expression.matchAll(inset)][0]
    return edge === '100% -' ? size - radius * amount : radius * amount
  }
  const points = [...body.matchAll(inset)].map(([expression], index) =>
    coordinate(expression, index % 2 ? height : width)
  )
  assert.equal(points.length, 2 * phoneWalls.length)
  assert.equal(phoneWalls.filter(({ side }) => side !== 'corner').length, 4)
  for (const [i, { style }] of phoneWalls.entries()) {
    const next = ((i + 1) % phoneWalls.length) * 2
    const x = coordinate(style['--wall-x'], width)
    const y = coordinate(style['--wall-y'], height)
    const angle = (parseFloat(style['--wall-angle']) * Math.PI) / 180
    const length = style['--wall-length']
    const scale = length.match(/\* ([\d.]+)\)$/)?.[1]
    const half =
      (scale
        ? radius * Number(scale)
        : (length.includes('--phone-height') ? height : width) - 2 * radius) / 2
    assert.ok(Math.abs(x - half * Math.cos(angle) - points[i * 2]) < 0.001)
    assert.ok(Math.abs(y - half * Math.sin(angle) - points[i * 2 + 1]) < 0.001)
    assert.ok(Math.abs(x + half * Math.cos(angle) - points[next]) < 0.001)
    assert.ok(Math.abs(y + half * Math.sin(angle) - points[next + 1]) < 0.001)
  }
})

test('the preview masks the recording status band on both phone faces', () => {
  assert.equal([...html.matchAll(/class="renderer-flip-status"/g)].length, 2)
  assert.match(
    css,
    /\.renderer-flip-status\s*\{[^}]*height:\s*8\.5%;[^}]*linear-gradient\([^}]*74%/
  )
})

test('the landing renderer demo uses the same motion preference during SSR and hydration', () => {
  const landing = readFileSync(resolve('app/landing.tsx'), 'utf8')
  assert.doesNotMatch(html, /<p class="reduced-note">/)
  assert.match(
    landing,
    /useSyncExternalStore\(\s*subscribeToReducedMotion,\s*\(\) => window\.matchMedia\(reducedMotionQuery\)\.matches,\s*\(\) => false\s*\)/
  )
  assert.match(landing, /const reduced = useReducedMotionPreference\(\)/)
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
    /\.renderer-flip-face-amll\s*\{[^}]*transform:\s*rotateY\(var\(--phone-amll-side, 180deg\)\)/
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
