import type { CSSProperties } from 'react'

const cornerSteps = 6

// Clockwise from the top edge. The offsets are fractions of the corner radius.
const corners = [
  { right: true, bottom: false, side: 'right', angle: 90 },
  { right: true, bottom: true, side: 'bottom', angle: 180 },
  { right: false, bottom: true, side: 'left', angle: -90 },
  { right: false, bottom: false, side: 'top', angle: 0 }
]

function rounded(value: number) {
  return Number(value.toFixed(5))
}

const profiles = corners.map((corner, index) => {
  const points = Array.from({ length: cornerSteps + 1 }, (_, step) => {
    const angle = ((index - 1 + step / cornerSteps) * Math.PI) / 2
    return {
      x: rounded(1 - Math.abs(Math.cos(angle)) ** (2 / 2.75)),
      y: rounded(1 - Math.abs(Math.sin(angle)) ** (2 / 2.75))
    }
  })
  return { ...corner, points }
})

function inset(farEdge: boolean, radius: string, amount: number) {
  return `calc(${farEdge ? '100% -' : '0% +'} var(${radius}) * ${amount})`
}

function outline(radius: string) {
  const points = profiles.flatMap(({ right, bottom, points }) =>
    points.map(
      ({ x, y }) => `${inset(right, radius, x)} ${inset(bottom, radius, y)}`
    )
  )
  return `polygon(${points.join(', ')})`
}

export const phoneOutline = {
  '--phone-outline': outline('--phone-radius'),
  '--phone-glass-outline': outline('--phone-glass-radius')
} as CSSProperties

type Wall = { side: string; style: CSSProperties }

function wall(
  side: string,
  x: string,
  y: string,
  length: string,
  angle: number
): Wall {
  return {
    side,
    style: {
      '--wall-x': x,
      '--wall-y': y,
      '--wall-length': length,
      '--wall-angle': `${rounded(angle)}deg`
    } as CSSProperties
  }
}

export const phoneWalls = profiles.flatMap(
  ({ right, bottom, side, angle, points }) => {
    const radius = '--phone-radius'
    const vertical = side === 'right' || side === 'left'
    const arcs = points.slice(1).map((end, index) => {
      const start = points[index]
      const dx = (end.x - start.x) * (right ? -1 : 1)
      const dy = (end.y - start.y) * (bottom ? -1 : 1)
      return wall(
        'corner',
        inset(right, radius, rounded((start.x + end.x) / 2)),
        inset(bottom, radius, rounded((start.y + end.y) / 2)),
        `calc(var(${radius}) * ${rounded(Math.hypot(dx, dy))})`,
        (Math.atan2(dy, dx) * 180) / Math.PI
      )
    })
    return [
      ...arcs,
      wall(
        side,
        vertical ? (right ? '100%' : '0%') : '50%',
        vertical ? '50%' : bottom ? '100%' : '0%',
        `calc(var(${vertical ? '--phone-height' : '--phone-width'}) - 2 * var(${radius}))`,
        angle
      )
    ]
  }
)
