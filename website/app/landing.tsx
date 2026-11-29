'use client'

import {
  useEffect,
  useRef,
  useSyncExternalStore,
  type CSSProperties
} from 'react'
import { motion, MotionConfig, useInView } from 'motion/react'
import {
  ArrowDown,
  ArrowRight,
  Download,
  FileDown,
  Play,
  Smartphone,
  Check,
  Star,
  Users,
  Scale,
  Activity
} from 'lucide-react'
import projectStats from './project-stats.json'
import { RendererPhoneFlip } from './renderer-phone-flip'
import { PhoneScreenshot } from './phone-screenshot'
import spicyScale from './spicy-scale.json'

const repo = 'https://github.com/Kineticron/KineSync'
const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? '/KineSync'
const spring = { type: 'spring' as const, damping: 18, stiffness: 240 }
const reducedMotionQuery = '(prefers-reduced-motion: reduce)'

function subscribeToReducedMotion(onChange: () => void) {
  const preference = window.matchMedia(reducedMotionQuery)
  preference.addEventListener('change', onChange)
  return () => preference.removeEventListener('change', onChange)
}

function useReducedMotionPreference() {
  return useSyncExternalStore(
    subscribeToReducedMotion,
    () => window.matchMedia(reducedMotionQuery).matches,
    () => false
  )
}

function ProjectStats() {
  const deck = useRef<HTMLDivElement>(null)
  const visible = useInView(deck)
  const reduce = useReducedMotionPreference()
  const snapshotDate = new Date(projectStats.updatedAt).toLocaleDateString(
    'en-US',
    {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC'
    }
  )
  const cards = [
    {
      key: 'stars',
      label: 'GitHub stars',
      value: String(projectStats.stars),
      icon: Star,
      href: `${repo}/stargazers`,
      detail: 'A little love for KineSync'
    },
    {
      key: 'contributors',
      label: 'Contributors',
      value: String(projectStats.contributors),
      icon: Users,
      href: `${repo}/graphs/contributors`,
      detail: 'You could be next'
    },
    {
      key: 'license',
      label: 'Open-source license',
      value: projectStats.license,
      icon: Scale,
      href: `${repo}/blob/main/LICENSE`,
      detail: 'Free to study. Free to build.'
    },
    {
      key: 'cadence',
      label: 'Always in motion',
      value: projectStats.cadence.days
        ? `~${projectStats.cadence.days} days`
        : 'Growing',
      icon: Activity,
      href: `${repo}/releases`,
      detail: projectStats.cadence.days
        ? `One update every ~${projectStats.cadence.days} days`
        : 'Follow the latest releases'
    }
  ]
  return (
    <div
      className="project-stats"
      ref={deck}
      aria-label="KineSync project statistics"
    >
      <div className="stats-light" aria-hidden="true" />
      {cards.map(({ key, label, value, icon: Icon, href, detail }, index) => (
        <motion.a
          className={`stat-window stat-${key} glass`}
          key={key}
          href={href}
          animate={{ y: visible && !reduce ? [0, -8, 0] : 0 }}
          transition={{
            y: {
              duration: 5 + index * 0.7,
              repeat: visible && !reduce ? Infinity : 0,
              ease: 'easeInOut'
            }
          }}
          whileHover={reduce ? undefined : { scale: 1.025, transition: spring }}
        >
          <div className="window-chrome" aria-hidden="true">
            <i />
            <i />
            <i />
            <Icon size={16} />
          </div>
          <div className="stat-content">
            <span className="stat-label">{label}</span>
            <strong>{value}</strong>
            <span className="stat-detail">{detail}</span>
            {key === 'cadence' && (
              <small>
                Average · {projectStats.cadence.releases} releases in the last{' '}
                {projectStats.cadence.windowDays} days
              </small>
            )}
          </div>
        </motion.a>
      ))}
      <a href={repo} className="stats-snapshot">
        GitHub snapshot · {snapshotDate} <ArrowRight size={13} />
      </a>
    </div>
  )
}

function GitHubIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M12 .75a11.25 11.25 0 0 0-3.56 21.92c.56.1.77-.24.77-.54v-2.1c-3.13.68-3.79-1.33-3.79-1.33-.51-1.3-1.25-1.65-1.25-1.65-1.02-.7.08-.68.08-.68 1.13.08 1.72 1.16 1.72 1.16 1 1.71 2.62 1.22 3.26.93.1-.72.4-1.22.71-1.5-2.5-.29-5.13-1.26-5.13-5.56 0-1.23.44-2.23 1.16-3.02-.12-.29-.5-1.43.11-2.98 0 0 .95-.3 3.1 1.15a10.76 10.76 0 0 1 5.63 0c2.15-1.45 3.1-1.15 3.1-1.15.61 1.55.23 2.69.11 2.98.72.79 1.16 1.79 1.16 3.02 0 4.31-2.63 5.27-5.14 5.55.41.35.76 1.03.76 2.08v3.1c0 .3.21.65.78.54A11.25 11.25 0 0 0 12 .75Z" />
    </svg>
  )
}

function Brand() {
  return (
    <a href="#main" className="brand">
      <img src={`${basePath}/app-icon.png`} width="34" height="34" alt="" />
      KineSync
    </a>
  )
}

const heroHeadline = 'Lyrics Synced to Your Spotify. All Your Devices.'
const heroIntro = 'The Free Lyrics Companion App for iOS and Android'
const heroSubtitles = [
  'Beautiful, word-by-word Spotify lyrics.',
  '100% free. No Spotify Premium needed.'
]
const heroFocusDelay = 0.1
const heroFocusDuration = 0.65
const heroLeadIn = heroFocusDelay + heroFocusDuration
const heroSecondsPerCharacter = 0.028
const heroWordOverlap = 0.12
const heroSubtitleDuration = 0.55
const spicyWordStep = 0.18
const spicyWordOverlap = 0.035
const spicyLineDuration = (text: string) =>
  text.split(' ').length * spicyWordStep + spicyWordOverlap

function LyricText({
  children,
  delay,
  renderer = 'amll',
  duration = (children.length + 1) * heroSecondsPerCharacter + heroWordOverlap
}: {
  children: string
  delay: number
  duration?: number
  renderer?: 'amll' | 'spicy'
}) {
  const line = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    // Spicy uses explicit word beats, rather than AMLL's shared line sweep.
    if (renderer === 'spicy') return
    const element = line.current
    if (!element) return
    const words = Array.from(
      element.querySelectorAll<HTMLElement>('.hero-lyric-word')
    )
    const measure = () => {
      // Layout dimensions stay stable while the title scales into focus.
      const widths = words.map((word) => word.offsetWidth)
      const totalWidth = widths.reduce((sum, width) => sum + width, 0)
      if (!totalWidth) return
      // Match AMLL's height-based feather and shared travel across words.
      const fadeWidth = words[0].offsetHeight * 0.56
      const speed = (totalWidth + fadeWidth) / duration
      let distance = 0
      words.forEach((word, index) => {
        word.style.setProperty('--lyric-feather', `${fadeWidth}px`)
        word.style.setProperty('--lyric-delay', `${delay + distance / speed}s`)
        word.style.setProperty(
          '--lyric-duration',
          `${(widths[index] + fadeWidth) / speed}s`
        )
        distance += widths[index]
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    words.forEach((word) => observer.observe(word))
    return () => observer.disconnect()
  }, [children, delay, duration, renderer])
  let elapsed = delay
  return (
    <span className={`hero-lyric-line hero-lyric-${renderer}`} ref={line}>
      {children.split(' ').map((word, index) => {
        const wordStep =
          renderer === 'spicy'
            ? spicyWordStep
            : ((word.length + 1) / (children.length + 1)) *
              (duration - heroWordOverlap)
        const wordDuration =
          wordStep + (renderer === 'spicy' ? spicyWordOverlap : heroWordOverlap)
        const wordDelay = elapsed
        elapsed += wordStep
        return (
          <span key={`${index}-${word}`}>
            {index > 0 ? ' ' : null}
            <span
              className="hero-lyric-word"
              style={
                {
                  '--lyric-delay': `${wordDelay}s`,
                  '--lyric-duration': `${wordDuration}s`
                } as CSSProperties
              }
            >
              <span className="hero-lyric-rest">{word}</span>
              <span className="hero-lyric-fill" aria-hidden="true">
                {word}
              </span>
            </span>
          </span>
        )
      })}
    </span>
  )
}

const downloads = [
  {
    name: 'iOS',
    file: 'KineSync-iOS-unsigned.ipa',
    guide: 'IOS_INSTALL.md',
    detail: 'Unsigned IPA. Sign and sideload on your iPhone or iPad.'
  },
  {
    name: 'Android',
    file: 'KineSync-Android.apk',
    guide: 'ANDROID_INSTALL.md',
    detail: 'Download the APK and install on your Android device.'
  }
]

export default function Landing() {
  const hero = useRef<HTMLDivElement>(null)
  const heroVisible = useInView(hero, { once: true })
  const subtitleStart =
    heroLeadIn +
    (heroHeadline.length + 1) * heroSecondsPerCharacter +
    heroWordOverlap
  return (
    <MotionConfig reducedMotion="user" transition={spring}>
      <div className="page-atmosphere" aria-hidden="true">
        <i className="wash-lavender" />
        <i className="wash-ice" />
        <i className="wash-rose" />
        <i className="wash-bottom" />
      </div>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="header glass">
        <Brand />
        <nav aria-label="Main navigation">
          <a href="#renderer-preview">Renderer preview</a>
          <a href="#your-files">Your lyrics</a>
          <a href="#download">Download</a>
        </nav>
        <a href={repo} className="github-button">
          <GitHubIcon size={18} />
          <span>GitHub</span>
        </a>
      </header>
      <main id="main">
        <section className="hero">
          <div
            className="hero-copy"
            ref={hero}
            data-lyric-playing={heroVisible}
            style={
              {
                '--hero-focus-delay': `${heroFocusDelay}s`,
                '--hero-focus-duration': `${heroFocusDuration}s`,
                '--hero-spicy-scale-duration': `${spicyScale.duration}s`,
                '--hero-spicy-scale-easing': spicyScale.easing
              } as CSSProperties
            }
          >
            <p className="intro hero-backing-lyric">
              <LyricText delay={subtitleStart} duration={heroSubtitleDuration}>
                {heroIntro}
              </LyricText>
            </p>
            <h1 aria-label={heroHeadline}>
              <LyricText delay={heroLeadIn}>{heroHeadline}</LyricText>
            </h1>
            <p className="hero-description hero-backing-lyric">
              <LyricText delay={subtitleStart} renderer="spicy">
                {heroSubtitles[0]}
              </LyricText>
              <br />
              <LyricText
                delay={subtitleStart + spicyLineDuration(heroSubtitles[0])}
                renderer="spicy"
              >
                {heroSubtitles[1]}
              </LyricText>
            </p>
            <div className="hero-actions">
              <motion.a
                whileHover={{ scale: 1.035 }}
                whileTap={{ scale: 0.96 }}
                className="button primary"
                href="#download"
              >
                Get KineSync <ArrowDown size={18} />
              </motion.a>
              <a className="quiet-link" href="#renderer-preview">
                Watch the style switch <Play size={15} />
              </a>
            </div>
            <p className="platform-note">
              <Smartphone size={15} /> Made for iOS and Android
            </p>
          </div>
          <div className="hero-stage">
            <div className="stage-light" />
            <PhoneScreenshot shot="spicy" className="hero-capture" />
          </div>
        </section>
        <div className="benefits" aria-label="Why KineSync">
          <div>
            <strong>100% free</strong>
            <span>No Spotify Premium required</span>
          </div>
          <div>
            <strong>Your files, in your hands</strong>
            <span>Save and export your lyrics</span>
          </div>
          <div>
            <strong>iOS + Android</strong>
            <span>The same experience on both</span>
          </div>
          <div>
            <strong>Fully open source</strong>
            <span>Explore every line of code</span>
          </div>
        </div>
        <div id="renderer-preview">
          <RendererPhoneFlip />
        </div>
        <section
          className="translation-feature section"
          aria-labelledby="translation-title"
        >
          <div>
            <h2 id="translation-title">Read along in translation.</h2>
            <p>
              When a translation is available, read it beneath the original
              lyrics.
            </p>
          </div>
          <PhoneScreenshot shot="translations" />
        </section>
        <section id="your-files" className="ownership section">
          <div className="vault-preview glass">
            <div className="vault-header">
              <img
                src={`${basePath}/app-icon.png`}
                width="28"
                height="28"
                alt=""
              />
              <span>Your lyrics vault</span>
              <FileDown size={22} />
            </div>
            <div className="vault-files">
              {[
                {
                  title: 'Blinding Lights',
                  artist: 'The Weeknd',
                  cover: 'blinding-lights.webp'
                },
                { title: 'Racks', artist: 'slayr', cover: 'racks.webp' },
                {
                  title: 'GERONIMO!',
                  artist: 'DPR Live',
                  cover: 'geronimo.webp'
                }
              ].map(({ title, artist, cover }) => (
                <div className="vault-file" key={title}>
                  <img
                    className="file-cover"
                    src={`${basePath}/covers/${cover}`}
                    alt=""
                    width="52"
                    height="52"
                    loading="lazy"
                  />
                  <span>
                    <strong>{title}</strong>
                    <small>
                      {artist} · {title}.ttml
                    </small>
                  </span>
                  <Check size={17} />
                </div>
              ))}
            </div>
            <div className="vault-bottom">
              <span>Saved by you. Kept by you.</span>
              <span className="export-pill">
                Export .ttml <ArrowRight size={14} />
              </span>
            </div>
            <p className="placeholder-label">
              Vault layout preview · App capture coming soon
            </p>
          </div>
          <div className="ownership-copy">
            <h2>
              Your favorite words.
              <br />
              Your own files.
            </h2>
            <p>
              Build a lyrics collection you can actually keep. Save songs to
              your local vault, bring your own TTML files, and export them
              whenever you want.
            </p>
            <p className="ownership-detail">
              Your lyrics files stay in your hands. Ready to back up, move, and
              use again.
            </p>
            <a href={`${repo}#readme`} className="quiet-link">
              Explore the lyrics vault <ArrowRight size={17} />
            </a>
          </div>
        </section>
        <section className="open-section section">
          <div className="open-copy">
            <GitHubIcon size={36} />
            <h2>
              Made for music.
              <br />
              Open to everyone.
            </h2>
            <p>
              100% free and fully open source. Read the code, suggest a feature,
              or help make KineSync better for the next person who presses play.
            </p>
            <a href={repo} className="button secondary">
              <GitHubIcon size={19} /> Explore on GitHub
            </a>
            <div className="open-links">
              <a href={`${repo}/blob/main/CONTRIBUTING.md`}>Contribute</a>
              <a href={`${repo}/issues`}>Share an idea</a>
              <a href={`${repo}/blob/main/LICENSE`}>Read the license</a>
            </div>
          </div>
          <ProjectStats />
        </section>
        <section id="download" className="download-section section">
          <div className="download-heading">
            <h2>
              Bring your lyrics
              <br />
              along for the ride.
            </h2>
            <p>One app. Both platforms. All yours.</p>
          </div>
          <PhoneScreenshot shot="landscape" className="download-capture" />
          <div className="download-options">
            {downloads.map((item) => (
              <article className="download-card glass" key={item.name}>
                <Smartphone size={30} strokeWidth={1.4} />
                <h3>KineSync for {item.name}</h3>
                <p>{item.detail}</p>
                <motion.a
                  whileHover={{ y: -3 }}
                  whileTap={{ scale: 0.97 }}
                  href={`${repo}/releases/latest/download/${item.file}`}
                  className="button primary"
                >
                  <Download size={18} /> Download for {item.name}
                </motion.a>
                <a
                  className="quiet-link"
                  href={`${repo}/blob/main/${item.guide}`}
                >
                  Installation guide <ArrowRight size={14} />
                </a>
              </article>
            ))}
          </div>
          <p className="download-note">
            100% free. No Spotify Premium needed.{' '}
            <a href={`${repo}/releases/latest`}>Release notes</a>
          </p>
        </section>
        <section className="faq-section section">
          <h2>
            A few things
            <br />
            before you listen.
          </h2>
          <div className="faq-list">
            {[
              [
                'Is KineSync really free?',
                'Yes. KineSync is 100% free and fully open source. Optional external services, such as AI translation providers, may have their own usage limits.'
              ],
              [
                'Do I need Spotify Premium?',
                'No. KineSync works without Spotify Premium. Available playback controls depend on your Spotify account and connection method.'
              ],
              [
                'Can I keep my lyrics files?',
                'Yes. Keep local TTML copies, back them up, export them, and bring your own files into the vault.'
              ],
              [
                'How do I install it?',
                'Download the Android APK or the iOS IPA from GitHub Releases. iOS builds must be signed and sideloaded. The installation guides walk you through the steps.'
              ],
              [
                'Is KineSync affiliated with Spotify?',
                'KineSync is an independent community project and is not affiliated with or endorsed by Spotify.'
              ]
            ].map(([question, answer]) => (
              <details key={question}>
                <summary>
                  {question}
                  <span aria-hidden="true">+</span>
                </summary>
                <p>{answer}</p>
              </details>
            ))}
          </div>
          <PhoneScreenshot shot="amll" className="faq-capture" />
        </section>
      </main>
      <footer className="footer">
        <div className="footer-top">
          <Brand />
          <p>All Lyrics, All Devices, Always</p>
          <a href={repo}>
            <GitHubIcon size={18} /> GitHub
          </a>
        </div>
        <div className="footer-bottom">
          <span>Free. Open source. Yours to keep.</span>
          <a href={`${repo}#readme`}>Documentation</a>
          <a href={`${basePath}/licenses/third-party.txt`}>
            Third-party notices
          </a>
          <a href="#main">Back to top ↑</a>
        </div>
      </footer>
    </MotionConfig>
  )
}
