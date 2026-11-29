type RendererMedia = {
  label: string
  poster: string
  mp4?: string
  webm?: string
}

export const rendererMedia: Record<'spicy' | 'amll', RendererMedia> = {
  spicy: {
    label: 'Spicy',
    poster: '/previews/renderers/promise-spicy.webp',
    mp4: '/previews/renderers/promise-spicy.mp4',
    webm: '/previews/renderers/promise-spicy.webm'
  },
  amll: {
    label: 'AMLL',
    poster: '/previews/renderers/promise-amll.webp',
    mp4: '/previews/renderers/promise-amll.mp4',
    webm: '/previews/renderers/promise-amll.webm'
  }
}
