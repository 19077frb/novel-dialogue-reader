import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode, useEffect, useRef } from 'react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { usePageEntryScroll } from '../src/hooks/usePageEntryScroll'

function Navigation() {
  usePageEntryScroll()
  const navigate = useNavigate()
  const location = useLocation()
  return <>
    <output>{location.pathname}{location.search}{location.hash}</output>
    <button onClick={() => navigate('/books/b1/read')}>阅读</button>
    <button onClick={() => navigate('?chapterId=c2#paragraph')}>章内定位</button>
    <button onClick={() => navigate(-1)}>后退</button>
    <button onClick={() => navigate(1)}>前进</button>
  </>
}

it('StrictMode重放不会用父层回顶覆盖子页面的一次性显式定位', () => {
  const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  function ExplicitTarget() {
    const located = useRef(false)
    useEffect(() => {
      if (located.current) return
      located.current = true
      window.scrollTo({ top: 600, behavior: 'instant' })
    }, [])
    return null
  }
  function Page() {
    usePageEntryScroll()
    return <ExplicitTarget />
  }
  const view = render(<StrictMode><MemoryRouter initialEntries={['/tasks?jobId=target']}><Page /></MemoryRouter></StrictMode>)
  try {
    expect(scroll.mock.calls).toEqual([
      [{ top: 0, left: 0, behavior: 'instant' }],
      [{ top: 600, behavior: 'instant' }],
    ])
  } finally {
    view.unmount()
    scroll.mockRestore()
  }
})

it('首次进入、跨页和历史前进后退同步回顶，同页参数与锚点交给页面处理', async () => {
  const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  const previous = window.history.scrollRestoration
  window.history.scrollRestoration = 'auto'
  const view = render(<MemoryRouter initialEntries={['/books']}><Navigation /></MemoryRouter>)
  try {
    expect(scroll).toHaveBeenCalledTimes(1)
    expect(scroll).toHaveBeenLastCalledWith({ top: 0, left: 0, behavior: 'instant' })
    expect(window.history.scrollRestoration).toBe('manual')
    await userEvent.click(screen.getByRole('button', { name: '阅读' }))
    expect(scroll).toHaveBeenCalledTimes(2)
    await userEvent.click(screen.getByRole('button', { name: '章内定位' }))
    expect(screen.getByRole('status')).toHaveTextContent('/books/b1/read?chapterId=c2#paragraph')
    expect(scroll).toHaveBeenCalledTimes(2)
    await userEvent.click(screen.getByRole('button', { name: '后退' }))
    expect(scroll).toHaveBeenCalledTimes(2)
    await userEvent.click(screen.getByRole('button', { name: '后退' }))
    expect(scroll).toHaveBeenCalledTimes(3)
    await userEvent.click(screen.getByRole('button', { name: '前进' }))
    expect(scroll).toHaveBeenCalledTimes(4)
    view.unmount()
    expect(window.history.scrollRestoration).toBe('auto')
  } finally {
    view.unmount()
    scroll.mockRestore()
    window.history.scrollRestoration = previous
  }
})
