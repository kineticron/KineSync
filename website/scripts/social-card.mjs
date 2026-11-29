import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import sharp from 'sharp'
import ts from 'typescript'

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"><defs><radialGradient id="glow"><stop stop-color="#a7a6cb" stop-opacity=".2"/><stop offset="1" stop-color="#090a11" stop-opacity="0"/></radialGradient></defs><rect width="1200" height="630" fill="#090a11"/><ellipse cx="960" cy="315" rx="380" ry="350" fill="url(#glow)"/><text x="135" y="98" fill="#f8f8fe" font-size="30" font-family="Arial" font-weight="bold">KineSync</text><g fill="#f8f8fe" font-size="76" font-family="Arial" font-weight="bold" letter-spacing="-3"><text x="70" y="235">All Lyrics,</text><text x="70" y="326">All Devices,</text><text x="70" y="417">Always</text></g><text x="70" y="506" fill="#c2e9fb" font-size="23" font-family="Arial">100% free. No Spotify Premium needed.</text><text x="70" y="548" fill="#b9b9c9" font-size="20" font-family="Arial">iOS + Android. Fully open source.</text></svg>`
const icon = await sharp('public/app-icon.png').resize(45, 45).toBuffer()
const css = readFileSync('app/globals.css', 'utf8')
const dimensions = Object.fromEntries(
  [
    ...css.matchAll(
      /--phone-(body-width|body-height|screen-width|screen-height): ([\d.]+);/g
    )
  ].map(([, name, value]) => [name, Number(value)])
)
const ratio = dimensions['screen-height'] / dimensions['screen-width']
const bezel =
  (ratio * dimensions['body-width'] - dimensions['body-height']) /
  (2 * (ratio - 1))
const screenWidth = dimensions['screen-width'] / 6
const screenHeight = dimensions['screen-height'] / 6
const scale = screenWidth / (dimensions['body-width'] - 2 * bezel)
const radius = Number(
  css.match(/--phone-radius: calc\(var\(--phone-unit\) \* ([\d.]+)\);/)[1]
)
const bodyWidth = dimensions['body-width'] * scale
const bodyHeight = dimensions['body-height'] * scale
const rim = bezel * scale
const model = {}
runInNewContext(
  ts.transpileModule(readFileSync('app/renderer-phone-shape.ts', 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020
    }
  }).outputText,
  { exports: model }
)
function outline(polygon, width, height, corner) {
  return [
    ...polygon.matchAll(
      /calc\((0% \+|100% -) var\(--phone-(?:glass-)?radius\) \* ([\d.]+)\)/g
    )
  ]
    .map(([, edge, amount], i) => {
      const inset = corner * Number(amount)
      return edge === '100% -' ? (i % 2 ? height : width) - inset : inset
    })
    .join(' ')
}
const frame = outline(
  model.phoneOutline['--phone-outline'],
  bodyWidth,
  bodyHeight,
  radius * scale
)
const glass = outline(
  model.phoneOutline['--phone-glass-outline'],
  screenWidth,
  screenHeight,
  (radius - bezel) * scale
)
const left = Math.round(970 - bodyWidth / 2)
const top = Math.round((630 - bodyHeight) / 2)
const device = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"><defs><linearGradient id="rim" x2="100%" y2="100%"><stop stop-color="#928e84"/><stop offset=".34" stop-color="#27282a"/><stop offset=".72" stop-color="#545458"/><stop offset="1" stop-color="#6f6a60"/></linearGradient></defs><polygon transform="translate(${left} ${top})" points="${frame}" fill="url(#rim)"/></svg>`
)
const mask = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${screenWidth}" height="${screenHeight}"><polygon points="${glass}" fill="#fff"/></svg>`
)
const player = await sharp('public/previews/screenshot-spicy.webp')
  .resize(screenWidth, screenHeight)
  .composite([{ input: mask, blend: 'dest-in' }])
  .png()
  .toBuffer()
await sharp(Buffer.from(svg))
  .composite([
    { input: icon, left: 70, top: 63 },
    { input: device },
    { input: player, left: left + Math.round(rim), top: top + Math.round(rim) }
  ])
  .png()
  .toFile('public/social-card.png')
