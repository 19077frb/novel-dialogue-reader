import { expect, type Page } from '@playwright/test'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
export const fixture = (name: string) => path.join(fixturesDir, name)

export async function submitImport(page: Page, fileName: string, encoding?: string) {
  await page.goto('/library')
  await page.setInputFiles('[data-testid=import-file-input]', fixture(fileName))
  if (encoding) await page.selectOption('[data-testid=import-encoding]', encoding)
  await page.click('[data-testid=import-submit]')
}

export async function importFile(page: Page, fileName: string, format?: 'TXT' | 'EPUB') {
  await submitImport(page, fileName)
  const expected = format ? `导入完成：${format}` : '导入完成'
  await expect(page.getByTestId('import-result')).toContainText(expected)
}

export async function openBook(page: Page, title: string) {
  await page
    .locator('[data-testid=book-card]', { hasText: title })
    .getByRole('link', { name: '开始阅读' })
    .click()
}

export async function openReader(page: Page, title: string) {
  await page.goto('/library')
  await openBook(page, title)
  await expect(page).toHaveURL(/\/books\/[^/]+\/read/)
}

export async function openPreview(page: Page, title: string) {
  await openReader(page, title)
  await page.getByRole('link', { name: '预览与处理' }).click()
  await expect(page).toHaveURL(/\/books\/[^/]+\/preview/)
}
