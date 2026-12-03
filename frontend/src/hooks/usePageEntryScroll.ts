import { useLayoutEffect, useRef } from 'react'
import { useLocation } from 'react-router-dom'

/** Page navigation starts at the header; tabs and in-page targets own their positioning. */
export function usePageEntryScroll() {
  const { pathname } = useLocation()
  const enteredPath = useRef<string | null>(null)
  useLayoutEffect(() => {
    const previous = window.history.scrollRestoration
    window.history.scrollRestoration = 'manual'
    return () => { window.history.scrollRestoration = previous }
  }, [])
  useLayoutEffect(() => {
    if (enteredPath.current === pathname) return
    enteredPath.current = pathname
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' })
  }, [pathname])
}
