import { expect, test } from '@playwright/test'

import { fixture, importFile, openBook } from './books'

test('多选文件预排卷号，合卷首次展开书签且保留封面和阅读入口', async ({ page }, info) => {
  await page.goto('/library')
  await page.getByTestId('import-file-input').setInputFiles([
    { name: '潮汐 第10卷.txt', mimeType: 'text/plain', buffer: Buffer.from('第一章 秋末\n「回来了。」') },
    { name: '潮汐 第2卷.txt', mimeType: 'text/plain', buffer: Buffer.from('第一章 初秋\n「出发吧。」') },
  ])
  const dialog = page.getByRole('dialog', { name: '合并分卷' })
  await expect(dialog.getByLabel('第 1 卷卷名')).toHaveValue('潮汐 第2卷')
  await dialog.getByLabel('添加本地分卷').setInputFiles(fixture('illustrated.epub'))
  for (const index of [3, 2]) await dialog.getByRole('button', { name: `上移第 ${index} 卷` }).click()
  await dialog.getByLabel('第 1 卷卷名').fill('序卷')
  await dialog.getByLabel('合卷书名').fill('潮汐合卷')
  for (const [width, colorScheme] of [[1440, 'light'], [820, 'dark'], [390, 'light'], [320, 'dark']] as const) {
    await page.emulateMedia({ colorScheme })
    await page.setViewportSize({ width, height: 820 })
    await expect.poll(() => dialog.evaluate(element =>
      Math.max(...Array.from(element.querySelectorAll('fieldset,section,footer')).map(el => el.scrollWidth - el.clientWidth)),
    )).toBeLessThanOrEqual(1)
    await page.screenshot({ path: info.outputPath(`merge-files-${width}.png`) })
  }
  await page.setViewportSize({ width: 1280, height: 850 })
  await dialog.getByRole('button', { name: '创建合卷' }).click()
  await expect(dialog).toContainText('3 卷 · 5 章')
  await dialog.getByRole('link', { name: '选择续读位置' }).click()
  await expect(page.getByRole('tab', { name: '书签' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('document-renderer').getByRole('img', { name: '封面' })).toBeVisible()
  const marks = page.getByTestId('bookmark-card')
  await expect(marks).toHaveCount(3)
  await expect(marks.nth(1)).toContainText('第2卷')
  await page.screenshot({ path: info.outputPath('merge-bookmarks.png') })
  await marks.nth(1).getByRole('link', { name: '跳转阅读' }).click()
  await expect(page.getByTestId('document-renderer')).toContainText('出发吧')
  await page.getByRole('tab', { name: '目录' }).click()
  await expect(page.getByRole('navigation', { name: '章节导航' })).toContainText('序卷')
  await page.screenshot({ path: info.outputPath('merge-toc.png') })

  // The reader is in the second volume. The background work belongs to the third.
  const bookId = new URL(page.url()).pathname.split('/')[2]
  const chapters = (await (await page.request.get(`/api/books/${bookId}/chapters`)).json()).data
  const target = chapters.at(-1)
  await page.route('**/api/jobs/queue?*', route => route.fulfill({ json: { data: { items: [{
    id: 'roster-in-last-volume', kind: 'CHARACTER_ROSTER', state: 'RUNNING',
    book_id: bookId, chapter_id: target.id, chapter_title: target.title,
  }] } } }))
  await page.getByTestId('reader-focus-enter').click()
  const notice = page.getByTestId('reader-task-notice')
  await expect(notice).toContainText('卷序3 · 第一章 秋末')
  await expect(notice).toContainText('人物识别 · 开始处理')
  await expect(notice).toHaveCSS('opacity', '1')
  await page.screenshot({ path: info.outputPath('merge-task.png') })
})

test('书架跨书保留同位置插页进度，合卷首次重开隐藏导航并跳到指定书签', async ({ page }, info) => {
  await importFile(page, 'illustrated.epub', 'EPUB')
  await openBook(page, '沿海列车 · 第一卷')
  // The same fixture can already have progress from another spec in the run's shared shelf.
  const save = page.waitForResponse(resp => resp.url().endsWith('/reading-progress') && resp.ok())
  await page.getByRole('navigation', { name: '章节导航' }).getByRole('button', { name: /^插页/ }).click()
  await save
  await expect(page.getByTestId('document-renderer').getByRole('img', { name: '插页' })).toBeVisible()
  await page.getByRole('button', { name: '隐藏阅读导航' }).click()
  await page.getByRole('link', { name: '返回书架' }).click()
  await page.getByTestId('import-file-input').setInputFiles({
    name: '起点.txt', mimeType: 'text/plain', buffer: Buffer.from('第一章 灯塔\n「那是灯塔。」'),
  })
  await page.getByTestId('import-submit').click()
  await expect(page.getByTestId('import-result')).toContainText('导入完成')
  await page.getByRole('button', { name: '合并分卷' }).click()
  const dialog = page.getByRole('dialog', { name: '合并分卷' })
  for (const name of ['起点', '沿海列车']) {
    const search = dialog.getByLabel('筛选已加载的书')
    if (await search.isVisible()) await search.fill(name)
    await dialog.getByRole('checkbox', { name: new RegExp(name) }).check()
  }
  await dialog.getByLabel('合卷书名').fill('沿海拾遗')
  await page.screenshot({ path: info.outputPath('merge-shelf.png') })
  await dialog.getByRole('button', { name: '创建合卷' }).click()
  await expect(dialog).toContainText('保留了 1 处阅读进度')
  await dialog.getByRole('button', { name: '关闭' }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await openBook(page, '沿海拾遗')
  await expect(page.getByRole('tab', { name: '书签' })).toHaveAttribute('aria-selected', 'true')
  const mark = page.getByTestId('bookmark-card').filter({ hasText: '上次读到' })
  await expect(mark).toContainText('插页')
  await expect(mark).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath('merge-bookmarks-mobile.png') })
  const saved = page.waitForResponse(resp => resp.url().endsWith('/reading-progress') && resp.ok())
  await mark.getByRole('link', { name: '跳转阅读' }).click()
  await saved
  await expect(page.getByTestId('document-renderer').getByRole('img', { name: '插页' })).toBeVisible()
  await page.goto('/library')
  await openBook(page, '沿海拾遗')
  await expect(page.getByTestId('document-renderer').getByRole('img', { name: '插页' })).toBeVisible()
  await expect(page.getByRole('tab', { name: '目录' })).toHaveAttribute('aria-selected', 'true')
})
