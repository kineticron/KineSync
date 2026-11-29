import { phoneOutline, phoneWalls } from './renderer-phone-shape'

const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? '/KineSync'

const screenshots = [
  {
    file: 'spicy',
    title: 'Do For Love',
    caption: '2Pac · Spicy',
    alt: 'A lyric in Do For Love highlighted mid-line in the Spicy renderer.'
  },
  {
    file: 'amll',
    title: 'GAGA',
    caption: 'AMLL',
    alt: 'The AMLL renderer showing the current Korean lyric in GAGA in bright text.'
  },
  {
    file: 'translations',
    title: 'GERONIMO!',
    caption: 'DPR LIVE · Translations on',
    alt: 'An English translation sits directly below the active Korean lyric in GERONIMO!'
  },
  {
    file: 'landscape',
    title: 'YES IT IS',
    caption: 'Leon Thomas · Landscape view',
    alt: 'Landscape view of YES IT IS with album artwork on the left and lyrics on the right.',
    landscape: true
  }
]

export function ScreenshotShowcase() {
  return (
    <section
      className="screenshot-showcase section"
      id="screenshots"
      aria-labelledby="screenshots-title"
    >
      <div className="section-copy">
        <h2 id="screenshots-title">KineSync on iPhone.</h2>
        <p>Captured on an iPhone 16 Pro.</p>
      </div>
      <div className="screenshot-grid">
        {screenshots.map(({ file, title, caption, alt, landscape }) => (
          <figure
            className={`screenshot-shot${landscape ? ' screenshot-shot-landscape' : ''}`}
            key={file}
          >
            <div className="screenshot-device">
              <div className="renderer-flip-phone" style={phoneOutline}>
                <div className="renderer-flip-chassis" aria-hidden="true">
                  {phoneWalls.map(({ side, style }, index) => (
                    <div
                      className={`renderer-flip-wall renderer-flip-wall-${side}`}
                      style={style}
                      key={index}
                    />
                  ))}
                </div>
                <div className="renderer-flip-face renderer-flip-face-spicy">
                  <div className="renderer-flip-screen">
                    <img
                      src={`${basePath}/previews/screenshot-${file}.webp`}
                      alt={alt}
                      width={landscape ? 1311 : 603}
                      height={landscape ? 603 : 1311}
                      loading="lazy"
                      decoding="async"
                    />
                  </div>
                </div>
              </div>
            </div>
            <figcaption>
              <strong>{title}</strong>
              <span>{caption}</span>
            </figcaption>
          </figure>
        ))}
      </div>
    </section>
  )
}
