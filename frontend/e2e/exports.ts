import { expect, type Download, type Page } from '@playwright/test'

export async function generate(page: Page, format: 'epub' | 'html') {
  await page.getByTestId(`export-format-${format}`).check()
  await page.getByTestId('export-generate').click()
  await expect(page.getByTestId('export-state')).toHaveText('已完成', { timeout: 30_000 })
}

export async function downloadArtifact(page: Page): Promise<Download> {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('export-download-link').click(),
  ])
  return download
}
