import { test, expect } from '@playwright/test'
import { PORTAL, closeSessions, pageOf, useBrowser } from './auth'
import { RESULTS, get, log, startLog } from './api'

// Case UI-50 of plan.md: the portal of an environment without a function cluster. Reads only.
test.describe.serial('portal-ui functions absent', () => {
  test.beforeAll(async ({ browser }) => {
    startLog('portal-functions-absent')
    useBrowser(browser)
  })

  test.afterAll(async () => {
    const page = await pageOf('tenant')
    await page.evaluate(() => localStorage.removeItem('ovc-lang'))
    await closeSessions()
  })

  // titan-ops features/ovc-function/design.md#function-surfaces · OpenViCloud/titan-cloud-console:portal/src/components/MainLayout.tsx
  // (navGroups: the Functions group only with function clusters; useFunctionClusters reads GET /v1/function-clusters) ·
  // OpenViCloud/titan-cloud-console:portal/src/pages/FunctionsPage.tsx (FunctionsPage: no cluster ⇒ the title and functions.notAvailable) ·
  // OpenViCloud/titan-cloud-console:portal/src/pages/FunctionSecretsPage.tsx. An environment that lists a function cluster shows the group:
  // the case is N/A there, with the cluster named.
  test('UI-50 without a function cluster the sidebar has no Functions group and the two pages say Functions are not available here yet', async () => {
    const clusters = await get('tenant', '/v1/function-clusters') as Array<{ id: string, name: string }>
    test.skip(clusters.length > 0, `N/A: the environment lists function cluster(s) ${clusters.map((c) => c.name).join(', ')}`)
    const page = await pageOf('tenant')
    await page.goto(PORTAL + '/', { waitUntil: 'networkidle' })
    await page.evaluate(() => localStorage.setItem('ovc-lang', 'en'))
    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.getByRole('link', { name: 'Functions', exact: true })).toHaveCount(0)
    for (const path of ['/functions', '/function-secrets']) {
      await page.goto(PORTAL + path, { waitUntil: 'networkidle' })
      await expect(page.getByText('Functions are not available here yet.', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: /create|upload|new/i })).toHaveCount(0)
      await page.screenshot({ path: `${RESULTS}/UI-50-${path.slice(1)}.png` })
      log(`UI-50 ${path}: title and "Functions are not available here yet.", no create button`)
    }
  })
})
