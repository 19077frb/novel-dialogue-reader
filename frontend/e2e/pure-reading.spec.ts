import { createFakeProfile } from './profiles'
import { confirmChapterRoster } from './roster'
import { expect, test, type Page, type APIRequestContext } from '@playwright/test'

async function importStory(request: APIRequestContext, paragraphs = 100, secondParagraphs = 30) {
  const body = [
    '第一章 河岸',
    ...Array.from({ length: paragraphs }, (_, i) =>
      `阿禾在纸上写下第${i + 1}行。「明天一起去河边吧。」小林合上书，望向窗外。树影落在安静的石阶上，风轻轻翻过一页。`),
    '第二章 归途',
    ...Array.from({ length: secondParagraphs }, (_, i) => `小林收起纸笔。「我们回家吧。」阿禾记下归途第${i + 1}处景色，沿着小路慢慢向前。`),
    '第三章 灯火', '窗边亮起一盏灯。故事在这里结束。',
  ].join('\n\n')
  const imported = await request.post('/api/books/import', { multipart: { file: {
    name: '原创纯净阅读.txt', mimeType: 'text/plain', buffer: Buffer.from(body),
  } } })
  expect(imported.ok()).toBe(true)
  const { book_id: id } = (await imported.json()).data
  const chapters = (await (await request.get(`/api/books/${id}/chapters`)).json()).data
  expect(chapters).toHaveLength(3)
  return { id, chapters }
}

async function visiblePosition(page: Page) {
  return page.locator('.ndr-reader-content').evaluate(container => {
    const top = Math.max(0, container.getBoundingClientRect().top)
    const node = [...container.querySelectorAll<HTMLElement>('[data-node-id]')]
      .find(item => item.getBoundingClientRect().bottom > top + 1)
    if (!node) throw new Error('Missing visible paragraph')
    return { cp: node.dataset.startCp, offset: node.getBoundingClientRect().top - top }
  })
}

for (const layout of [
  { name: 'desktop', width: 1920, height: 1080, colorScheme: 'light' as const },
  { name: 'dark', width: 1440, height: 900, colorScheme: 'dark' as const },
  { name: 'phone', width: 390, height: 844, colorScheme: 'light' as const },
]) {
  test(`阅读模式布局、退出位置与连续跨章：${layout.name}`, async ({ page, request }, info) => {
    const { id, chapters } = await importStory(request)
    await page.setViewportSize(layout)
    await page.emulateMedia({ colorScheme: layout.colorScheme })
    await page.goto(`/books/${id}/read?chapterId=${chapters[0].id}`)
    const content = page.locator('.ndr-reader-content')
    const rendered = page.getByTestId('document-renderer')
    await expect(rendered).toBeVisible()
    const enter = page.getByRole('button', { name: '阅读模式', exact: true })
    const navigationToggle = page.getByRole('button', { name: '隐藏阅读导航', exact: true })
    const navigationBounds = (await navigationToggle.boundingBox())!
    const enterBounds = (await enter.boundingBox())!
    expect(enterBounds.x).toBeGreaterThanOrEqual(navigationBounds.x + navigationBounds.width)
    expect(Math.abs(enterBounds.y - navigationBounds.y)).toBeLessThanOrEqual(1)
    expect(await enter.evaluate(el => el.previousElementSibling?.textContent)).toBe('隐藏阅读导航')
    await rendered.evaluate(el => el.setAttribute('data-retained', 'yes'))
    await enter.click()
    await expect(page.getByRole('navigation', { name: '主导航' })).toBeHidden()
    await expect(page.getByRole('navigation', { name: '本书导航' })).toBeHidden()
    await expect(page.getByTestId('toggle-candidates')).toBeHidden()
    await expect(page.locator('.ndr-paragraph-bookmark')).toHaveCount(0)
    await expect(page.getByTestId('reader-text-left-handle')).toBeHidden()
    await rendered.getByTestId('ndr-node').nth(1).click()
    await expect(page.getByTestId('quote-detail-drawer')).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(1)
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1)
    const scrollBounds = (await content.boundingBox())!
    expect(scrollBounds.x).toBe(0)
    expect(scrollBounds.x + scrollBounds.width).toBe(layout.width)
    await expect(page.getByRole('button', { name: '退出阅读模式', exact: true })).toBeVisible()
    const beforeWheel = await content.evaluate(el => el.scrollTop)
    await page.mouse.move(12, layout.height / 2)
    await page.mouse.wheel(0, 120)
    await expect.poll(() => content.evaluate(el => el.scrollTop)).toBeGreaterThan(beforeWheel)
    const afterLeftWheel = await content.evaluate(el => el.scrollTop)
    await page.mouse.move(layout.width - 24, layout.height / 2)
    await page.mouse.wheel(0, 120)
    await expect.poll(() => content.evaluate(el => el.scrollTop)).toBeGreaterThan(afterLeftWheel)
    await content.evaluate(el => { el.scrollTop = 1350 })
    const position = await visiblePosition(page)
    await page.screenshot({ path: info.outputPath('pure-reading.png') })
    await page.keyboard.press('Escape')
    await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible()
    await expect(rendered).toHaveAttribute('data-retained', 'yes')
    await expect.poll(async () => (await visiblePosition(page)).cp).toBe(position.cp)
    if (layout.width > 900) {
      const before = await visiblePosition(page)
      await page.getByTestId('reader-focus-enter').click()
      await expect.poll(async () => (await visiblePosition(page)).cp).toBe(before.cp)
    } else {
      await page.getByTestId('reader-focus-enter').click()
    }
    const beforeAppend = await content.evaluate(el => {
      el.scrollTop = el.scrollHeight - el.clientHeight - 60
      return el.scrollTop
    })
    await expect(page.locator('.ndr-chapter-heading').filter({ hasText: '第二章 归途' })).toBeVisible()
    await expect(page.locator('.ndr-chapter-heading').first()).toHaveText('第一章 河岸')
    await expect.poll(() => content.evaluate(el => el.scrollTop)).toBeCloseTo(beforeAppend, 0)
    await page.waitForTimeout(850)
    const preloaded = (await (await request.get(`/api/books/${id}`)).json()).data
    expect(preloaded.read_position_cp).toBeLessThan(chapters[1].start_cp)
    await content.evaluate(el => { el.scrollTop = 0 })
    await expect(page.locator('.ndr-chapter-heading').first()).toBeInViewport()
    await content.evaluate(el => { el.scrollTop = el.scrollHeight })
    await content.hover()
    await page.mouse.wheel(0, 150)
    await expect(content).toContainText('故事在这里结束')
    await expect(content).toContainText('小林收起纸笔')
    await page.locator('.ndr-chapter-heading').filter({ hasText: '第二章 归途' }).evaluate(el => {
      const host = el.closest('.ndr-reader-content')!
      host.scrollTop += el.getBoundingClientRect().top - host.getBoundingClientRect().top
    })
    const visibleBeforeExit = await visiblePosition(page)
    await expect.poll(async () => {
      const book = (await (await request.get(`/api/books/${id}`)).json()).data
      return book.read_position_cp
    }).toBe(Number(visibleBeforeExit.cp))
    await page.getByTestId('reader-focus-exit').click()
    await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible()
    await expect(page.locator('.ndr-chapter-heading')).toHaveText('第二章 归途')
    await expect(page.getByTestId('document-renderer')).toContainText('小林收起纸笔')
  })
}

test('阅读模式先读取长章全部分页，失败后重试再续章', async ({ page, request }) => {
  const { id, chapters } = await importStory(request, 530)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`/books/${id}/read?chapterId=${chapters[0].id}`)
  await expect(page.getByTestId('document-renderer')).toBeVisible()
  await page.getByTestId('reader-focus-enter').click()
  let fail = true
  await page.route('**/api/books/*/content?**', async route => {
    if (new URL(route.request().url()).searchParams.get('cursor') && fail) {
      await route.fulfill({ status: 500, json: { error: { code: 'TEST_READ_ERROR', message: '测试正文读取失败' } } })
    } else await route.continue()
  })
  const content = page.locator('.ndr-reader-content')
  await content.evaluate(el => { el.scrollTop = el.scrollHeight })
  await content.hover()
  await page.mouse.wheel(0, 160)
  await expect(content).toContainText('正文读取失败')
  await expect(page.locator('.ndr-chapter-heading')).toHaveText('第一章 河岸')
  await expect(page.getByTestId('document-renderer').first()).toContainText('第1行')
  fail = false
  await content.getByRole('button', { name: '重新读取', exact: true }).click()
  await expect(page.getByTestId('document-renderer').first()).toContainText('第530行')
  await expect(page.locator('.ndr-chapter-heading').first()).toHaveText('第一章 河岸')
  await content.evaluate(el => { el.scrollTop = el.scrollHeight })
  await page.mouse.wheel(0, 160)
  await expect(page.locator('.ndr-chapter-heading').filter({ hasText: '第二章 归途' })).toBeVisible()
  await expect(content).toContainText('第1行')
  await expect(content).toContainText('第530行')
})

test('在追加长章的后续分页退出后恢复同一段落', async ({ page, request }) => {
  const { id } = await importStory(request, 3, 540)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`/books/${id}/read`)
  await expect(page.getByTestId('document-renderer')).toBeVisible()
  await page.getByTestId('reader-focus-enter').click()
  const appended = page.getByTestId('continuous-chapter').filter({ hasText: '第二章 归途' })
  await expect(appended).toContainText('归途第1处')
  const content = page.locator('.ndr-reader-content')
  await content.evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect(appended).toContainText('归途第540处')
  await appended.getByTestId('ndr-node').filter({ hasText: '归途第505处' }).evaluate(el => {
    const host = el.closest('.ndr-reader-content')!
    host.scrollTop += el.getBoundingClientRect().top - host.getBoundingClientRect().top + 8
  })
  const before = await visiblePosition(page)
  await page.getByTestId('reader-focus-exit').click()
  await expect(page.locator('.ndr-chapter-heading')).toHaveText('第二章 归途')
  await expect.poll(async () => (await visiblePosition(page)).cp).toBe(before.cp)
  await expect.poll(async () => Math.abs((await visiblePosition(page)).offset - before.offset)).toBeLessThanOrEqual(3)
  await expect(content).not.toHaveAttribute('data-layout-adjusting', 'true')
  await page.reload()
  await expect(page.locator('.ndr-chapter-heading')).toHaveText('第二章 归途')
  await expect.poll(async () => (await visiblePosition(page)).cp).toBe(before.cp)
})

test('另一页单章确认及并行窗口逐个提示，左边和顶部都避开正文', async ({ page, context, request }, info) => {
  const { id, chapters } = await importStory(request, 300)
  const preview = await context.newPage()
  const name = '分窗提示离线模型'
  await createFakeProfile(preview, name)
  await preview.goto(`/books/${id}/preview?chapterId=${chapters[0].id}`)
  await preview.getByTestId('preview-step-config').click()
  await preview.getByTestId('preview-profile').selectOption({ label: `${name} · fake-model` })
  await page.addInitScript(() => localStorage.setItem('ndr:reader-text-width:px:v1', '740'))
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`/books/${id}/read`)
  await page.getByTestId('reader-focus-enter').click()
  const content = page.getByTestId('reader-content')
  await content.evaluate(el => { el.scrollTop = 540 })
  const position = await visiblePosition(page)
  const notice = page.getByTestId('reader-task-notice')
  await confirmChapterRoster(preview)
  await expect(notice).toContainText(/第一章 河岸.*确认人物.*已完成/)
  expect(await visiblePosition(page)).toEqual(position)
  const bounds = (await notice.boundingBox())!
  const text = (await page.getByTestId('document-renderer').first().boundingBox())!
  expect(bounds.x + bounds.width).toBeLessThan(text.x)
  expect(bounds.y).toBeGreaterThan(56)
  await expect(notice).toHaveCSS('pointer-events', 'none')
  await expect(notice).toHaveCSS('animation-name', 'none')
  await page.screenshot({ path: info.outputPath('confirmation-dark.png') })
  await page.mouse.move(bounds.x + 8, bounds.y + 8)
  await page.mouse.wheel(0, 120)
  await expect.poll(() => content.evaluate(el => el.scrollTop)).toBeGreaterThan(540)

  await preview.getByTestId('preview-step-range').click()
  await preview.getByTestId('windows-clear').click()
  const choices = preview.getByTestId('window-picker').getByRole('checkbox')
  for (const index of [0, 2]) await choices.nth(index).check()
  await preview.getByTestId('preview-step-run').click()
  await preview.getByRole('button', { name: '展开预算与并发' }).click()
  await preview.getByTestId('preview-concurrency').fill('2')
  await preview.getByRole('button', { name: '收起预算与并发' }).click()
  await page.setViewportSize({ width: 320, height: 750 })
  await page.emulateMedia({ colorScheme: 'light' })
  await preview.getByTestId('preview-process').click()
  await expect(notice).toContainText(/单章.*第一章 河岸.*窗口 1\//)
  await expect(notice).toContainText(/窗口 3\/.*已完成/, { timeout: 20000 })
  const top = (await notice.boundingBox())!
  expect(top.y + top.height).toBeLessThan((await content.boundingBox())!.y)
  expect(top.x + top.width).toBeLessThan((await page.getByTestId('reader-focus-exit').boundingBox())!.x)
  await page.screenshot({ path: info.outputPath('window-phone.png') })
  await expect(notice).toHaveCount(0)
  const { data } = await (await request.get(`/api/jobs/recent?book_id=${id}`)).json()
  expect(data.filter((job: { kind: string }) => job.kind === 'INFERENCE')).toHaveLength(2)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('reader-focus-enter')).toBeVisible()
})
