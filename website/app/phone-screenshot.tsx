import { phoneOutline, phoneWalls } from './renderer-phone-shape'

const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? '/KineSync'

const screenshots = {
  spicy: {
    title: 'Do For Love',
    caption: '2Pac · Spicy',
    alt: 'A lyric in Do For Love highlighted mid-line in the Spicy renderer.'
  },
  amll: {
    title: 'GAGA',
    caption: 'AMLL',
    alt: 'The AMLL renderer showing the current Korean lyric in GAGA in bright text.'
  },
  translations: {
    title: 'GERONIMO!',
    caption: 'DPR LIVE · Translations on',
    alt: 'An English translation sits directly below the active Korean lyric in GERONIMO!'
  },
  landscape: {
    title: 'YES IT IS',
    caption: 'Leon Thomas · Landscape view',
    alt: 'Landscape view of YES IT IS with album artwork on the left and lyrics on the right.'
  }
}

export function PhoneScreenshot({
  shot,
  className
}: {
  shot: keyof typeof screenshots
  className?: string
}) {
  const { title, caption, alt } = screenshots[shot]
  const landscape = shot === 'landscape'
  const classes = [
    'screenshot-shot',
    landscape && 'screenshot-shot-landscape',
    className
  ]
  return (
    <figure className={classes.filter(Boolean).join(' ')}>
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
                src={`${basePath}/previews/screenshot-${shot}.webp`}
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
  )
}
