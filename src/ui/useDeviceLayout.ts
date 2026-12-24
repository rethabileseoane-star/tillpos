import { useEffect, useState } from 'react'

/**
 * Device/screen classification used to tune the till for tablets.
 *
 * A phone in landscape can be wider than 768 CSS pixels (for example 844×390)
 * but its short side is still phone-sized, so the short side is what separates
 * a phone from a tablet. The same thresholds are mirrored in
 * `public/theme-init.js` so the first paint already has the right attribute.
 */
export const PHONE_MAX_WIDTH = 768
export const TABLET_MIN_SIDE = 600
export const TABLET_MAX_SIDE = 1600

export type DeviceKind = 'phone' | 'tablet' | 'desktop'
export type DeviceOrientation = 'portrait' | 'landscape'

export interface DeviceLayout {
  kind: DeviceKind
  isPhone: boolean
  isTablet: boolean
  isDesktop: boolean
  orientation: DeviceOrientation
  width: number
  height: number
}

export function classifyDevice(width: number, height: number): DeviceLayout {
  const shortSide = Math.min(width, height)
  const longSide = Math.max(width, height)
  const isPhone = width < PHONE_MAX_WIDTH || shortSide < TABLET_MIN_SIDE
  const isTablet = !isPhone && longSide <= TABLET_MAX_SIDE
  const isDesktop = !isPhone && !isTablet
  return {
    kind: isPhone ? 'phone' : isTablet ? 'tablet' : 'desktop',
    isPhone,
    isTablet,
    isDesktop,
    orientation: width >= height ? 'landscape' : 'portrait',
    width,
    height,
  }
}

export function detectDeviceLayout(): DeviceLayout {
  if (typeof window === 'undefined') return classifyDevice(1024, 768)
  return classifyDevice(window.innerWidth, window.innerHeight)
}

/**
 * Reactive device classification. Also mirrors the result onto
 * `<html data-device="..." data-orientation="...">` for CSS hooks.
 */
export function useDeviceLayout(): DeviceLayout {
  const [layout, setLayout] = useState<DeviceLayout>(detectDeviceLayout)

  useEffect(() => {
    const update = () => setLayout(detectDeviceLayout())
    update()

    let frame = 0
    const onResize = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(update)
    }
    window.addEventListener('resize', onResize)
    window.addEventListener('orientationchange', onResize)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onResize)
    }
  }, [])

  useEffect(() => {
    const root = document.documentElement
    root.dataset.device = layout.kind
    root.dataset.orientation = layout.orientation
  }, [layout.kind, layout.orientation])

  return layout
}

/** Human-facing summary for the Settings device card. */
export function describeDeviceLayout(layout: DeviceLayout): string {
  const kind =
    layout.kind === 'tablet'
      ? 'Tablet'
      : layout.kind === 'desktop'
        ? 'Desktop'
        : 'Phone'
  return `${kind} · ${layout.orientation}`
}
