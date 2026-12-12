import { expect, type Page } from '@playwright/test'

export async function processFirstChapter(page: Page, profileLabel: string, options: { estimate?: boolean } = {}) {
  await page.getByRole('link', { name: '预览与处理' }).click()
  await expect(page).toHaveURL(/\/books\/[^/]+\/preview/)
  await page.getByTestId('preview-profile').selectOption({ label: profileLabel })
  await confirmChapterRoster(page)
  if (options.estimate) {
    await page.getByTestId('preview-estimate').click()
    await expect(page.getByTestId('estimate-summary')).toBeVisible()
  }
  await selectAllChapterWindows(page)
  await page.getByTestId('preview-run').click()
  await expect(page.getByTestId('job-state')).toHaveText('已完成', { timeout: 30_000 })
}

/** Explicitly include completed windows when a scenario reuses an imported book. */
export async function selectAllChapterWindows(page: Page) {
  await page.getByTestId('preview-step-range').click()
  const selectAll = page.getByTestId('windows-select-all')
  await expect(selectAll).toBeEnabled()
  await selectAll.click()
  await page.getByTestId('preview-step-run').click()
  await expect(page.getByTestId('preview-run')).toBeEnabled()
}

/**
 * 「本章人物」是逐句归属的前置步骤：先分析本章人物，再确认名单与第一视角主人公，
 * 之后「试运行预览 / 按此范围正式处理」才会启用。
 *
 * E2E 只使用显式启用的确定性 FakeProvider（不访问网络），因此候选人由后端离线给出；
 * 已经确认过的章节直接复用，避免同一次运行里重复创建人物分析任务。
 */
export async function confirmChapterRoster(page: Page) {
  await page.getByTestId('preview-step-roster').click()
  await expect(page.getByTestId('character-roster-panel')).toBeVisible()
  // 等人物名单读取结束，避免把已确认的名单误判成未分析。
  await expect(page.getByTestId('roster-loading')).toHaveCount(0)
  if (await page.getByTestId('roster-confirmed').isVisible()) {
    await page.getByTestId('preview-step-run').click()
    return
  }

  await page.getByTestId('roster-analyze').click()
  await expect(page.getByTestId('roster-candidates')).toBeVisible({ timeout: 30_000 })

  const pov = page.getByRole('radio', { name: '本章第一视角主人公' }).first()
  await expect(pov).toBeVisible()
  if (!(await pov.isChecked())) {
    await pov.check()
  }

  await page.getByTestId('roster-confirm').click()
  await expect(page.getByTestId('roster-confirmed')).toBeVisible({ timeout: 30_000 })
  await page.getByTestId('preview-step-run').click()
}
