import { useCallback, useEffect, useRef, useState } from 'react'
import { decodeFrame, hasNativeDetector } from './detector'
import { RETAIL_FORMATS } from '@/domain/barcode'

export type ScannerStatus =
  | 'idle'
  | 'starting'
  | 'scanning'
  | 'denied'
  | 'insecure'
  | 'unavailable'
  | 'error'

export interface UseScannerOptions {
  /** Fired once per accepted read. The hook debounces repeats itself. */
  onDetected: (code: string) => void
  /**
   * A barcode held in front of the lens fires continuously. Without this guard
   * a single physical item would add ten copies to the cart.
   */
  debounceMs?: number
  /**
   * How many frames must agree on the same code before it is accepted. A
   * single noisy frame is common when the camera misses; two matching reads
   * filter that noise without feeling slow to the cashier.
   */
  confirmFrames?: number
}

export interface ScannerState {
  status: ScannerStatus
  error: string | null
  torchOn: boolean
  torchAvailable: boolean
  isSecure: boolean
  isInstalled: boolean
  nativeApi: boolean
  /**
   * `RefObject<HTMLVideoElement | null>` is the React 19 type. React 18 wants the
   * narrower form, and the cast here keeps the hook usable on both.
   */
  videoRef: React.RefObject<HTMLVideoElement | null> & {
    current: HTMLVideoElement | null
  }
  start: () => Promise<void>
  stop: () => void
  toggleTorch: () => void
}

function isSecureContextOk(): boolean {
  return (
    window.isSecureContext ||
    location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1'
  )
}

function isInstalled(): boolean {
  const standalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true
  return standalone
}

// Generous enough that a slow Android WASM frame still has time to agree with
// the next one; a single noisy frame is still discarded unless it repeats soon.
const CONFIRM_WINDOW_MS = 5000
const START_TIMEOUT_MS = 15_000
const MAX_DECODE_DIMENSION = 960
const FRAME_INTERVAL_MS = 50

export function useBarcodeScanner(options: UseScannerOptions): ScannerState {
  const { onDetected, debounceMs = 1500, confirmFrames = 2 } = options
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const rafRef = useRef<number | null>(null)
  const candidateRef = useRef<{ code: string; count: number; at: number } | null>(
    null,
  )
  /**
   * Bumped on every start/stop. An in-flight `decodeFrame` that resolves after
   * stop() must not schedule another frame, or the loop resurrects itself and a
   * later start() runs a second decoder alongside the first.
   */
  const runIdRef = useRef(0)
  const lastCodeRef = useRef<{ code: string; at: number } | null>(null)
  const onDetectedRef = useRef(onDetected)
  onDetectedRef.current = onDetected

  const [status, setStatus] = useState<ScannerStatus>('idle')
  const [error, setError] = useState<string | null>(null)
  const [torchOn, setTorchOn] = useState(false)
  const [torchAvailable, setTorchAvailable] = useState(false)

  const stop = useCallback(() => {
    runIdRef.current++
    candidateRef.current = null
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    setStatus('idle')
    setTorchOn(false)
    setTorchAvailable(false)
  }, [])

  const start = useCallback(async () => {
    if (!isSecureContextOk()) {
      setStatus('insecure')
      setError(
        'Camera needs HTTPS. Open the app over https:// or use localhost.',
      )
      return
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus('unavailable')
      setError(
        'This browser will not expose the camera until the app is installed. ' +
          'Use "Add to Home screen" and launch from the icon.',
      )
      return
    }
    // Already live (e.g. a double tap on "Start scanner") — one stream only.
    if (streamRef.current) return

    setStatus('starting')
    setError(null)

    // Token for this attempt. stop() bumps runIdRef, so a permission prompt
    // that resolves after the user gave up releases its stream instead of
    // turning the camera back on behind them.
    const startId = ++runIdRef.current

    // Some Android browsers leave the permission prompt pending without ever
    // resolving or rejecting it. Without a timeout the UI stays on "starting"
    // forever and the scanner looks jammed.
    const startTimer = window.setTimeout(() => {
      if (startId !== runIdRef.current) return
      runIdRef.current++
      streamRef.current?.getTracks().forEach((t) => t.stop())
      streamRef.current = null
      setStatus('error')
      setError(
        'The camera took too long to start. Check camera permission and try again.',
      )
    }, START_TIMEOUT_MS)

    try {
      // Rear camera is the only one pointed at the barcode.
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
        audio: false,
      })
      if (startId !== runIdRef.current) {
        window.clearTimeout(startTimer)
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      streamRef.current = stream

      const video = videoRef.current
      if (!video) {
        window.clearTimeout(startTimer)
        stop()
        return
      }
      video.srcObject = stream
      video.setAttribute('playsinline', 'true')
      video.muted = true
      await video.play()

      // stop() may have fired while the first frame was loading.
      if (startId !== runIdRef.current) {
        window.clearTimeout(startTimer)
        stream.getTracks().forEach((t) => t.stop())
        streamRef.current = null
        return
      }
      window.clearTimeout(startTimer)

      const track = stream.getVideoTracks()[0]

      // Torch support is reported inconsistently. Chrome/Edge declare a
      // `torch` capability in getCapabilities(), but iOS Safari and some
      // Android builds still honour the torch constraint without ever listing
      // it — so gating purely on `caps.torch` hides an otherwise working
      // flashlight on those phones. Instead: offer the button whenever the
      // track can take a constraint at all, and let toggleTorch() hide it
      // after a real attempt fails (see the .catch below).
      const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities & {
        torch?: boolean
      }
      setTorchAvailable(Boolean(caps.torch) || typeof track.applyConstraints === 'function')
      setStatus('scanning')

      let canvas: HTMLCanvasElement | null = null
      const runId = ++runIdRef.current
      const scheduleNext = () => {
        if (runId !== runIdRef.current) return
        window.setTimeout(() => {
          if (runId !== runIdRef.current) return
          rafRef.current = requestAnimationFrame(() => void loop())
        }, FRAME_INTERVAL_MS)
      }
      const loop = async () => {
        if (runId !== runIdRef.current) return
        if (!streamRef.current || video.readyState < 2) {
          rafRef.current = requestAnimationFrame(() => void loop())
          return
        }
        canvas ??= document.createElement('canvas')
        // Downscale large camera frames: 960px is plenty for a barcode and
        // cuts the WASM decode cost on low-end Android phones considerably.
        const vw = video.videoWidth || 640
        const vh = video.videoHeight || 480
        const scale = Math.min(1, MAX_DECODE_DIMENSION / Math.max(vw, vh))
        const targetW = Math.max(1, Math.round(vw * scale))
        const targetH = Math.max(1, Math.round(vh * scale))
        if (canvas.width !== targetW) canvas.width = targetW
        if (canvas.height !== targetH) canvas.height = targetH
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
          const hit = await decodeFrame(canvas, RETAIL_FORMATS)
          if (runId !== runIdRef.current) return
          if (hit?.code) {
            const now = Date.now()
            let candidate = candidateRef.current
            if (
              candidate?.code === hit.code &&
              now - candidate.at <= CONFIRM_WINDOW_MS
            ) {
              candidate.count += 1
              candidate.at = now
            } else {
              candidate = { code: hit.code, count: 1, at: now }
              candidateRef.current = candidate
            }

            if (candidate.count >= confirmFrames) {
              candidateRef.current = null
              const last = lastCodeRef.current
              const isRepeat =
                last?.code === hit.code && now - last.at < debounceMs
              if (!isRepeat) {
                lastCodeRef.current = { code: hit.code, at: now }
                onDetectedRef.current(hit.code)
              }
            }
          }
        }
        scheduleNext()
      }
      rafRef.current = requestAnimationFrame(() => void loop())
    } catch (err) {
      window.clearTimeout(startTimer)
      if (startId !== runIdRef.current) return
      const name = err instanceof DOMException ? err.name : ''
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        setStatus('denied')
        setError('Camera permission was refused. Enable it in your browser settings.')
      } else if (name === 'NotFoundError') {
        setStatus('unavailable')
        setError('No camera found on this device.')
      } else {
        setStatus('error')
        setError(err instanceof Error ? err.message : 'Could not start the camera.')
      }
    }
  }, [debounceMs, confirmFrames, stop])

  const toggleTorch = useCallback(() => {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track) return
    const next = !torchOn
    void track
      .applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] })
      .then(() => setTorchOn(next))
      .catch(() => setTorchAvailable(false))
  }, [torchOn])

  useEffect(() => stop, [stop])

  return {
    status,
    error,
    torchOn,
    torchAvailable,
    isSecure: isSecureContextOk(),
    isInstalled: isInstalled(),
    nativeApi: hasNativeDetector(),
    videoRef,
    start,
    stop,
    toggleTorch,
  }
}