import { revealProfile } from './profiles'
import { expect, test, type Page } from '@playwright/test'

test('导入自动修复后可检查章节与引号，章节修复排在前面', async ({ page }) => {
  await page.goto('/library')
  await page.getByTestId('import-file-input').setInputFiles({
    name: '自动修复检查.txt', mimeType: 'text/plain',
    buffer: Buffer.from('第十卷 序章\n\n序章\n“缺失闭合\n“下一句。”\n'),
  })
  await page.getByTestId('import-submit').click()
  await expect(page.getByTestId('import-result')).toContainText('章节修复 1 处，引号修复 1 处')
  await page.getByRole('link', { name: '检查预处理结果' }).click()
  await expect(page.getByTestId('chapter-repair-panel')).toBeVisible()
  await expect(page.getByTestId('chapter-repair-panel').locator('summary')).toHaveCount(1)
  const order = await page.locator('h3').allTextContents()
  expect(order[0]).toBe('章节名与边界修复')
  await page.getByRole('button', { name: '重新检查章节' }).click()
  await expect(page.getByText('第十卷 序章', { exact: true })).toBeVisible()
})

async function enableAutomatic(page: Page, name: string, lookAhead: number, concurrency: number) {
  await page.goto('/settings/models')
  await page.getByTestId('profile-name').fill(name)
  await page.getByTestId('profile-protocol').selectOption('fake-provider')
  await page.getByTestId('profile-base-url').fill('http://127.0.0.1:1')
  await page.getByTestId('profile-model').fill('fake-model')
  await page.getByTestId('profile-save').click()
  await revealProfile(page, name)
  await page.goto('/settings/general#automatic-settings')
  await page.getByLabel('阅读时自动处理章节（会调用模型）').check()
  await page.getByLabel('提前处理后续章节数').fill(String(lookAhead))
  await page.getByLabel('最大并发任务数', { exact: true }).fill(String(concurrency))
  await page.getByTestId('automatic-profile').selectOption({ label: `${name} · fake-model` })
  await page.getByRole('button', { name: '保存设置', exact: true }).click()
  await expect(page.getByText('阅读与处理设置已保存。', { exact: true })).toBeVisible()
  await page.goto('/library')
}

test('阅读自动处理当前章和后一章，跳过范围外章节且可以停止', async ({ page }) => {
  const name = '自动处理测试模型'
  await enableAutomatic(page, name, 1, 2)
  await page.getByTestId('import-file-input').setInputFiles({
    name: '自动处理范围.txt', mimeType: 'text/plain',
    buffer: Buffer.from('第一章 开始\n「你好。」\n第二章 继续\n「再见。」\n第三章 范围外\n「不用处理。」\n'),
  })
  await page.getByTestId('import-submit').click()
  await expect(page.getByTestId('import-result')).toBeVisible()
  await page.getByTestId('book-card').filter({ hasText: '自动处理范围' }).getByRole('link', { name: '开始阅读' }).click()
  await expect(page.getByTestId('automatic-processing')).toBeVisible()
  const bookId = page.url().match(/books\/([^/]+)/)?.[1]
  await expect.poll(async () => {
    const response = await page.request.get(`/api/books/${bookId}/chapters`)
    const { data } = await response.json()
    return data.map((chapter: { dialogue_processed: boolean }) => chapter.dialogue_processed)
  }, { timeout: 30000 }).toEqual([true, true, false])
  await expect(page.getByTestId('automatic-processing').getByTestId('operation-timer')).toBeVisible()
  await page.getByRole('button', { name: '停止自动处理' }).click()
  await expect(page.getByTestId('automatic-processing')).toHaveCount(0)
  await page.goto('/settings/general#automatic-settings')
  await expect(page.getByLabel('阅读时自动处理章节（会调用模型）')).not.toBeChecked()
})

test('切换阅读章节时利用空闲并发追加处理，不等待旧章节的对白窗口结束', async ({ page }) => {
  const name = '持续队列离线模型'
  await enableAutomatic(page, name, 0, 3)
  await page.getByTestId('import-file-input').setInputFiles({ name: '持续补充队列.txt', mimeType: 'text/plain',
    buffer: Buffer.from('第一章 等待\n「我先等一会儿。」\n第二章 追加\n「我可以先处理。」\n第三章 不处理\n「范围之外。」\n') })
  await page.getByTestId('import-submit').click()
  await expect(page.getByTestId('import-result')).toBeVisible()
  let held = false
  let release!: () => void
  let submissions = 0
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/jobs', async route => {
    if (route.request().method() === 'POST') {
      submissions++
      if (submissions === 1) { held = true; await gate }
    }
    await route.continue()
  })
  try {
    await page.getByTestId('book-card').filter({ hasText: '持续补充队列' }).getByRole('link', { name: '开始阅读' }).click()
    const bookId = page.url().match(/books\/([^/]+)/)![1]
    await expect.poll(() => held).toBe(true)
    await page.locator('.ndr-chapter').filter({ hasText: '第二章' }).click()
    await expect.poll(async () => {
      const { data } = await (await page.request.get(`/api/books/${bookId}/chapters`)).json()
      return data.map((chapter: { dialogue_processed: boolean }) => chapter.dialogue_processed)
    }, { timeout: 30000 }).toEqual([false, true, false])
    expect(submissions).toBe(2)
    release()
    await expect.poll(async () => {
      const { data } = await (await page.request.get(`/api/books/${bookId}/chapters`)).json()
      return data.map((chapter: { dialogue_processed: boolean }) => chapter.dialogue_processed)
    }, { timeout: 30000 }).toEqual([true, true, false])
    expect(submissions).toBe(2)
    await page.getByRole('button', { name: '停止自动处理' }).click()
  } finally { release() }
})

async function openInterruptedBook(page: Page, name: string) {
  await page.getByTestId('import-file-input').setInputFiles({ name: `${name}.txt`, mimeType: 'text/plain',
    buffer: Buffer.from(`第一章 ${name}\n「有留言吗？」\n第二章 回复\n「有一封信。」\n`) })
  await page.getByTestId('import-submit').click()
  await expect(page.getByTestId('import-result')).toBeVisible()
  await page.getByTestId('book-card').filter({ hasText: name }).getByRole('link', { name: '开始阅读' }).click()
  await expect(page.getByTestId('automatic-processing')).toBeVisible()
  return page.url().match(/books\/([^/]+)/)![1]
}

test('在最后一次空闲检查期间停止，迟到的响应和重开页面均不会启动任务', async ({ page }) => {
  await enableAutomatic(page, '自动停止离线模型', 1, 1)
  let checks = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/books/*/processing-status', async route => {
    if (++checks === 2) await gate
    await route.continue()
  })
  try {
    const bookId = await openInterruptedBook(page, '估算期间停止')
    await expect.poll(() => checks).toBe(2)
    await page.getByRole('button', { name: '停止自动处理' }).click()
    await expect(page.getByTestId('automatic-processing')).toHaveCount(0)
    const response = page.waitForResponse(`**/api/books/${bookId}/processing-status`)
    release()
    await response
    await page.waitForLoadState('networkidle')
    await page.reload()
    await expect(page.locator('.ndr-chapter').first()).toBeVisible()
    await expect(page.getByTestId('automatic-processing')).toHaveCount(0)
    const recent = await page.request.get(`/api/jobs/recent?book_id=${bookId}`)
    expect((await recent.json()).data).toEqual([expect.objectContaining({ kind: 'IMPORT', calls: 0 })])
  } finally { release() }
})

test('后端接收对白后、浏览器收到编号前关闭页面，重开时复用原任务并补齐后续章节', async ({ page, context }) => {
  await enableAutomatic(page, '重开续处理离线模型', 1, 1)
  let accepted = ''
  const keys: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await context.route('**/api/jobs', async route => {
    if (route.request().method() !== 'POST') return route.continue()
    keys.push(route.request().postDataJSON().idempotency_key)
    if (keys.length > 1) return route.continue()
    const response = await route.fetch()
    accepted = (await response.json()).data.id
    await gate
    if (!page.isClosed()) await route.fulfill({ response })
  })
  try {
    const bookId = await openInterruptedBook(page, '关闭后续读')
    const url = page.url()
    await expect.poll(() => accepted, { timeout: 20000 }).not.toBe('')
    const reopened = await context.newPage()
    await page.close()
    release()
    await reopened.goto(url)
    await expect.poll(async () => {
      const { data } = await (await reopened.request.get(`/api/books/${bookId}/chapters`)).json()
      return data.map((chapter: { dialogue_processed: boolean }) => chapter.dialogue_processed)
    }, { timeout: 30000 }).toEqual([true, true])
    const { data } = await (await reopened.request.get(`/api/jobs/recent?book_id=${bookId}`)).json()
    expect(data.filter((job: { kind: string }) => job.kind === 'INFERENCE')).toHaveLength(2)
    expect(data).toContainEqual(expect.objectContaining({ id: accepted, state: 'COMPLETED' }))
    expect(keys).toHaveLength(2)
    expect(new Set(keys).size).toBe(2)
  } finally { release() }
})

test('另一标签页可停止自动范围，再仅补做未发送的章节', async ({ page, context }) => {
  await enableAutomatic(page, '双页暂停离线模型', 1, 1)
  let held = false
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/jobs', async route => {
    const response = await route.fetch()
    held = true
    await gate
    await route.fulfill({ response })
  })
  try {
    const bookId = await openInterruptedBook(page, '另一页停止')
    await expect.poll(() => held, { timeout: 20000 }).toBe(true)
    const queue = await context.newPage()
    await queue.goto('/tasks')
    const range = queue.locator('.ndr-task-queue-range').filter({ hasText: '自动提前处理' })
    await range.getByRole('button', { name: '停止范围' }).click()
    release()
    await queue.getByLabel('显示已结束任务').check()
    await expect(range.locator('.ndr-task-state').first()).toHaveText('已停止', { timeout: 15000 })
    const status = async () => {
      const { data } = await (await queue.request.get(`/api/books/${bookId}/chapters`)).json()
      return data.map((chapter: { dialogue_processed: boolean }) => chapter.dialogue_processed)
    }
    expect(await status()).toEqual([true, false])
    await range.getByRole('button', { name: '展开范围内任务' }).click()
    await range.getByRole('button', { name: /补做本章未完成任务/ }).first().click()
    await expect.poll(status, { timeout: 20000 }).toEqual([true, true])
    const { data } = await (await queue.request.get(`/api/jobs/recent?book_id=${bookId}`)).json()
    for (const kind of ['INFERENCE', 'CHARACTER_ROSTER']) {
      expect(data.filter((job: { kind: string }) => job.kind === kind)).toHaveLength(2)
    }
  } finally { release() }
})
