import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** Keep the same text node at the same viewport offset while the surrounding UI changes. */
export function usePureReadingMode(containerRef: RefObject<HTMLElement>) {
  const [pureReading, setPureReading] = useState(false)
  const anchor = useRef<{ node: HTMLElement; offset: number; cp: string | undefined } | null>(null)
  const frame = useRef<number | null>(null)
  const observerRef = useRef<MutationObserver | null>(null)
  const focusRequested = useRef(false)
  const cancelRestore = useCallback(() => {
    anchor.current = null
    observerRef.current?.disconnect()
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = null
    if (containerRef.current) delete containerRef.current.dataset.layoutAdjusting
  }, [containerRef])
  const changeMode = useCallback((next: boolean) => {
    focusRequested.current = true
    cancelRestore()
    const container = containerRef.current
    if (container) {
      const top = Math.max(0, container.getBoundingClientRect().top)
      const node = Array.from(container.querySelectorAll<HTMLElement>('[data-node-id]'))
        .find(item => item.getBoundingClientRect().bottom > top)
      anchor.current = node ? { node, offset: node.getBoundingClientRect().top - top, cp: node.dataset.startCp } : null
      container.dataset.layoutAdjusting = 'true'
    }
    setPureReading(next)
  }, [containerRef, cancelRestore])
  useLayoutEffect(() => {
    const restore = () => {
      const container = containerRef.current
      const saved = anchor.current
      if (!container || !saved) return false
      const node = saved.node.isConnected ? saved.node : Array.from(container.querySelectorAll<HTMLElement>('[data-node-id]'))
        .find(item => item.dataset.startCp === saved.cp)
      if (!node) return false
      const delta = node.getBoundingClientRect().top - Math.max(0, container.getBoundingClientRect().top) - saved.offset
      if (['auto', 'scroll'].includes(getComputedStyle(container).overflowY)) container.scrollTop += delta
      else window.scrollBy(0, delta)
      return true
    }
    const finish = () => {
      anchor.current = null
      if (containerRef.current) {
        delete containerRef.current.dataset.layoutAdjusting
        containerRef.current.dispatchEvent(new Event('reader-layout-ready'))
      }
      if (focusRequested.current) {
        focusRequested.current = false
        document.querySelector<HTMLButtonElement>(pureReading ? '[data-testid="reader-focus-exit"]' : '[data-testid="reader-focus-enter"]')?.focus({ preventScroll: true })
      }
    }
    if (!anchor.current) { finish(); return }
    // Exiting from an appended chapter may need several asynchronous content pages.
    // Keep its text position until that same paragraph is mounted in the normal reader.
    const scheduleRestore = () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      frame.current = requestAnimationFrame(() => {
        restore()
        frame.current = requestAnimationFrame(() => {
          if (restore()) { observer.disconnect(); finish() }
          frame.current = null
        })
      })
    }
    const observer = new MutationObserver(() => {
      if (restore()) scheduleRestore()
    })
    observerRef.current = observer
    if (containerRef.current) observer.observe(containerRef.current, { childList: true, subtree: true })
    restore()
    scheduleRestore()
    return () => { observer.disconnect(); if (frame.current !== null) cancelAnimationFrame(frame.current) }
  }, [pureReading, containerRef])

  return { pureReading, changeMode, cancelRestore }
}
