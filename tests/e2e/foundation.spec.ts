import { readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { runInNewContext } from 'node:vm';
import { expect, test } from '@playwright/test';

interface SheetJsTestApi {
  utils: {
    book_new(): object;
    aoa_to_sheet(rows: unknown[][]): object;
    book_append_sheet(workbook: object, sheet: object, name: string): void;
  };
  write(workbook: object, options: { bookType: 'xlsx'; type: 'buffer' }): Buffer;
}

const sheetJsSource = readFileSync(new URL('../../public/static/js/xlsx.full.min.js', import.meta.url), 'utf8');
const sheetJsContext: { Buffer: typeof Buffer; XLSX?: SheetJsTestApi } = { Buffer };
runInNewContext(sheetJsSource, sheetJsContext);
const testSheetJs = sheetJsContext.XLSX;
if (!testSheetJs) throw new Error('Could not load the repository SheetJS parser');
const importWorkbook = testSheetJs.utils.book_new();
testSheetJs.utils.book_append_sheet(importWorkbook, testSheetJs.utils.aoa_to_sheet([
  ['主机记录', '记录类型', '线路类型', '记录值', 'TTL', '权重', '备注'],
  ['imported', 'A', '默认', '1.2.3.4', '600', '0', ''],
  ['mail', 'MX', '默认', 'mx.example.com | 5', '600', '0', ''],
]), 'Records');
const importWorkbookBuffer = Buffer.from(testSheetJs.write(importWorkbook, { bookType: 'xlsx', type: 'buffer' }));

test.describe.configure({ mode: 'serial' });

test('initialization, login, session restore, responsive navigation and logout', async ({ page, context }, testInfo) => {
  const errors: string[] = [];
  let passwordChangePayload: unknown;
  let reportedTotpEnabled = false;
  let failNextTotpBind = false;
  let malformedTotpBindResponse = false;
  let failNextTotpClose = false;
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/setpwd') passwordChangePayload = request.postDataJSON();
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/install');
  await expect(page.getByRole('heading', { name: '初始化管理系统' })).toBeVisible();
  await page.getByLabel('安装令牌', { exact: true }).fill('local-browser-test-setup-token-2026');
  await page.getByLabel('管理员用户名', { exact: true }).fill('browser-admin');
  await page.getByLabel('密码', { exact: true }).fill('browser-test-password-2026');
  await page.getByLabel('确认密码', { exact: true }).fill('browser-test-password-2026');
  await page.screenshot({ path: testInfo.outputPath('install-1440.png'), fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: '初始化并创建账户' }).click();
  await expect(page.getByRole('heading', { name: '登录控制台' })).toBeVisible();
  await page.route('**/login', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const body = await response.json() as Record<string, unknown>;
    await route.fulfill({ response, json: { ...body, totpEnabled: reportedTotpEnabled } });
  });
  await page.route('**/api/v1/session', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const body = await response.json() as Record<string, unknown>;
    await route.fulfill({ response, json: { ...body, totpEnabled: reportedTotpEnabled } });
  });
  await page.getByLabel('用户名', { exact: true }).fill('browser-admin');
  await page.getByLabel('密码', { exact: true }).fill('browser-test-password-2026');
  await page.getByRole('button', { name: '登录控制台' }).click();
  await expect(page.getByRole('heading', { name: '系统概览', exact: true })).toBeVisible();
  await expect(page.locator('.environment-panel')).toContainText('local');
  await expect(page.locator('.environment-panel')).toContainText('d1');
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('zh-CN');
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  expect(await page.evaluate(() => document.documentElement.dataset.skin)).toBe('classic');
  const systemGroup = page.locator('.nav-group').filter({ has: page.getByRole('heading', { name: '系统设置' }) });
  await expect(systemGroup.getByRole('link', { name: '操作日志' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '审计账户' })).toHaveCount(0);
  const domainGroup = page.locator('.nav-group').filter({ has: page.getByRole('heading', { name: '域名管理' }) });
  for (const label of ['系统概览', '域名账号', '域名管理', '解析管理']) {
    await expect(domainGroup.getByRole('link', { name: label, exact: true })).toBeVisible();
  }
  await expect(domainGroup.getByRole('link', { name: '域名分类' })).toHaveCount(0);
  await expect(page.locator('.nav-group').filter({ has: page.getByRole('heading', { name: '域名配置' }) })).toHaveCount(0);
  const certGroup = page.locator('.nav-group').filter({ has: page.getByRole('heading', { name: '证书管理' }) });
  await expect(certGroup.getByRole('link', { name: '证书账户' })).toBeVisible();
  await expect(certGroup.getByRole('link', { name: '证书订单' })).toBeVisible();
  await expect(certGroup.getByRole('link', { name: '证书代理' })).toHaveCount(0);
  await expect(certGroup.getByRole('link', { name: '续签设置' })).toHaveCount(0);
  await expect(page.getByText('功能迁移状态')).toHaveCount(0);
  await expect(page.locator('.capability-panel')).toHaveCount(0);
  async function openPasswordPage() {
    await page.getByRole('button', { name: '账户菜单' }).click();
    await expect(page.getByRole('menuitem', { name: '退出登录' })).toBeVisible();
    await page.getByRole('menuitem', { name: '修改密码' }).click();
  }
  const cookies = await context.cookies();
  expect(cookies.find((cookie) => cookie.name === 'user_token')?.httpOnly).toBe(true);
  const storedKeys = await page.evaluate(() => Object.keys(localStorage));
  expect(storedKeys.every((key) => key.startsWith('dnsmgr-'))).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: '系统概览', exact: true })).toBeVisible();
  for (const width of [1440, 768, 375]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect(page.locator('.environment-panel')).toContainText('local');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`console-${width}.png`), fullPage: true, animations: 'disabled' });
    if (width < 901) {
      const open = page.getByRole('button', { name: '打开导航菜单' });
      await open.click();
      await expect(page.getByRole('dialog', { name: '功能导航' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(open).toBeFocused();
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: '收起侧边栏' }).click();
  await expect(page.locator('.sidebar')).toBeHidden();
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector('.workspace')!).marginLeft)).toBe('0px');
  await page.reload();
  await expect(page.getByRole('button', { name: '展开侧边栏' })).toBeVisible();
  await expect(page.locator('.sidebar')).toBeHidden();
  await page.getByRole('button', { name: '展开侧边栏' }).click();
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.getByRole('button', { name: '收起侧边栏' })).toBeVisible();
  await page.getByRole('button', { name: '切换到暗色' }).click();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  await page.screenshot({ path: testInfo.outputPath('console-dark-1440.png'), fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: '切换到亮色' }).click();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  const themeTrigger = page.locator('.theme-menu .menu-trigger');
  for (const [label, skin] of [['科技深空', 'tech'], ['素雅暖砂', 'elegant'], ['极光幻紫', 'aurora']]) {
    await themeTrigger.click();
    await page.getByRole('menuitemradio', { name: label, exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.dataset.skin)).toBe(skin);
    await expect(themeTrigger).toHaveAttribute('aria-expanded', 'false');
    await page.screenshot({ path: testInfo.outputPath(`theme-${skin}-1440.png`), fullPage: true, animations: 'disabled' });
  }
  await page.getByRole('button', { name: '切换到暗色' }).click();
  await themeTrigger.click();
  await page.getByRole('menuitemradio', { name: '科技深空', exact: true }).click();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  expect(await page.evaluate(() => document.documentElement.dataset.skin)).toBe('tech');
  await page.screenshot({ path: testInfo.outputPath('theme-tech-dark-1440.png'), fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: '切换到亮色' }).click();
  await themeTrigger.click();
  await page.getByRole('menuitemradio', { name: '经典蓝', exact: true }).click();
  expect(await page.evaluate(() => document.documentElement.dataset.skin)).toBe('classic');
  await page.reload();
  await expect(page.locator('.theme-menu .menu-trigger')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.dataset.skin)).toBe('classic');
  await page.getByRole('button', { name: '切换语言' }).click();
  await page.getByRole('menuitemradio', { name: 'English' }).click();
  await expect(page.locator('.nav-group h2').first()).toHaveText('Domains');
  await expect(page.getByRole('link', { name: 'Orders' })).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('en');
  const languageTrigger = page.locator('.language-menu .menu-trigger');
  for (const [label, tag] of [['繁體中文', 'zh-TW'], ['日本語', 'ja'], ['한국어', 'ko'], ['Français', 'fr'],
    ['Deutsch', 'de'], ['Italiano', 'it'], ['Español', 'es'], ['Português', 'pt'], ['Русский', 'ru']]) {
    await languageTrigger.click();
    await page.getByRole('menuitemradio', { name: label, exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.lang)).toBe(tag);
    await expect(page.locator('.nav-group h2').first()).not.toHaveText('域名管理');
  }
  await languageTrigger.click();
  await page.getByRole('menuitemradio', { name: '简体中文' }).click();
  await expect(page.locator('.nav-group h2').first()).toHaveText('域名管理');
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('zh-CN');
  await page.getByRole('link', { name: '证书账户' }).click();
  await expect(page.getByRole('heading', { name: 'ACME 账户' })).toBeVisible();
  await page.getByRole('button', { name: '添加账户' }).click();
  const acmeDialog = page.getByRole('dialog', { name: '创建 ACME 账户' });
  await expect(acmeDialog).toBeVisible();
  await expect(acmeDialog.getByLabel('CA 环境')).toHaveValue('staging');
  await acmeDialog.getByRole('textbox', { name: '联系邮箱' }).fill('admin@example.test');
  await acmeDialog.getByLabel('CA 环境').selectOption('production');
  const productionConfirm = acmeDialog.getByRole('checkbox', { name: '我明确确认将向 production CA 注册账户' });
  await expect(productionConfirm).toBeVisible();
  await expect(acmeDialog.getByRole('button', { name: '创建 ACME 账户' })).toBeDisabled();
  await productionConfirm.check();
  await expect(acmeDialog.getByRole('button', { name: '创建 ACME 账户' })).toBeEnabled();
  await acmeDialog.getByLabel('CA 环境').selectOption('staging');
  await expect(acmeDialog.getByRole('button', { name: '创建 ACME 账户' })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(acmeDialog).toHaveCount(0);
  await page.getByRole('link', { name: '证书订单' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '证书订单' })).toBeVisible();
  await expect(page.getByRole('button', { name: '申请证书' })).toBeVisible();
  await page.getByRole('button', { name: '导入证书' }).click();
  const importDialog = page.getByRole('dialog', { name: '导入已签发证书' });
  await expect(importDialog).toBeVisible();
  await expect(importDialog.getByLabel('完整证书链 PEM')).toBeVisible();
  await expect(importDialog.getByLabel('RSA 私钥 PEM')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(importDialog).toHaveCount(0);
  await page.getByRole('button', { name: '续签设置' }).click();
  const renewDialog = page.getByRole('dialog', { name: '续签设置' });
  await expect(renewDialog).toBeVisible();
  await expect(renewDialog.getByLabel('到期前续签天数')).toBeVisible();
  await expect(renewDialog.getByRole('button', { name: '立即检查一次' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(renewDialog).toHaveCount(0);
  await page.getByRole('link', { name: '证书账户' }).click();
  await expect(page.getByRole('heading', { name: 'ACME 账户' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'CNAME 代理' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '导入已签发证书' })).toHaveCount(0);
  await page.goto('/cert/cname');
  await expect(page.getByRole('heading', { level: 1, name: '证书账户' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'CNAME 代理' })).toBeVisible();
  await page.goto('/cert/certset');
  await expect(page.getByRole('heading', { level: 1, name: '证书订单' })).toBeVisible();
  await expect(page.getByRole('button', { name: '续签设置' })).toBeVisible();
  await page.goto('/cert/deployaccount');
  await expect(page.getByRole('heading', { level: 1, name: '部署账户' })).toBeVisible();
  await page.getByRole('button', { name: '添加账户' }).click();
  const deployAccountDialog = page.getByRole('dialog', { name: '添加部署账户' });
  await expect(deployAccountDialog).toBeVisible();
  await deployAccountDialog.getByLabel('类型').selectOption('tencent');
  await expect(deployAccountDialog.getByText('支持部署到腾讯云CDN、EO、CLB、COS、TKE、SCF等服务')).toHaveCount(1);
  const deployNameInput = deployAccountDialog.getByLabel('名称', { exact: true });
  const deployNameLabel = deployAccountDialog.getByText('名称', { exact: true });
  const [nameInputBox, nameLabelBox] = await Promise.all([deployNameInput.boundingBox(), deployNameLabel.boundingBox()]);
  expect(nameInputBox!.y - nameLabelBox!.y).toBeLessThan(60);
  await page.screenshot({ path: testInfo.outputPath('deploy-account-dialog.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(deployAccountDialog).toHaveCount(0);
  await page.goto('/cert/deploytask');
  await expect(page.getByRole('heading', { level: 1, name: '部署任务' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '运行记录' })).toHaveCount(0);
  await page.goto('/domain/category');
  await expect(page.getByRole('heading', { level: 1, name: '域名账号' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '分类列表' })).toBeVisible();
  await page.getByRole('link', { name: '证书订单' }).click();
  await page.getByRole('button', { name: '导入证书' }).click();
  await expect(page.getByRole('dialog', { name: '导入已签发证书' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 375, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '系统概览', exact: true })).toBeVisible();
  await page.getByRole('link', { name: '任务通知' }).click();
  await expect(page.getByRole('heading', { name: '域名到期提醒设置' })).toBeVisible();
  const noticeDays = page.getByLabel('到期提前提醒天数');
  const expiryPanel = page.locator('section[aria-labelledby="expiration-notice-title"]');
  const telegramNotice = expiryPanel.getByLabel('Telegram', { exact: true });
  await expect(noticeDays).toHaveValue('');
  await expect(telegramNotice).toBeChecked();
  await noticeDays.fill('14,7');
  await telegramNotice.uncheck();
  await page.getByRole('button', { name: '保存设置' }).click();
  await expect(page.locator('.notice[role="status"]')).toContainText('到期提醒策略已保存');
  await expect(noticeDays).toHaveValue('7,14');
  await expect(telegramNotice).not.toBeChecked();
  await page.setViewportSize({ width: 375, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(telegramNotice).toBeVisible();
  await telegramNotice.focus();
  await page.keyboard.press('Space');
  await expect(telegramNotice).toBeChecked();
  await page.keyboard.press('Space');
  await expect(telegramNotice).not.toBeChecked();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.reload();
  await expect(telegramNotice).not.toBeChecked();
  await page.getByRole('link', { name: '登录安全' }).click();
  await expect(page.getByRole('heading', { name: '登录安全设置' })).toBeVisible();
  const captchaToggle = page.getByLabel('启用图形验证码');
  await expect(captchaToggle).not.toBeChecked();
  await captchaToggle.check();
  await page.getByRole('button', { name: '保存登录设置' }).click();
  await expect(page.locator('.notice[role="status"]')).toContainText('登录设置已保存');
  await page.reload();
  await expect(page.getByLabel('启用图形验证码')).toBeChecked();
  await page.setViewportSize({ width: 375, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const mobileCaptchaToggle = page.getByLabel('启用图形验证码');
  await expect(mobileCaptchaToggle).toBeVisible();
  await mobileCaptchaToggle.focus();
  await page.keyboard.press('Space');
  await expect(mobileCaptchaToggle).not.toBeChecked();
  await page.keyboard.press('Space');
  await expect(mobileCaptchaToggle).toBeChecked();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await mobileCaptchaToggle.uncheck();
  let abortCaptchaSave = true;
  await page.route('**/api/v1/system/login-captcha', async (route) => {
    if (abortCaptchaSave && route.request().method() === 'PUT') {
      abortCaptchaSave = false;
      await route.abort('failed');
      return;
    }
    await route.fallback();
  });
  await page.getByRole('button', { name: '保存登录设置' }).click();
  await expect(page.getByRole('alert')).toContainText('无法连接服务');
  await expect(mobileCaptchaToggle).toBeChecked();
  await page.unroute('**/api/v1/system/login-captcha');
  await mobileCaptchaToggle.uncheck();
  await page.getByRole('button', { name: '保存登录设置' }).click();
  await expect(page.locator('.notice[role="status"]')).toContainText('登录设置已保存');
  await expect(mobileCaptchaToggle).not.toBeChecked();
  await page.goto('/system/account');
  await expect(page.getByRole('heading', { name: '用户列表' })).toBeVisible();
  await page.goto('/account');
  await expect(page.getByRole('heading', { name: '已配置账户' })).toBeVisible();
  await page.getByRole('button', { name: '添加账户' }).click();
  const accountDialog = page.getByRole('dialog', { name: '添加 DNS 账户' });
  await expect(accountDialog).toBeVisible();
  await expect(accountDialog.getByLabel('账户名称')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(accountDialog).toHaveCount(0);
  const failoverGroup = page.locator('.nav-group').filter({ has: page.getByRole('heading', { name: '容灾调度' }) });
  await expect(failoverGroup.getByRole('link', { name: '优选任务' })).toBeVisible();
  await page.getByRole('link', { name: '优选任务' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '优选任务' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('optimize-1440.png'), fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: '优选设置' }).click();
  const optimizeDialog = page.getByRole('dialog', { name: '优选设置' });
  await expect(optimizeDialog).toBeVisible();
  await expect(optimizeDialog.getByLabel('执行间隔（分钟）')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(optimizeDialog).toHaveCount(0);
  await page.goto('/optimizeip/opipset');
  await expect(page.getByRole('heading', { level: 1, name: '优选任务' })).toBeVisible();
  await page.route(/\/api\/v1\/dns\/domains\?/, (route) => route.fulfill({ json: {
    code: 0, total: 1, items: [{
      id: 1001, name: 'example.com', accountId: 1, accountName: 'test', accountType: 'cloudflare',
      remark: null, recordCount: 0, hidden: false, notice: false, categoryId: null, categoryName: null,
      expiresAt: 1893456000, checkStatus: 1,
    }],
  } }));
  await page.route('**/api/v1/dns/categories', (route) => route.fulfill({ json: { code: 0, items: [] } }));
  await page.route('**/api/v1/dns/accounts', (route) => route.fulfill({ json: { code: 0, items: [{ id: 1, name: 'test', type: 'cloudflare' }] } }));
  await page.route('**/api/v1/dns/domains/batch', async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ ids: [1001], action: 'expiration-refresh' });
    await route.fulfill({ json: { code: 0, affected: 1, requested: 1 } });
  });
  await page.goto('/domain');
  await expect(page.getByRole('heading', { name: '域名列表' })).toBeVisible();
  await page.getByLabel('选择 example.com').check();
  await page.getByLabel('批量操作').selectOption('expiration-refresh');
  await page.getByRole('button', { name: '应用' }).click();
  await expect(page.locator('.notice[role="status"]')).toContainText('已将 1/1 个请求项加入到期查询队列');
  await page.route('**/api/v1/dns/domains/1000', (route) => route.fulfill({ json: {
    code: 0, domain: { id: 1000, name: 'example.com', accountName: 'test', accountType: 'cloudflare' },
  } }));
  const recordItems = [
    { id: 'a-record', name: 'www', type: 'A', value: '1.1.1.1', line: 'default', ttl: 600, mx: null, weight: null, remark: null, status: 1 },
    { id: 'url-record', name: 'web', type: 'URL', value: 'https://example.com', line: 'default', ttl: 600, mx: null, weight: null, remark: null, status: 1 },
  ];
  const recordQueries: string[] = [];
  await page.route(/\/api\/v1\/dns\/domains\/1000\/records\?/, async (route) => {
    const params = new URL(route.request().url()).searchParams;
    recordQueries.push(params.get('name') ?? '');
    const items = params.get('name') === 'web' ? recordItems.filter((record) => record.name === 'web') : recordItems;
    await route.fulfill({ json: { code: 0, page: Number(params.get('page')), pageSize: 20, total: items.length, items } });
  });
  await page.route('**/api/v1/dns/domains/1000/lines', (route) => route.fulfill({ json: { code: 0, lines: null, minTtl: null } }));
  await page.route('**/api/v1/dns/domains/1000/records/check', async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ name: 'www', type: 'A', value: '1.1.1.1' });
    await route.fulfill({ json: { code: 0, data: { status: 'mismatch', actual: ['<img src=x onerror=alert(1)>'], expected: '1.1.1.1' } } });
  });
  await page.route(/xlsx\.full\.min.*\.js/, (route) => route.fulfill({
    contentType: 'application/javascript', body: sheetJsSource,
  }));
  await page.route('**/api/v1/dns/domains/1000/records/batch-add', async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ records: [
      { name: 'imported', type: 'A', value: '1.2.3.4', ttl: 600, line: 'default' },
      { name: 'mail', type: 'MX', value: 'mx.example.com', mx: 5, ttl: 600, line: 'default' },
    ] });
    await route.fulfill({ json: { code: 0, added: 1, failed: 1, results: [
      { index: 0, ok: true }, { index: 1, ok: false, uncertain: true, error: '上游超时' },
    ] } });
  });
  await page.goto('/record/1000');
  await expect(page.getByRole('heading', { name: '解析记录', exact: true, level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: '返回域名列表' })).toBeVisible();
  await page.getByLabel('主机名筛选').fill('web');
  await page.getByRole('button', { name: '筛选记录' }).click();
  await expect(page.locator('.data-table tbody tr')).toHaveCount(1);
  await expect(page.getByText('web', { exact: true })).toBeVisible();
  await expect(page.getByText('www', { exact: true })).toHaveCount(0);
  expect(recordQueries.at(-1)).toBe('web');
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(page.locator('.data-table tbody tr')).toHaveCount(2);
  expect(recordQueries.at(-1)).toBe('');
  await expect(page.getByRole('button', { name: '检测解析' })).toHaveCount(1);
  await page.getByRole('button', { name: '检测解析' }).click();
  await expect(page.getByText('解析值不一致')).toBeVisible();
  await expect(page.locator('.record-value').filter({ hasText: '<img src=x onerror=alert(1)>' })).toContainText('<img src=x onerror=alert(1)>');
  await expect(page.locator('img[src="x"]')).toHaveCount(0);
  await page.getByRole('link', { name: '表格导入' }).click();
  await expect(page.getByRole('heading', { name: '导入记录', exact: true, level: 1 })).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({
    name: 'records.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: importWorkbookBuffer,
  });
  await expect(page.getByRole('heading', { name: '导入预览与结果' })).toBeVisible();
  await expect(page.getByText('mx.example.com', { exact: true })).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '确认添加 2 条' }).click();
  await expect(page.locator('tr').filter({ hasText: 'imported' })).toContainText('添加成功');
  await expect(page.locator('tr').filter({ hasText: 'mail' })).toContainText('状态未知');
  await expect(page.locator('tr').filter({ hasText: 'mail' })).toContainText('上游超时');
  await expect(page.locator('input[type="file"]')).toBeDisabled();
  await expect(page.locator('.notice[role="status"]')).toContainText('状态未知 1 条');
  await openPasswordPage();
  await expect(page.getByRole('heading', { name: '修改密码', exact: true, level: 1 })).toBeVisible();
  const totpPanel = page.locator('section[aria-labelledby="totp-title"]');
  await page.route('**/totp/generate', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ password: 'browser-test-password-2026' });
    expect(route.request().headers()['x-csrf-token']).toBeTruthy();
    await route.fulfill({ json: {
      code: 0, secret: 'JBSWY3DPEHPK3PXP', challenge: 'e2e-totp-challenge',
      uri: 'otpauth://totp/DNSPanel%3Abrowser-admin?secret=JBSWY3DPEHPK3PXP&issuer=DNSPanel&algorithm=SHA1&digits=6&period=30',
    } });
  });
  await page.route('**/totp/bind', async (route) => {
    if (failNextTotpBind) {
      failNextTotpBind = false;
      await route.abort('failed');
      return;
    }
    if (malformedTotpBindResponse) {
      malformedTotpBindResponse = false;
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"code":0,' });
      return;
    }
    expect(route.request().postDataJSON()).toEqual({ challenge: 'e2e-totp-challenge', code: '123456' });
    expect(route.request().headers()['x-csrf-token']).toBeTruthy();
    reportedTotpEnabled = true;
    await route.fulfill({ json: { code: 0, msg: '动态口令已启用，请重新登录' } });
  });
  await totpPanel.getByLabel('当前密码').fill('browser-test-password-2026');
  await totpPanel.getByRole('button', { name: '开启动态口令' }).click();
  await expect(totpPanel.getByText('JBSWY3DPEHPK3PXP')).toBeVisible();
  await expect(totpPanel.locator('canvas')).toBeVisible();
  for (const width of [768, 375]) {
    await page.setViewportSize({ width, height: 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await totpPanel.getByLabel('认证器中的 6 位动态口令').fill('123456');
  await totpPanel.getByRole('button', { name: '完成绑定' }).click();
  await expect(page.getByRole('heading', { name: '登录控制台' })).toBeVisible();
  await expect(page.getByText('动态口令已启用，请重新登录', { exact: true })).toBeVisible();
  await page.getByLabel('用户名', { exact: true }).fill('browser-admin');
  await page.getByLabel('密码', { exact: true }).fill('browser-test-password-2026');
  await page.getByRole('button', { name: '登录控制台' }).click();
  await expect(page.getByRole('heading', { name: '系统概览', exact: true })).toBeVisible();
  await openPasswordPage();
  await expect(totpPanel.getByText('动态口令已开启')).toBeVisible();
  await page.route('**/totp/close', async (route) => {
    if (failNextTotpClose) {
      failNextTotpClose = false;
      await route.abort('failed');
      return;
    }
    expect(route.request().postDataJSON()).toEqual({ password: 'browser-test-password-2026', code: '654321' });
    expect(route.request().headers()['x-csrf-token']).toBeTruthy();
    reportedTotpEnabled = false;
    await route.fulfill({ json: { code: 0, msg: '动态口令已关闭，请重新登录' } });
  });
  failNextTotpClose = true;
  await totpPanel.getByLabel('当前密码').fill('browser-test-password-2026');
  await totpPanel.getByLabel('当前动态口令').fill('654321');
  page.once('dialog', (dialog) => dialog.accept());
  await totpPanel.getByRole('button', { name: '关闭动态口令' }).click();
  await expect(totpPanel.getByRole('alert')).toContainText('关闭结果未确认');
  await expect(totpPanel.getByRole('button', { name: '重新检查动态口令状态' })).toBeFocused();
  await page.reload();
  await expect(totpPanel.getByText('动态口令已开启')).toBeVisible();
  await totpPanel.getByLabel('当前密码').fill('browser-test-password-2026');
  await totpPanel.getByLabel('当前动态口令').fill('654321');
  page.once('dialog', (dialog) => dialog.accept());
  await totpPanel.getByRole('button', { name: '关闭动态口令' }).click();
  await expect(page.getByRole('heading', { name: '登录控制台' })).toBeVisible();
  await expect(page.getByText('动态口令已关闭，请重新登录', { exact: true })).toBeVisible();
  await page.getByLabel('用户名', { exact: true }).fill('browser-admin');
  await page.getByLabel('密码', { exact: true }).fill('browser-test-password-2026');
  await page.getByRole('button', { name: '登录控制台' }).click();
  await expect(page.getByRole('heading', { name: '系统概览', exact: true })).toBeVisible();
  await openPasswordPage();
  await expect(page.getByRole('heading', { name: '修改密码', exact: true, level: 1 })).toBeVisible();
  failNextTotpBind = true;
  await totpPanel.getByLabel('当前密码').fill('browser-test-password-2026');
  await totpPanel.getByRole('button', { name: '开启动态口令' }).click();
  await totpPanel.getByLabel('认证器中的 6 位动态口令').fill('123456');
  await totpPanel.getByRole('button', { name: '完成绑定' }).click();
  await expect(totpPanel.getByRole('alert')).toContainText('绑定结果未确认');
  await expect(totpPanel.getByRole('button', { name: '重新检查动态口令状态' })).toBeVisible();
  await expect(totpPanel.getByRole('button', { name: '完成绑定' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: '修改密码', exact: true, level: 1 })).toBeVisible();
  await expect(totpPanel.getByRole('button', { name: '开启动态口令' })).toBeVisible();
  malformedTotpBindResponse = true;
  await totpPanel.getByLabel('当前密码').fill('browser-test-password-2026');
  await totpPanel.getByRole('button', { name: '开启动态口令' }).click();
  await totpPanel.getByLabel('认证器中的 6 位动态口令').fill('123456');
  await totpPanel.getByRole('button', { name: '完成绑定' }).click();
  await expect(totpPanel.getByRole('alert')).toContainText('绑定结果未确认');
  await expect(totpPanel.getByRole('button', { name: '重新检查动态口令状态' })).toBeFocused();
  await page.reload();
  await expect(page.getByRole('heading', { name: '修改密码', exact: true, level: 1 })).toBeVisible();
  await expect(totpPanel.getByRole('button', { name: '开启动态口令' })).toBeVisible();
  for (const width of [768, 375]) {
    await page.setViewportSize({ width, height: 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  const passwordPanel = page.locator('section[aria-labelledby="set-password-title"]');
  const currentPassword = passwordPanel.getByLabel('当前密码');
  const newPassword = passwordPanel.getByLabel('新密码', { exact: true });
  const confirmPassword = passwordPanel.getByLabel('确认新密码');
  const newPasswordValue = '  browser-new-password-2026!  ';
  await currentPassword.fill('incorrect-password-2026');
  await newPassword.fill('short');
  await confirmPassword.fill('short');
  await page.getByRole('button', { name: '更新密码' }).click();
  await expect(page.getByRole('alert')).toContainText('12–72 个 UTF-8 字节');
  expect(passwordChangePayload).toBeUndefined();
  await newPassword.fill(newPasswordValue);
  await confirmPassword.fill('different-password-2026!');
  await page.getByRole('button', { name: '更新密码' }).click();
  await expect(page.getByRole('alert')).toContainText('两次输入的新密码不一致');
  expect(passwordChangePayload).toBeUndefined();
  await confirmPassword.fill(newPasswordValue);
  await page.getByRole('button', { name: '更新密码' }).click();
  await expect(page.getByRole('alert')).toContainText('当前密码错误');
  await expect(page.getByRole('heading', { name: '修改密码', exact: true, level: 1 })).toBeVisible();
  expect(passwordChangePayload).toEqual({ currentPassword: 'incorrect-password-2026', password: newPasswordValue });
  await currentPassword.fill('browser-test-password-2026');
  await page.getByRole('button', { name: '更新密码' }).click();
  await expect(page.getByRole('heading', { name: '登录控制台' })).toBeVisible();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByText('密码已更新，请重新登录', { exact: true })).toBeVisible();
  expect(passwordChangePayload).toEqual({ currentPassword: 'browser-test-password-2026', password: newPasswordValue });
  await page.getByLabel('用户名', { exact: true }).fill('browser-admin');
  await page.getByLabel('密码', { exact: true }).fill('browser-test-password-2026');
  await page.getByRole('button', { name: '登录控制台' }).click();
  await expect(page.getByRole('alert')).toContainText('用户名或密码错误');
  await page.getByLabel('密码', { exact: true }).fill(newPasswordValue);
  await page.getByRole('button', { name: '登录控制台' }).click();
  await expect(page.getByRole('heading', { name: '系统概览', exact: true })).toBeVisible();
  await page.getByRole('link', { name: '登录安全' }).click();
  await captchaToggle.uncheck();
  await page.getByRole('button', { name: '保存登录设置' }).click();
  await expect(page.locator('.notice[role="status"]')).toContainText('登录设置已保存');
  let mockCaptchaEnabled = false;
  let rejectLoginForCaptcha = false;
  await page.route('**/verifycode', async (route) => {
    if (!mockCaptchaEnabled) {
      await route.fallback();
      return;
    }
    await route.fulfill({ status: 200, headers: { 'content-type': 'image/svg+xml', 'x-captcha-enabled': '1' }, body: '<svg xmlns="http://www.w3.org/2000/svg" width="140" height="48"><path d="M1 1L2 2"/></svg>' });
  });
  await page.route('**/login', async (route) => {
    if (rejectLoginForCaptcha && route.request().method() === 'POST') {
      rejectLoginForCaptcha = false;
      await route.fulfill({ status: 401, contentType: 'application/json', json: { code: -1, msg: '验证码错误或已过期，请刷新后重试', reason: 'INVALID_CAPTCHA' } });
      return;
    }
    await route.fallback();
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: '账户菜单' }).click();
  await page.getByRole('menuitem', { name: '退出登录' }).click();
  await expect(page.getByRole('heading', { name: '登录控制台' })).toBeVisible();
  await expect(page.getByLabel('图形验证码')).toHaveCount(0);
  mockCaptchaEnabled = true;
  rejectLoginForCaptcha = true;
  await page.getByLabel('用户名', { exact: true }).fill('browser-admin');
  await page.getByLabel('密码', { exact: true }).fill(newPasswordValue);
  await page.getByRole('button', { name: '登录控制台' }).click();
  await expect(page.getByRole('alert')).toContainText('验证码错误或已过期');
  await expect(page.getByLabel('图形验证码')).toBeVisible();
  await expect(page.locator('img[alt="登录验证码"]')).toBeVisible();
  const captchaInputBox = await page.getByLabel('图形验证码').boundingBox();
  const captchaImageBox = await page.locator('img[alt="登录验证码"]').boundingBox();
  expect(captchaInputBox && captchaImageBox).not.toBeNull();
  const captchaOverlap = Math.min(captchaInputBox!.y + captchaInputBox!.height, captchaImageBox!.y + captchaImageBox!.height)
    - Math.max(captchaInputBox!.y, captchaImageBox!.y);
  expect(captchaOverlap).toBeGreaterThan(20);
  expect((await context.request.get('/api/v1/session')).status()).toBe(401);
  expect((await context.request.get('/quicklogin')).status()).toBe(400);
  expect(errors).toEqual([]);
});

test('record tool pages render and submit against mocked DNS APIs', async ({ page, context }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const login = await context.request.post('/login', { data: { username: 'browser-admin', password: '  browser-new-password-2026!  ' } });
  expect(login.ok()).toBeTruthy();

  const domain = { id: 1, name: 'example.com', accountName: '阿里云', accountType: 'aliyun', recordCount: 2 };
  const records = [
    { id: '11', name: 'www', type: 'A', value: '1.1.1.1', line: 'default', ttl: 600, mx: null, weight: 10, remark: null, status: 1 },
    { id: '12', name: 'mail', type: 'A', value: '2.2.2.2', line: 'default', ttl: 600, mx: null, weight: 20, remark: null, status: 1 },
  ];
  const json = (payload: unknown) => ({ status: 200, contentType: 'application/json', json: payload });

  await page.route('**/api/v1/dns/domains?*', (route) => route.fulfill(json({ code: 0, total: 1, items: [domain] })));
  await page.route('**/api/v1/dns/domains/1', (route) => route.fulfill(json({ code: 0, domain })));
  await page.route('**/api/v1/dns/domains/1/lines', (route) => route.fulfill(json({
    code: 0, lines: [{ id: 'default', name: '默认', parent: null }], minTtl: 600, groups: true, weightConfig: true,
  })));
  await page.route('**/api/v1/dns/domains/1/records?*', (route) => route.fulfill(json({ code: 0, total: 2, items: records })));
  await page.route('**/api/v1/dns/domains/1/weight-subdomains?*', (route) => route.fulfill(json({
    code: 0, total: 1, items: [{ subdomain: 'www.example.com', rr: 'www', type: 'A', line: 'default', count: 2, enabled: true }],
  })));
  await page.route('**/api/v1/dns/domains/1/record-logs?*', (route) => route.fulfill(json({
    code: 0, supported: true, total: 1, items: [{ time: '2026-01-01 10:00:00', action: '添加解析' }],
  })));
  await page.route('**/api/v1/dns/domains/1/record-groups', (route) => route.fulfill(json({
    code: 0, items: [{ id: '100', name: '生产', count: 2 }],
  })));
  await page.route('**/api/v1/dns/domains/1/records/group', (route) => route.fulfill(json({ code: 0, moved: 1 })));
  await page.route('**/api/v1/dns/domains/1/records/batch-edit', (route) => route.fulfill(json({ code: 0, success: 1, failed: 0, errors: [] })));
  await page.route('**/api/v1/dns/domains/1/records/batch-add', (route) => route.fulfill(json({
    code: 0, added: 1, failed: 0, errors: [], results: [{ index: 0, ok: true }],
  })));
  await page.route('**/api/v1/dns/domains/1/weights', (route) => route.fulfill(json({ code: 0, updated: 1 })));

  await page.goto('/record');
  await expect(page.getByRole('heading', { level: 1, name: '解析管理' })).toBeVisible();
  await expect(page.getByText('请先在顶部选择域名，再管理解析记录。')).toBeVisible();
  await expect(page.getByRole('link', { name: '返回域名列表' })).toHaveCount(0);
  await page.getByLabel('选择域名').selectOption('1');
  await expect(page.getByRole('heading', { name: '解析记录', level: 2 })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'www', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: '返回域名列表' })).toHaveCount(0);

  await page.goto('/record/batchadd/1');
  await expect(page.getByRole('heading', { level: 1, name: '批量添加' })).toBeVisible();
  await page.getByLabel('记录行').fill('www 1.1.1.1');
  await page.getByRole('button', { name: '批量添加', exact: true }).click();
  await expect(page.locator('.notice[role="status"]')).toContainText('批量添加完成：成功 1 条');
  await expect(page.getByRole('heading', { name: '逐行结果' })).toBeVisible();

  await page.goto('/record/batchedit/1');
  await expect(page.getByRole('heading', { level: 1, name: '批量修改', exact: true })).toBeVisible();
  await page.getByLabel('选择 www').check();
  await page.getByLabel('新记录值').fill('3.3.3.3');
  await page.getByRole('button', { name: '应用修改' }).click();
  await expect(page.locator('.notice[role="status"]')).toContainText('批量修改完成：成功 1 条');

  await page.goto('/record/log/1');
  await expect(page.getByRole('heading', { level: 1, name: '服务日志' })).toBeVisible();
  await expect(page.getByRole('cell', { name: '添加解析' })).toBeVisible();

  await page.goto('/record/weight/1');
  await expect(page.getByRole('heading', { level: 1, name: '权重配置', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'www.example.com' })).toBeVisible();
  await page.getByRole('button', { name: '设置权重' }).click();
  await expect(page.getByRole('heading', { name: '设置权重 · www.example.com' })).toBeVisible();
  await expect(page.getByLabel('www 权重')).toHaveValue('10');
  await page.getByRole('button', { name: '保存权重' }).click();
  await expect(page.locator('.notice[role="status"]')).toContainText('已保存权重配置');

  await page.goto('/record/groups/1');
  await expect(page.getByRole('heading', { level: 1, name: '记录分组' })).toBeVisible();
  await expect(page.getByRole('cell', { name: '生产' })).toBeVisible();
  await page.getByLabel('选择 www').check();
  await page.getByRole('button', { name: '移动分组' }).click();
  const groupDialog = page.getByRole('dialog', { name: '移动记录到分组' });
  await expect(groupDialog).toBeVisible();
  await groupDialog.getByLabel('目标分组').selectOption('100');
  await groupDialog.getByRole('button', { name: '移动到「生产」' }).click();
  await expect(page.locator('.notice[role="status"]')).toContainText('已移动 1 条解析记录');

  await page.goto('/record/search');
  await expect(page.getByRole('heading', { level: 1, name: '记录搜索' })).toBeVisible();
  await page.getByRole('searchbox', { name: '记录值' }).fill('1.1.1.1');
  await page.getByRole('button', { name: '开始搜索' }).click();
  await expect(page.getByText('找到 1 条记录')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'example.com', exact: true })).toBeVisible();

  await page.goto('/record/smartparse');
  await expect(page.getByRole('heading', { level: 1, name: '智能添加' })).toBeVisible();
  await page.getByLabel('解析数据').fill('www 1.1.1.1');
  await page.getByRole('button', { name: '解析预览' }).click();
  await expect(page.getByRole('heading', { name: '添加预览' })).toBeVisible();
  await page.getByRole('button', { name: '确认添加 1 条' }).click();
  await expect(page.locator('.notice[role="status"]')).toContainText('批量添加完成：成功 1 条');

  expect(errors).toEqual([]);
});

test('defaults language and color scheme to the browser', async ({ browser }) => {
  const fallback = await browser.newContext({ locale: 'nl-NL' });
  const fallbackPage = await fallback.newPage();
  const fallbackErrors: string[] = [];
  fallbackPage.on('pageerror', (error) => fallbackErrors.push(error.message));
  await fallbackPage.goto('/login');
  await expect(fallbackPage.locator('html')).toHaveAttribute('lang', 'en');
  await expect(fallbackPage.getByRole('heading', { level: 1, name: 'Sign in' })).toBeVisible();
  await expect(fallbackPage.getByRole('button', { name: 'Switch theme' })).toBeVisible();
  await expect(fallbackPage.locator('html')).toHaveAttribute('data-skin', 'classic');
  expect(fallbackErrors).toEqual([]);
  await fallback.close();

  const dark = await browser.newContext({ locale: 'zh-CN', colorScheme: 'dark' });
  const darkPage = await dark.newPage();
  await darkPage.goto('/login');
  await expect(darkPage.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await darkPage.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark');
  await expect(darkPage.getByRole('button', { name: '切换到亮色' })).toBeVisible();
  await darkPage.getByRole('button', { name: '切换到亮色' }).click();
  await expect(darkPage.locator('html')).toHaveAttribute('data-theme', 'light');
  await darkPage.reload();
  await expect(darkPage.locator('html')).toHaveAttribute('data-theme', 'light');
  await darkPage.getByRole('button', { name: '切换到暗色' }).click();
  await expect(darkPage.locator('html')).toHaveAttribute('data-theme', 'dark');
  await dark.close();
});
