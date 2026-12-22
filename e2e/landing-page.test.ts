import { expect, test } from '@playwright/test';

test.describe('Landing page', () => {
  test('offers optional role creation and a read-only URL pinned to one project and role', async ({
    baseURL,
    context,
    page,
    request,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/mcp');
    await page.getByRole('link', { name: 'Set up read-only SQL' }).click();
    const guide = page.getByRole('article', { name: 'Read-only setup' });
    await expect(guide.getByRole('heading')).toBeInViewport();

    const creation = guide.locator('details');
    const prompt = creation.locator('pre');
    await expect(prompt).toBeHidden();
    const nameRule = /63 characters.*ASCII letter or underscore.*app-reader/u;
    await expect(guide.getByText(nameRule)).toBeVisible();
    await expect(guide.getByText(/SELECT session_user/u)).toBeVisible();

    const url = guide
      .locator('.code-block')
      .filter({ hasText: /^https?:\/\//u });

    await url.getByRole('button', { name: 'Copy' }).click();
    await expect(url.getByRole('button', { name: 'Copied' })).toBeVisible();

    const copied = await page.evaluate(async () =>
      navigator.clipboard.readText(),
    );

    expect(copied).toBe(
      `${baseURL}/mcp?readonly=true&projectId=example-project&roleName=app_reader&category=querying`,
    );

    await creation.locator('summary').click();
    await expect(prompt).toBeVisible();
    await expect(prompt).toContainText('access: "read_only"');
    await expect(prompt).toContainText('Wait for my explicit approval');

    const markdown = await request.get('/mcp.md');
    const body = await markdown.text();
    expect(body).toContain(copied);
    expect(body.split(copied)[0]).toMatch(nameRule);
    expect(body).toContain(await prompt.textContent());

    const preview = await request.get(
      `/api/list-tools${new URL(copied).search}`,
    );

    expect(await preview.json()).toMatchObject({
      readOnly: true,
      grant: {
        projectId: 'example-project',
        roleName: 'app_reader',
        scopes: ['querying'],
      },
      tools: expect.arrayContaining([
        expect.objectContaining({ name: 'run_sql' }),
      ]),
    });
  });

  test('opens the linked client and supports keyboard navigation through its tabs and panel', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/mcp#install-chatgpt');

    const chatgpt = page.getByRole('tab', { name: 'ChatGPT' });
    const claude = page.getByRole('tab', { name: 'Claude Code' });
    const claudePanel = page.getByRole('tabpanel', { name: 'Claude Code' });

    await expect(chatgpt).toHaveAttribute('aria-selected', 'true');
    await expect(chatgpt).toBeInViewport();
    await expect(page.getByRole('tabpanel', { name: 'ChatGPT' })).toBeVisible();
    await expect(claudePanel).toBeHidden();

    await chatgpt.press('Home');
    await expect(claude).toBeFocused();
    await claude.press('ArrowRight');
    const cursor = page.getByRole('tab', { name: 'Cursor' });
    await expect(cursor).toBeFocused();
    await expect(page).toHaveURL(/#install-cursor$/u);
    await expect(
      page.getByRole('tabpanel', { name: 'Cursor' }).getByRole('link', {
        name: 'Open in Cursor',
      }),
    ).toHaveAttribute(
      'href',
      /^cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?/u,
    );

    await cursor.press('End');
    const other = page.getByRole('tab', { name: 'Other clients' });
    await expect(other).toBeFocused();
    await expect(other).toBeInViewport();
    await other.press('ArrowRight');
    await expect(claude).toBeFocused();
    await expect(claude).toHaveAttribute('aria-selected', 'true');

    const y = await page.evaluate(() => scrollY);
    await page.keyboard.press('ArrowDown');
    await expect
      .poll(async () => page.evaluate(() => scrollY))
      .toBeGreaterThan(y);
    await expect(claude).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(claudePanel).toBeFocused();
  });

  test('keeps the tool category shareable through links and manual toggles', async ({
    page,
  }) => {
    await page.goto('/mcp#tools-projects');
    const projects = page.locator('#tools-projects');
    const branches = page.locator('#tools-branches');
    await expect(projects).toHaveAttribute('open', '');

    await page
      .getByRole('article', { name: 'Limit access' })
      .getByRole('link', { name: 'branches', exact: true })
      .click();

    await expect(page).toHaveURL(/#tools-branches$/u);
    await expect(branches).toHaveAttribute('open', '');
    await expect(branches.locator('summary')).toBeInViewport();
    await expect(projects).not.toHaveAttribute('open');

    await branches.locator('summary').click();
    await expect(page).toHaveURL(/#tools$/u);
    await projects.locator('summary').press('Enter');
    await expect(page).toHaveURL(/#tools-projects$/u);
    await page.reload();
    await expect(projects).toHaveAttribute('open', '');
    await expect(branches).not.toHaveAttribute('open');
  });

  test('updates the sticky heading as the document scrolls and leaves the URL alone', async ({
    page,
  }) => {
    await page.goto('/mcp');
    const heading = page.locator('.sheet-head');
    await expect(heading.getByText('Installation guide')).toBeVisible();

    await page
      .getByRole('article', { name: 'Limit access' })
      .evaluate((part) => {
        part.scrollIntoView({ behavior: 'instant' });
      });

    await expect(heading.getByText('Limit access')).toBeVisible();

    await page.waitForTimeout(500);
    await expect(page).toHaveURL(/\/mcp$/u);
  });

  test('shares the mobile client a reader chooses, not the part they scroll to', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/mcp?category=docs');

    await page
      .getByRole('article', { name: 'Installation guide' })
      .evaluate((part) => {
        part.scrollIntoView({ behavior: 'instant' });
      });

    await expect(page).toHaveURL(/\/mcp\?category=docs$/u);
    await page.getByRole('tab', { name: 'Cursor' }).click();
    await expect(page).toHaveURL(/\?category=docs#install-cursor$/u);
    await page.reload();
    await expect(page.getByRole('tabpanel', { name: 'Cursor' })).toBeVisible();

    const access = page
      .getByRole('navigation', { name: 'Parts' })
      .getByRole('link', { name: 'Limit access' });

    await access.click();
    await expect(access).toHaveAttribute('aria-current', 'location');
    await expect(
      page.getByRole('heading', { name: 'Limit access' }),
    ).toBeInViewport();
    await expect(page).toHaveURL(/\?category=docs#access$/u);
  });

  test('copies the deployment URL and the exact highlighted install command', async ({
    baseURL,
    context,
    page,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/mcp');

    const serverUrl = new URL('/mcp', baseURL).href;

    const clipboard = async () =>
      page.evaluate(async () => navigator.clipboard.readText());

    const url = page.getByRole('group', { name: 'MCP server URL' });
    await expect(url.getByText(serverUrl)).toBeVisible();
    await url.getByRole('button', { name: 'Copy MCP server URL' }).click();
    await expect(url.getByRole('button', { name: 'Copied' })).toBeVisible();
    await expect.poll(clipboard).toBe(serverUrl);

    const panel = page.getByRole('tabpanel', { name: 'Claude Code' });
    const command = `claude mcp add --transport http "neon" '${serverUrl}'`;
    await expect(panel.locator('pre code')).toHaveText(command);
    await panel.getByRole('button', { name: 'Copy', exact: true }).click();
    await expect.poll(clipboard).toBe(command);
  });

  test.describe('with JavaScript disabled', () => {
    test.use({
      javaScriptEnabled: false,
      viewport: { width: 390, height: 844 },
    });

    test('follows the visual focus order and keeps client instructions reachable', async ({
      page,
    }) => {
      await page.goto('/mcp');
      await page.keyboard.press('Tab');

      await expect(
        page.getByRole('link', { name: 'Neon', exact: true }),
      ).toBeFocused();
      await expect(
        page.getByRole('button', { name: 'Copy MCP server URL' }),
      ).toBeHidden();
      await expect(
        page.getByRole('heading', { name: 'Claude Code', exact: true }),
      ).toBeVisible();

      await page
        .getByRole('navigation', { name: 'MCP clients' })
        .getByRole('link', { name: 'Other clients' })
        .click();

      await expect(page).toHaveURL(/#install-other$/u);
      await expect(
        page.getByRole('heading', { name: 'Other clients' }),
      ).toBeInViewport();
    });
  });
});
