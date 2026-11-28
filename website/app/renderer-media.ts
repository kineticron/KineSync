type RendererMedia = {
  label: string
  poster: string
  mp4?: string
  webm?: string
}

// TODO: Add Rishit's portrait recordings and matching posters for Spicy and AMLL.
// Use the same song and playback position in both captures.
export const rendererMedia: Record<'spicy' | 'amll', RendererMedia> = {
  spicy: {
    label: 'Spicy',
    poster: '/previews/player.webp'
  },
  amll: {
    label: 'AMLL',
    poster: '/previews/artwork.webp'
  }
}
