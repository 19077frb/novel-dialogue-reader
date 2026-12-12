import { expect, type Page } from '@playwright/test'

interface ProfileInput {
  name: string
  model?: string
  protocol?: string
  credentialMode?: 'session' | 'none'
  apiKey?: string
  params?: { script: string }
}

async function fillProfile(page: Page, input: ProfileInput) {
  await page.goto('/settings/models')
  await page.getByTestId('profile-name').fill(input.name)
  await page.selectOption('[data-testid=profile-protocol]', input.protocol ?? 'fake-provider')
  await page.getByTestId('profile-base-url').fill('http://127.0.0.1:1')
  await page.getByTestId('profile-model').fill(input.model ?? 'fake-model')
}

export async function createFakeProfile(page: Page, name: string, model = 'fake-model') {
  await fillProfile(page, { name, model })
  await page.getByTestId('profile-save').click()
  await revealProfile(page, name)
}

export async function createProfile(page: Page, input: ProfileInput) {
  await fillProfile(page, input)
  if (input.credentialMode) await page.getByTestId(`credential-mode-${input.credentialMode}`).check()
  if (input.apiKey) await page.getByTestId('profile-api-key').fill(input.apiKey)
  const created = page.waitForResponse(response =>
    response.url().endsWith('/api/model-profiles') && response.request().method() === 'POST',
  )
  await page.getByTestId('profile-save').click()
  const profile = (await (await created).json()).data
  // 仅从测试 API 注入离线故障或人物合并脚本，正常表单只读这些参数。
  if (input.params) {
    const patched = await page.request.patch(`/api/model-profiles/${profile.id}`, { data: { params: input.params } })
    expect(patched.ok()).toBeTruthy()
  }
  await revealProfile(page, input.name)
}

/** Reveal a saved model through the same paginated list used by readers. */
export async function revealProfile(page: Page, name: string) {
  await page.getByTestId('model-view-saved').click()
  await expect(page.getByTestId('model-saved-panel')).toBeVisible()
  const card = page.getByTestId('profile-card').filter({ hasText: name })
  await expect(card).toBeAttached()
  const pagination = page.getByRole('navigation', { name: '模型配置分页' })
  if (!(await card.isVisible())) {
    const previous = pagination.getByRole('button', { name: '上一页', exact: true })
    while (await previous.isEnabled()) await previous.click()
  }
  while (!(await card.isVisible())) {
    const next = pagination.getByRole('button', { name: '下一页', exact: true })
    await expect(next).toBeEnabled()
    await next.click()
  }
  await expect(card).toBeVisible()
  return card
}
