import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'

async function importStory(request: APIRequestContext, title: string) {
  const text = ['第一章 河边', ...Array.from({ length: 130 }, (_, i) =>
    `河边第${i + 1}段。阿禾沿着石阶慢慢走，把今天看到的景色写在纸上。小林停在桥边，听着风吹过树梢。「明天还来这里吧。」她合上手中的本子。`),
  '第二章 山路', ...Array.from({ length: 130 }, (_, i) =>
    `山路第${i + 1}段。小林背起行囊，沿着山路走向远处。阿禾在路旁找到一片完整的叶子，把它夹在书页中。「这就是今天的纪念。」晨光落在安静的小路上。`)].join('\n\n')
  const imported = await request.post('/api/books/import', { multipart: { file: {
    name: `${title}.txt`, mimeType: 'text/plain', buffer: Buffer.from(text),
  } } })
  expect(imported.ok()).toBe(true)
  const { book_id: bookId, book_version_id: versionId } = (await imported.json()).data
  const chapters = (await (await request.get(`/api/books/${bookId}/chapters`)).json()).data as { id: string; start_cp: number }[]
  expect(chapters).toHaveLength(2)
  return { bookId: bookId as string, versionId: versionId as string, chapters }
}

// Navigation must not implicitly scroll its source into view: that would mask
// both missing pathname resets and unwanted hash/search resets.
async function activate(locator: Locator) {
  await locator.evaluate(element => (element as HTMLElement).click())
}

async function expectEntryTop(page: Page) {
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0)
  // Allow content queries and the deferred reader restore to finish as well.
  await page.waitForTimeout(750)
  expect(await page.evaluate(() => scrollY)).toBe(0)
}

async function scrollOuter(page: Page, position = 450) {
  await page.evaluate(y => window.scrollTo(0, y), position)
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(position)
}

async function keepDocumentTall(page: Page) {
  // Short category/step panels would otherwise clamp scrollY when replaced,
  // independently of the application's navigation policy.
  await page.addStyleTag({ content: 'body { min-height: 5000px !important; }' })
}

test('书架开始阅读从页头进入，桌面续读仅恢复正文容器并允许继续滚动', async ({ page, request }) => {
  const { bookId } = await importStory(request, '原创页面进入桌面回归')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/library')
  const start = page.getByTestId('book-card').filter({ has: page.locator(`a[href="/books/${bookId}/read"]`) })
    .getByRole('link', { name: '开始阅读' })
  await start.click()
  const content = page.getByTestId('reader-content')
  await expect(page.getByTestId('document-renderer')).toBeVisible()
  await expectEntryTop(page)
  await expect(page.locator('.ndr-page-header')).toBeInViewport()
  // Use a real wheel event, without hovering a locator that scrolls the page.
  const bounds = (await content.boundingBox())!
  await page.mouse.move(bounds.x + bounds.width / 2, Math.min(bounds.y + 120, 800))
  await page.mouse.wheel(0, 250)
  await expect.poll(() => content.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
  await content.evaluate(container => {
    const paragraph = container.querySelectorAll<HTMLElement>('[data-node-id]')[65]
    if (!paragraph) throw new Error('Missing deep paragraph in original fixture')
    container.scrollTop += paragraph.getBoundingClientRect().top - container.getBoundingClientRect().top
  })
  const savedCp = await content.evaluate(container => {
    const top = container.getBoundingClientRect().top
    const paragraph = [...container.querySelectorAll<HTMLElement>('[data-node-id]')]
      .find(element => element.getBoundingClientRect().bottom > top)
    return Number(paragraph?.dataset.startCp)
  })
  expect(savedCp).toBeGreaterThan(2000)
  await expect.poll(async () => (await (await request.get(`/api/books/${bookId}`)).json()).data.read_position_cp).toBe(savedCp)
  await activate(page.getByRole('navigation', { name: '本书导航' }).getByRole('link', { name: '返回书架' }))
  await expect(page).toHaveURL(/\/library$/)
  await activate(start)
  await expect(page.getByTestId('document-renderer')).toBeVisible()
  await expect.poll(() => content.evaluate(element => element.scrollTop)).toBeGreaterThan(1000)
  await expectEntryTop(page)
  await expect(page.locator(`[data-start-cp="${savedCp}"]`).first()).toBeInViewport()
  await keepDocumentTall(page)
  await page.mouse.move(5, 500)
  await page.mouse.wheel(0, 180)
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0)
})

test('手机自动续读保留页头并选择已读章节，显式位置仍跳转正文', async ({ page, request }) => {
  const { bookId, versionId, chapters } = await importStory(request, '原创页面进入手机回归')
  const cp = chapters[1].start_cp + 2000
  const saved = await request.put(`/api/books/${bookId}/reading-progress`, { data: {
    book_version_id: versionId, read_position_cp: cp, reading_mode: 'initial',
  } })
  expect(saved.ok()).toBe(true)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/library')
  await activate(page.locator(`a[href="/books/${bookId}/read"]`))
  await expect(page.locator('.ndr-chapter-heading')).toHaveText('第二章 山路')
  await expect(page.getByTestId('document-renderer')).toContainText('山路第1段')
  await expectEntryTop(page)
  await expect(page.locator('.ndr-page-header')).toBeInViewport()
  const targetCp = await page.getByTestId('reader-content').locator('[data-node-id]').nth(65)
    .getAttribute('data-start-cp')
  expect(Number(targetCp)).toBeGreaterThan(cp)
  // A bookmark-style explicit address takes precedence over automatic entry.
  await page.goto(`/books/${bookId}/read?chapterId=${chapters[1].id}&positionCp=${targetCp}`)
  const target = page.locator(`[data-start-cp="${targetCp}"]`).first()
  await expect(target).toBeInViewport()
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(1000)
})

test('跨页面及浏览器历史返回均回到页头', async ({ page, request }) => {
  const { bookId } = await importStory(request, '原创跨页面滚动回归')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`/books/${bookId}/read`)
  await expect(page.getByTestId('document-renderer')).toBeVisible()
  await keepDocumentTall(page)
  await scrollOuter(page)
  await activate(page.getByRole('navigation', { name: '本书导航' }).getByRole('link', { name: '预览与处理' }))
  await expect(page).toHaveURL(/\/preview(?:\?|$)/)
  await expectEntryTop(page)
  await scrollOuter(page, 550)
  await activate(page.getByRole('navigation', { name: '本书导航' }).getByRole('link', { name: '全书人物' }))
  await expect(page).toHaveURL(/\/characters(?:\?|$)/)
  await expectEntryTop(page)
  await scrollOuter(page, 650)
  await page.goBack()
  await expect(page).toHaveURL(/\/preview(?:\?|$)/)
  await expectEntryTop(page)
  await scrollOuter(page)
  await page.goBack()
  await expect(page).toHaveURL(/\/read$/)
  await expectEntryTop(page)
})

test('同页设置分类、处理步骤与查询参数切换保留外层滚动位置', async ({ page, request }) => {
  const { bookId } = await importStory(request, '原创同页滚动回归')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/settings/general')
  await keepDocumentTall(page)
  await scrollOuter(page)
  await activate(page.getByRole('navigation', { name: '通用设置分区' }).getByRole('link', { name: '人物资料', exact: true }))
  await expect(page).toHaveURL(/#character-settings$/)
  await page.waitForTimeout(300)
  expect(await page.evaluate(() => scrollY)).toBe(450)
  await page.goto(`/books/${bookId}/preview`)
  await keepDocumentTall(page)
  await scrollOuter(page)
  await activate(page.getByTestId('preview-step-range'))
  await expect(page.getByTestId('preview-step-range')).toHaveAttribute('aria-current', 'step')
  await page.waitForTimeout(300)
  expect(await page.evaluate(() => scrollY)).toBe(450)
  await activate(page.getByTestId('preview-step-config'))
  await expect(page.getByTestId('preview-step-config')).toHaveAttribute('aria-current', 'step')
  await activate(page.getByTestId('processing-mode-batch'))
  await expect(page).toHaveURL(/processingMode=batch#processing-configuration$/)
  await page.waitForTimeout(300)
  expect(await page.evaluate(() => scrollY)).toBe(450)
  // Keep the same hash while removing only the search parameter.
  await activate(page.getByTestId('processing-mode-single'))
  await expect(page).toHaveURL(/\/preview#processing-configuration$/)
  await page.waitForTimeout(300)
  expect(await page.evaluate(() => scrollY)).toBe(450)
})
