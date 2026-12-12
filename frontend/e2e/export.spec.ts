import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'

import { importFile, openReader } from './books'
import { downloadArtifact, generate } from './exports'
import { createFakeProfile } from './profiles'
import { processFirstChapter } from './roster'

/**
 * 导出对话框、后端样张与下载闭环。
 *
 * 真实后端 + 真实 Chromium + 隔离数据目录；模型侧只用显式启用的确定性 FakeProvider（不访问网络）。
 * 导出本身不调用模型；这里验证「用户不写脚本就能选择、预览、生成、下载」以及成品的离线可读性。
 */
async function openFirstChapter(page: Page, title: string) {
  await openReader(page, title)
  await page.locator('.ndr-chapter').first().click()
}

async function openExportDialog(page: Page) {
  await page.getByTestId('open-export').click()
  await expect(page.getByTestId('export-dialog')).toBeVisible()
  await expect(page.getByTestId('export-preview')).toBeVisible()
}

test.describe('导出对话框与下载闭环', () => {
  test('TXT → HTML：样张、校验报告、中文文件名与断网可读', async ({ page }) => {
    const profileName = '导出样张 HTML 提供方'
    await createFakeProfile(page, profileName, 'fake-model-html')
    await importFile(page, 'sample-utf8.txt')
    await openFirstChapter(page, 'sample-utf8')
    await processFirstChapter(page, `${profileName} · fake-model-html`)
    await page.getByRole('link', { name: '去阅读' }).click()
    await page.locator('.ndr-chapter').first().click()

    await openExportDialog(page)
    // 重读：显示全部有效投影（含第一章已确认的编号）
    await expect(page.getByTestId('export-policy')).toHaveCount(0) // 默认使用重读，初读切换属于试验功能
    await expect(page.getByTestId('export-coverage')).toContainText('已接受')
    const sample = page.getByTestId('export-sample')
    await expect(sample).toHaveAttribute('sandbox', '')
    await expect(page.frameLocator('[data-testid=export-sample]').getByText('「雨停了。」')).toBeVisible()

    await generate(page, 'html')
    await expect(page.getByTestId('export-check-mimetype_value')).toHaveCount(0) // HTML 没有 zip 检查
    await expect(page.getByTestId('export-check-text_consistency')).toHaveText(/^\s*通过 · /)
    await expect(page.getByTestId('export-standard')).toContainText('NOT_APPLICABLE')

    const download = await downloadArtifact(page)
    const suggested = download.suggestedFilename()
    expect(suggested).toContain('标注版')
    expect(suggested.endsWith('.html')).toBe(true)

    const file = await download.path()
    expect(file).toBeTruthy()
    const body = fs.readFileSync(file as string).toString('utf-8')
    expect(body).toContain('「雨停了。」')
    expect(body).toContain('〔确定性测试说话人〕') // 颜色被覆盖时仍能靠可读称呼辨认
    expect(body).not.toContain('http://')
    expect(body).not.toContain('https://')
    expect(body).not.toContain('<script')
  })

  test('EPUB → EPUB：结构可读、资源随包、重复下载一致', async ({ page }) => {
    const profileName = '导出样张 EPUB 提供方'
    await createFakeProfile(page, profileName, 'fake-model-epub')
    await importFile(page, 'original-sample.epub')
    await openFirstChapter(page, '原创 ruby/插图样例')
    await processFirstChapter(page, `${profileName} · fake-model-epub`)
    await page.getByRole('link', { name: '去阅读' }).click()
    await page.locator('.ndr-chapter').first().click()

    await openExportDialog(page)
    await expect(page.getByTestId('export-policy')).toHaveCount(0) // 默认使用重读，初读切换属于试验功能
    await generate(page, 'epub')
    await expect(page.getByTestId('export-check-mimetype_first')).toHaveText(/^\s*通过 · /)
    await expect(page.getByTestId('export-check-mimetype_stored')).toHaveText(/^\s*通过 · /)
    await expect(page.getByTestId('export-check-resource_closure')).toHaveText(/^\s*通过 · /)
    // 本机没有 EPUBCheck：状态如实显示 NOT_RUN，而不是 PASS
    await expect(page.getByTestId('export-standard')).toContainText('NOT_RUN')

    const first = await downloadArtifact(page)
    expect(first.suggestedFilename()).toContain('标注版')
    const firstBytes = fs.readFileSync((await first.path()) as string)
    expect(firstBytes.subarray(0, 2).toString('binary')).toBe('PK')
    // mimetype 必须是第一项：zip 头部附近应出现它的名字
    expect(firstBytes.subarray(0, 120).toString('binary')).toContain('mimetype')

    // 重复下载不会重新生成：文件名相同、大小一致
    const again = await downloadArtifact(page)
    const againBytes = fs.readFileSync((await again.path()) as string)
    expect(again.suggestedFilename()).toBe(first.suggestedFilename())
    expect(againBytes.length).toBe(firstBytes.length)
  })

  test('指定章节导出：文件名标「节选」，只带选中章节', async ({ page }) => {
    await importFile(page, 'sample-utf8.txt')
    await openFirstChapter(page, 'sample-utf8')
    await openExportDialog(page)
    await page.getByTestId('export-scope-chapters').check()
    await expect(page.getByTestId('export-scope-empty')).toBeVisible()
    await page.getByTestId('export-chapter-0').check()

    await generate(page, 'html')
    const download = await downloadArtifact(page)
    expect(download.suggestedFilename()).toContain('节选')
    const body = fs.readFileSync((await download.path()) as string).toString('utf-8')
    expect(body).toContain('「雨停了。」')
    expect(body).not.toContain('「我叫小満。」') // 第二章没有导出
  })

  test('未处理章节：覆盖统计与警告如实展示，导出保持原样', async ({ page }) => {
    // 专用夹具 + 只处理第一章，保证第二章确实没有标注
    const profileName = '导出未处理提供方'
    await createFakeProfile(page, profileName, 'fake-model-unprocessed')
    await importFile(page, 'sample-export.txt')
    await openFirstChapter(page, 'sample-export')
    await processFirstChapter(page, `${profileName} · fake-model-unprocessed`)
    await page.getByRole('link', { name: '去阅读' }).click()
    await page.locator('.ndr-chapter').first().click()
    await openExportDialog(page)
    await expect(page.getByTestId('export-policy')).toHaveCount(0) // 默认使用重读，初读切换属于试验功能
    await expect(page.getByTestId('export-coverage')).toContainText('未处理 1')
    await expect(page.getByTestId('export-warnings')).toContainText('还没有标注')

    await generate(page, 'html')
    const download = await downloadArtifact(page)
    const body = fs.readFileSync((await download.path()) as string).toString('utf-8')
    // 未处理的对白仍然在正文里，但没有颜色 span（保持原样）
    expect(body).toContain('「现在轮到我了。」')
    const unprocessedParagraph = body
      .split('\n')
      .find((line) => line.includes('「现在轮到我了。」'))
    expect(unprocessedParagraph ?? '').not.toContain('speaker-')
  })

  test('并发纠正：重新打开导出会提示快照已过期', async ({ page }) => {
    // 用专用夹具，避免影响其它用例依赖的书籍（导出只读快照，但更正会改标注）
    const profileName = '导出并发提供方'
    await createFakeProfile(page, profileName, 'fake-model-concurrent')
    await importFile(page, 'sample-export.txt')
    await openFirstChapter(page, 'sample-export')
    await processFirstChapter(page, `${profileName} · fake-model-concurrent`)
    await page.getByRole('link', { name: '去阅读' }).click()
    await page.locator('.ndr-chapter').first().click()

    await openExportDialog(page)
    await generate(page, 'html')
    await expect(page.getByTestId('export-download')).toBeVisible()
    await page.getByTestId('export-close').click()

    // 在抽屉里做一次人工更正（不改动导出文件，但会改变后续快照）
    await page.getByTestId('annotation-span').first().click()
    await page.getByTestId('correction-action').selectOption('mark_unknown')
    await page.getByTestId('correction-submit').click()
    await expect(page.getByTestId('drawer-notice')).toContainText('已确认 1 条')
    await page.getByTestId('drawer-close').click()

    await openExportDialog(page)
    await expect(page.getByTestId('export-stale-snapshot')).toContainText('旧快照')
  })
})
