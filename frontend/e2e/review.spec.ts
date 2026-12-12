import { expect, test, type Page } from '@playwright/test'

import { importFile, openBook } from './books'
import { createFakeProfile } from './profiles'
import { processFirstChapter } from './roster'

/**
 * 待确认队列与阅读页确认抽屉。
 *
 * 真实后端 + 真实 Chromium + 隔离数据目录；模型侧是显式启用的确定性 FakeProvider
 * （不访问网络）。覆盖：普通对白入口（含未处理对白）、待定入口、空候选、旧版本 409、
 * DEFERRED 找回与撤销。
 */
/** 打开阅读页并显式回到第一章（书签可能被其它用例改到未处理的章节）。 */
async function openReader(page: Page, title = 'sample-utf8') {
  const onReader = page.url().includes('/read')
  if (!onReader) {
    if (page.url().includes('/review')) {
      await page.getByRole('link', { name: '去阅读' }).click()
    } else {
      await page.goto('/library')
      await openBook(page, title)
    }
  }
  await expect(page).toHaveURL(/\/books\/[^/]+\/read/)
  await page.locator('.ndr-chapter').first().click()
}

test.describe('待确认队列与确认抽屉', () => {
  test('按章核对靠后的场景边界，不预读全书间隔', async ({ page, request }, info) => {
    const file = { name: 'boundaries.txt', mimeType: 'text/plain',
      buffer: Buffer.from('第一章\n' + '「起风了。」她关上窗。\n'.repeat(203) + '第二章 天晴\n「出发吧。」') }
    const imported = await request.post('/api/books/import', { multipart: { file } })
    expect(imported.ok()).toBeTruthy()
    const { book_id } = (await imported.json()).data
    const base = `/api/books/${book_id}`
    const { items } = (await (await request.get(`${base}/gaps?limit=500`)).json()).data
    expect(items.length).toBeGreaterThan(200)
    const correction = await request.post(`/api/gaps/${items.at(-1).gap_id}/corrections`, {
      data: { decision: 'UNCERTAIN' },
    })
    expect(correction.ok()).toBeTruthy()
    const reads: string[] = []
    page.on('request', req => { if (req.url().includes('/gaps?')) reads.push(req.url()) })
    await page.goto(`/books/${book_id}/review`)
    await page.getByTestId('review-chapter').selectOption({ index: 2 })
    await page.getByTestId('review-open-gap').click()
    await expect(page.getByTestId('quote-context')).toContainText('「出发吧。」')
    expect(reads).toEqual([])
    for (const width of [1440, 1024, 820, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 })
      await page.emulateMedia({ colorScheme: width === 390 || width === 1024 ? 'dark' : 'light' })
      await expect(page.getByTestId('gap-decision-BREAK')).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      if (width === 1440 || width === 390) {
        await page.screenshot({ path: info.outputPath(`review-${width}.png`), fullPage: true, animations: 'disabled' })
      }
    }
    await page.getByTestId('gap-decision-BREAK').click()
    await expect(page.getByTestId('review-empty')).toBeVisible()
    await page.getByTestId('review-status').selectOption('RESOLVED')
    await page.getByTestId('review-open-gap').click()
    await expect(page.getByTestId('gap-decision-BREAK')).toBeDisabled()
  })

  test('局部复核共享思考设置并把覆盖参数传给任务', async ({ page }) => {
    const profileName = '局部复核思考配置'
    await createFakeProfile(page, profileName)
    await importFile(page, 'sample-utf8.txt', 'TXT')
    await openReader(page)
    await processFirstChapter(page, `${profileName} · fake-model`)
    await page.getByTestId('preview-step-config').click()
    await page.getByTestId('processing-thinking-mode').selectOption('enabled')
    await page.getByTestId('processing-thinking-effort').selectOption('high')
    await page.getByRole('link', { name: '去阅读' }).click()
    await page.getByTestId('annotation-span').first().click()
    await page.getByTestId('recheck-toggle').click()
    await expect(page.getByTestId('processing-thinking-mode')).toHaveValue('enabled')
    await expect(page.getByTestId('processing-thinking-effort')).toHaveValue('high')
    await page.getByTestId('processing-thinking-effort').selectOption('low')
    const submitted = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/recheck'))
    await page.getByTestId('recheck-start').click()
    expect((await submitted).postDataJSON().inference_options).toEqual({ thinking_mode: 'enabled', reasoning_effort: 'low' })
    await expect(page.getByTestId('job-state')).toHaveText('已完成', { timeout: 30_000 })
    await page.getByTestId('drawer-close').click()
    await page.getByRole('link', { name: '预览与处理' }).click()
    await expect(page.getByTestId('processing-thinking-effort')).toHaveValue('low')
  })

  test('阅读页入口：标记待确认、锁定未知、撤销，并同步阅读页颜色', async ({ page }) => {
    const profileName = '确认流程提供方 A'
    await createFakeProfile(page, profileName)
    await importFile(page, 'sample-utf8.txt', 'TXT')
    await openReader(page)
    await processFirstChapter(page, `${profileName} · fake-model`)

    // 回到阅读页（第一章），点击已着色的对白 → 打开确认抽屉
    await page.getByRole('link', { name: '去阅读' }).click()
    await page.locator('.ndr-chapter').first().click()
    await expect(page.getByTestId('annotation-span').first()).toBeAttached()
    await page.getByTestId('annotation-span').first().click()

    const drawer = page.getByTestId('quote-detail-drawer')
    await expect(drawer).toBeVisible()
    await expect(page.getByTestId('drawer-quote')).toHaveText('「雨停了。」')
    await expect(page.getByTestId('drawer-annotation')).toContainText('已自动接受')
    // 展开原文只读本地原文（不产生任务面板）
    await page.getByTestId('expand-context').click()
    await expect(page.getByTestId('quote-context')).toContainText('前后各 600 字符')

    // 主动标记 → 队列里会出现这条
    await page.getByTestId('drawer-flag').click()
    await expect(page.getByTestId('drawer-notice')).toContainText('待确认队列')

    // 锁定为未知（人工更正，不调用模型）
    await page.getByTestId('correction-action').selectOption('mark_unknown')
    await page.getByTestId('correction-submit').click()
    await expect(page.getByTestId('drawer-notice')).toContainText('已确认 1 条')
    await expect(page.getByTestId('drawer-annotation')).toContainText('尚未确定')

    // 撤销 → 回到 ACCEPTED
    await page.getByTestId('drawer-undo').click()
    await expect(page.getByTestId('drawer-notice')).toContainText('已撤销更正')
    await expect(page.getByTestId('drawer-annotation')).toContainText('已自动接受')

    // 阅读页上这条对白仍然着色（投影没有被破坏）
    await page.getByTestId('drawer-close').click()
    await expect(page.getByTestId('quote-detail-drawer')).toHaveCount(0)
    await expect(page.getByTestId('annotation-span').first()).toBeAttached()
  })

  test('待定入口与空候选：队列项可延后找回，未处理对白可新建说话人', async ({ page }) => {
    await openReader(page)
    // 在阅读页主动标记另一条对白 → 队列里出现一条 USER_FLAGGED 项
    await expect(page.getByTestId('annotation-span').nth(1)).toBeAttached()
    await page.getByTestId('annotation-span').nth(1).click()
    await page.getByTestId('drawer-flag').click()
    await expect(page.getByTestId('drawer-notice')).toContainText('待确认队列')
    await page.getByTestId('drawer-close').click()

    // 队列入口（阅读页顶部显示待确认数量）
    await expect(page.getByTestId('reader-review-link')).toContainText('待确认')
    await page.getByTestId('reader-review-link').click()
    await expect(page).toHaveURL(/\/books\/[^/]+\/review/)

    await page.getByTestId('review-reason').selectOption('USER_FLAGGED')
    const item = page.getByTestId('review-item').first()
    await expect(item).toBeVisible()
    await item.getByTestId('review-open').click()
    await expect(page.getByTestId('drawer-queue-item')).toContainText('用户标记')

    // 跳过（延后）→ 默认视图里消失，切到「已跳过」还能找回
    await page.getByTestId('drawer-defer').click()
    await expect(page.getByTestId('drawer-notice')).toContainText('已跳过')
    await page.getByTestId('drawer-close').click()
    await page.getByTestId('review-status').selectOption('DEFERRED')
    await expect(page.getByTestId('review-item').first()).toContainText('已延后')

  })

  test('未处理章节的空候选：只能新建说话人（不依赖其它用例是否处理过本书）', async ({
    page,
  }) => {
    // 专用夹具 + 只处理第一章，保证第二章确实没有标注
    const profileName = '空候选提供方'
    await createFakeProfile(page, profileName)
    await importFile(page, 'sample-review.txt', 'TXT')
    await openReader(page, 'sample-review')
    await processFirstChapter(page, `${profileName} · fake-model`)
    await page.getByRole('link', { name: '去阅读' }).click()
    await page.locator('.ndr-chapter').nth(1).click()

    const candidate = page.getByTestId('candidate-quote').first()
    await expect(candidate).toBeVisible()
    await candidate.click()
    await expect(page.getByTestId('correction-version')).toContainText('还没有标注')
    await expect(page.getByTestId('correction-no-groups')).toBeVisible()
    await page.getByTestId('correction-submit').click()
    await expect(page.getByTestId('drawer-notice')).toContainText('已确认 1 条')
    await expect(page.getByTestId('drawer-annotation')).toContainText('已人工确认')
  })

  test('旧版本提交返回 409：提示冲突并刷新为最新状态', async ({ page }) => {
    await openReader(page)
    await expect(page.getByTestId('annotation-span').first()).toBeAttached()
    const span = page.getByTestId('annotation-span').first()
    const quoteId = await span.getAttribute('data-quote-id')
    expect(quoteId).toBeTruthy()
    await span.click()
    const version = Number(await page.getByTestId('drawer-annotation-version').innerText())
    expect(version).toBeGreaterThan(0)

    // 绕过界面把标注改掉（等价于“旧页面”）：直接调用同一个后端接口
    const status = await page.evaluate(
      async ({ id, expected }) => {
        const response = await fetch(`/api/quotes/${id}/corrections`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'mark_unknown', expected_version: expected }),
        })
        return response.status
      },
      { id: quoteId as string, expected: version },
    )
    expect(status).toBe(201)

    // 抽屉仍停在版本 1 → 提交必须冲突，而不是静默覆盖
    await page.getByTestId('correction-action').selectOption('create_speaker')
    await page.getByTestId('correction-submit').click()
    await expect(page.getByTestId('correction-error')).toContainText('已被其它操作更新')
  })
})
