'use client'

import { useEffect, useRef, useState } from 'react'
import { rendererMedia } from './renderer-media'
import { phoneOutline, phoneWalls } from './renderer-phone-shape'

const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? '/KineSync'
const nominalFrameMs = 1000 / 60
// The turn's easing amplifies a 0.04 progress step to at most 16.1° of yaw.
const maxProgressPerFrame = 0.04
const renderers = ['spicy', 'amll'] as const
const hasRecordings = renderers.some((renderer) => {
  const { mp4, webm } = rendererMedia[renderer]
  return mp4 || webm
})

type Playback = 'idle' | 'starting' | 'playing' | 'paused' | 'blocked'

function clamp(value: number) {
  return Math.max(0, Math.min(1, value))
}

export function RendererPhoneFlip() {
  const trackRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const phoneRef = useRef<HTMLDivElement>(null)
  const togglePlayback = useRef<(() => void) | null>(null)
  const [playback, setPlayback] = useState<Playback>('idle')

  useEffect(() => {
    const track = trackRef.current
    const stage = stageRef.current
    const phone = phoneRef.current
    if (!track || !stage || !phone) return

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const videos = {
      spicy: phone.querySelector<HTMLVideoElement>(
        'video[data-renderer="spicy"]'
      ),
      amll: phone.querySelector<HTMLVideoElement>('video[data-renderer="amll"]')
    }
    let visible = false
    let frame = 0
    let lastFrameTime: number | undefined
    let scrollStart = 0
    let scrollDistance = 1
    let targetProgress = 0
    let renderedProgress = 0
    let lastProgress = -1
    let status: Playback = 'idle'
    let selectedVideo: HTMLVideoElement | null = null
    let attempt: { video: HTMLVideoElement } | null = null

    function updatePlayback(next: Playback) {
      if (status === next) return
      status = next
      setPlayback(next)
    }

    function stopVideo() {
      const video = attempt?.video
      attempt = null
      video?.pause()
    }

    function suspendVideo() {
      if (!attempt) return
      stopVideo()
      updatePlayback('idle')
    }

    function startVideo(video: HTMLVideoElement) {
      // An earlier play request may settle after a pause or a renderer switch.
      const request = { video }
      attempt = request
      updatePlayback('starting')
      void video.play().then(
        () => {
          if (attempt === request) updatePlayback('playing')
        },
        () => {
          if (attempt !== request) return
          attempt = null
          updatePlayback('blocked')
        }
      )
    }

    const update = (progress: number) => {
      if (!visible || document.hidden) {
        suspendVideo()
        return
      }

      const active = progress < 0.5 ? 'spicy' : 'amll'
      if (progress !== lastProgress) {
        const turn = clamp((progress - 0.08) / 0.84)
        const easedTurn = turn ** 3 * (10 + turn * (-15 + 6 * turn))
        const landed = turn === 1
        // Derive the light and shadow from the same angle as the chassis.
        const angle = easedTurn * Math.PI
        const grazing = landed ? 0 : Math.sin(angle)
        // Rebase the sides after the half turn so both resting poses use zero rotation.
        const frontFace = landed ? 'amll' : 'spicy'
        if (stage.dataset.frontFace !== frontFace) {
          stage.dataset.frontFace = frontFace
        }
        stage.style.setProperty(
          '--phone-turn',
          `${landed ? 0 : easedTurn * 180}deg`
        )
        stage.style.setProperty('--phone-lean', String(grazing ** 2))
        stage.style.setProperty('--phone-facing', Math.cos(angle).toFixed(4))
        stage.style.setProperty('--phone-grazing', grazing.toFixed(4))
        stage.style.setProperty('--phone-light-mix', String(easedTurn))
        stage.style.setProperty(
          '--phone-fade',
          String(clamp((progress - 0.34) / 0.32))
        )
        if (stage.dataset.renderer !== active) stage.dataset.renderer = active
        lastProgress = progress
      }

      const next = reducedMotion.matches ? null : videos[active]
      if (!next) {
        suspendVideo()
        return
      }
      // The selected recording owns the playhead even while playback is paused.
      if (next !== selectedVideo) {
        const position = selectedVideo?.currentTime
        stopVideo()
        if (position !== undefined) {
          if (
            status === 'paused' &&
            next.readyState === next.HAVE_NOTHING &&
            next.preload === 'none'
          ) {
            next.preload = 'auto'
            if (next.networkState !== next.NETWORK_LOADING) next.load()
          }
          // Before metadata, currentTime stores the latest seek for the browser to apply.
          next.currentTime = next.duration ? position % next.duration : position
        }
        selectedVideo = next
      }
      if (
        status !== 'paused' &&
        status !== 'blocked' &&
        next !== attempt?.video
      ) {
        startVideo(next)
      }
    }

    function requestUpdate() {
      if (!visible || document.hidden || frame) return
      lastFrameTime ??= performance.now()
      frame = requestAnimationFrame(animate)
    }

    function animate(time: number) {
      frame = 0
      if (!visible || document.hidden) return
      const dt = Math.min(
        nominalFrameMs,
        Math.max(0, time - (lastFrameTime ?? time))
      )
      const remaining = targetProgress - renderedProgress
      const step = remaining * (1 - Math.exp(-dt / 55))
      const limit = (maxProgressPerFrame * dt) / nominalFrameMs
      renderedProgress += Math.max(-limit, Math.min(limit, step))
      if (
        reducedMotion.matches ||
        Math.abs(targetProgress - renderedProgress) < 0.0005
      ) {
        renderedProgress = targetProgress
      }
      update(renderedProgress)
      lastFrameTime = renderedProgress === targetProgress ? undefined : time
      if (lastFrameTime !== undefined) requestUpdate()
    }

    function stopUpdates() {
      cancelAnimationFrame(frame)
      frame = 0
      lastFrameTime = undefined
    }

    function onScroll() {
      targetProgress = clamp((window.scrollY - scrollStart) / scrollDistance)
      requestUpdate()
    }

    togglePlayback.current = () => {
      if (attempt) {
        stopVideo()
        updatePlayback('paused')
      } else if (visible && !document.hidden && !reducedMotion.matches) {
        updatePlayback('idle')
        // Keep play() inside the click so it has the browser's user activation.
        update(renderedProgress)
      }
    }

    const measure = () => {
      if (!visible) return
      const stickyTop = Number.parseFloat(getComputedStyle(stage).top) || 0
      const trackRect = track.getBoundingClientRect()
      scrollStart = trackRect.top + window.scrollY
      scrollDistance = Math.max(
        1,
        trackRect.height - stage.getBoundingClientRect().height - stickyTop
      )
      onScroll()
    }
    const resizeObserver = new ResizeObserver(measure)

    const observer = new IntersectionObserver(([entry]) => {
      if (visible === entry.isIntersecting) return
      visible = entry.isIntersecting
      if (visible) {
        measure()
        if (lastProgress === -1) renderedProgress = targetProgress
        resizeObserver.observe(track)
        resizeObserver.observe(document.documentElement)
        window.addEventListener('scroll', onScroll, { passive: true })
        window.addEventListener('resize', measure)
      } else {
        resizeObserver.disconnect()
        window.removeEventListener('scroll', onScroll)
        window.removeEventListener('resize', measure)
        stopUpdates()
        suspendVideo()
      }
    })

    function onVisibilityChange() {
      if (document.hidden) {
        stopUpdates()
        suspendVideo()
      } else if (visible) {
        measure()
      }
    }

    observer.observe(stage)
    document.addEventListener('visibilitychange', onVisibilityChange)
    reducedMotion.addEventListener('change', requestUpdate)
    return () => {
      togglePlayback.current = null
      observer.disconnect()
      resizeObserver.disconnect()
      stopUpdates()
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', measure)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      reducedMotion.removeEventListener('change', requestUpdate)
      stopVideo()
    }
  }, [])

  return (
    <section
      className="renderer-flip section"
      aria-labelledby="renderer-flip-title"
    >
      <div className="renderer-flip-copy">
        <h2 id="renderer-flip-title">Two ways to feel the lyrics.</h2>
        <p>Scroll to switch from Spicy to AMLL.</p>
        <p className="renderer-flip-note">
          Matched app recordings from the same lyric passage.
        </p>
      </div>
      <div className="renderer-flip-track" ref={trackRef}>
        <div
          className="renderer-flip-stage"
          data-renderer="spicy"
          data-front-face="spicy"
          ref={stageRef}
        >
          <div className="renderer-flip-perspective" aria-hidden="true">
            <div className="renderer-flip-light" />
            <div
              className="renderer-flip-phone"
              ref={phoneRef}
              style={phoneOutline}
            >
              <div className="renderer-flip-chassis">
                {phoneWalls.map(({ side, style }, index) => (
                  <div
                    className={`renderer-flip-wall renderer-flip-wall-${side}`}
                    style={style}
                    key={index}
                  />
                ))}
              </div>
              {renderers.map((renderer) => {
                const { poster, mp4, webm } = rendererMedia[renderer]
                return (
                  <div
                    className={`renderer-flip-face renderer-flip-face-${renderer}`}
                    key={renderer}
                  >
                    <div className="renderer-flip-screen">
                      <img src={`${basePath}${poster}`} loading="lazy" alt="" />
                      {(mp4 || webm) && (
                        <video
                          data-renderer={renderer}
                          poster={`${basePath}${poster}`}
                          preload="none"
                          loop
                          muted
                          playsInline
                        >
                          {webm && (
                            <source
                              src={`${basePath}${webm}`}
                              type="video/webm"
                            />
                          )}
                          {mp4 && (
                            <source
                              src={`${basePath}${mp4}`}
                              type="video/mp4"
                            />
                          )}
                        </video>
                      )}
                      <div className="renderer-flip-status">
                        <span className="renderer-flip-camera" />
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
          <div className="renderer-flip-caption">
            <ul className="renderer-flip-labels" role="list">
              {renderers.map((renderer) => (
                <li key={renderer} data-label={renderer}>
                  {rendererMedia[renderer].label}
                </li>
              ))}
            </ul>
            {hasRecordings && (
              <button
                className="renderer-flip-playback"
                type="button"
                onClick={() => togglePlayback.current?.()}
              >
                {playback === 'starting' || playback === 'playing'
                  ? 'Pause previews'
                  : 'Play previews'}
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}
