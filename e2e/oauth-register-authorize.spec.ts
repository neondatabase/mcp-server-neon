import { test, expect } from '@playwright/test';
import type {
  APIRequestContext,
  BrowserContext,
  Page,
  Response as PlaywrightResponse,
} from '@playwright/test';
import { z } from 'zod';
import {
  authorizePath,
  capture,
  registerClient,
  VALID_REGISTER_PAYLOAD,
} from './oauth-helpers';

test.describe('OAuth register and authorize contract', () => {
  test('registered client is accepted by authorize route', async ({
    request,
  }) => {
    const registerBody = await registerClient(request);
    expect(registerBody.client_id).toBeTruthy();
    expect(registerBody.client_secret).toBeTruthy();

    const authorizeResponse = await request.get('/api/authorize', {
      params: {
        response_type: 'code',
        client_id: registerBody.client_id,
        redirect_uri: VALID_REGISTER_PAYLOAD.redirect_uris[0],
        scope: 'read write',
        state: 'e2e-state',
      },
      maxRedirects: 0,
    });

    expect(authorizeResponse.status()).toBe(200);
    expect(authorizeResponse.headers()['x-frame-options']).toBe('DENY');
    expect(authorizeResponse.headers()['content-security-policy']).toBe(
      "frame-ancestors 'none'",
    );
  });

  for (const redirectUri of [
    'https://client.example/callback',
    'claude://claude.ai/oauth/callback',
    'http://hermes.cobaltweb.dev/callback',
  ]) {
    test(`scalar redirect ${redirectUri} registers and authorizes`, async ({
      request,
    }) => {
      const registerResponse = await request.post('/api/register', {
        data: {
          ...VALID_REGISTER_PAYLOAD,
          redirect_uris: redirectUri,
        },
      });
      const registerBody: {
        client_id: string;
        redirect_uris: string[];
      } = await registerResponse.json();

      expect(registerResponse.status()).toBe(200);
      expect(registerBody.redirect_uris).toEqual([redirectUri]);

      const authorizeResponse = await request.get('/api/authorize', {
        params: {
          response_type: 'code',
          client_id: registerBody.client_id,
          redirect_uri: redirectUri,
          scope: 'read write',
          state: 'e2e-state',
        },
        maxRedirects: 0,
      });
      expect(authorizeResponse.status()).toBe(200);
    });
  }

  test('register with no read-only headers keeps Read and write checked by default', async ({
    request,
  }) => {
    const registerBody = await registerClient(request);

    const authorizeResponse = await request.get('/api/authorize', {
      params: {
        response_type: 'code',
        client_id: registerBody.client_id,
        redirect_uri: VALID_REGISTER_PAYLOAD.redirect_uris[0],
        scope: 'read write',
        state: 'e2e-state',
      },
      maxRedirects: 0,
    });

    expect(authorizeResponse.status()).toBe(200);
    const body = await authorizeResponse.text();
    expect(body).toMatch(/class="scope-checkbox"[\s\S]*?checked/);
  });

  test('register x-read-only=true defaults Read and write to unchecked on authorize', async ({
    request,
  }) => {
    const registerBody = await registerClient(request, {
      'x-read-only': 'true',
    });

    const authorizeResponse = await request.get('/api/authorize', {
      params: {
        response_type: 'code',
        client_id: registerBody.client_id,
        redirect_uri: VALID_REGISTER_PAYLOAD.redirect_uris[0],
        scope: 'read write',
        state: 'e2e-state',
      },
      maxRedirects: 0,
    });

    expect(authorizeResponse.status()).toBe(200);
    const body = await authorizeResponse.text();
    const writeCheckbox = body.match(
      /<input\s+type="radio"\s+name="scopes"\s+value="write"[\s\S]*?\/>/,
    )?.[0];
    expect(writeCheckbox).toBeTruthy();
    expect(writeCheckbox).not.toContain('checked');
  });

  test('parameterized resource is a fixed confirmation', async ({
    request,
  }) => {
    const registerBody = await registerClient(request);
    const resource =
      'https://mcp.neon.tech/mcp?projectId=proj-e2e&category=querying&readonly=true';

    const authorizeResponse = await request.get('/api/authorize', {
      params: {
        response_type: 'code',
        client_id: registerBody.client_id,
        redirect_uri: VALID_REGISTER_PAYLOAD.redirect_uris[0],
        scope: 'read write',
        state: 'e2e-state',
        resource,
      },
      maxRedirects: 0,
    });

    expect(authorizeResponse.status()).toBe(200);
    const body = await authorizeResponse.text();
    expect(body).toContain('proj-e2e');
    expect(body).toContain('Querying');
    expect(body).toContain(
      'To change this access, update the connection URL and authorize again.',
    );
    expect(body).not.toContain('class="scope-checkbox"');
    expect(body).not.toContain('name="projectMode"');
  });

  test('resource readonly=false stays writable despite registration x-read-only', async ({
    request,
  }) => {
    const registerBody = await registerClient(request, {
      'x-read-only': 'true',
    });
    const resource = 'https://mcp.neon.tech/mcp?readonly=false';

    const authorizeResponse = await request.get('/api/authorize', {
      params: {
        response_type: 'code',
        client_id: registerBody.client_id,
        redirect_uri: VALID_REGISTER_PAYLOAD.redirect_uris[0],
        scope: 'read write',
        state: 'e2e-state',
        resource,
      },
      maxRedirects: 0,
    });

    expect(authorizeResponse.status()).toBe(200);
    const body = await authorizeResponse.text();
    expect(body).toContain('Read and write');
    expect(body).not.toContain('class="scope-checkbox"');
    expect(body).not.toContain('name="projectMode"');
  });

  test('toggling Read and write hides write tools on the editable default grant', async ({
    page,
    request,
  }) => {
    const registerBody = await registerClient(request);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: registerBody.client_id,
      redirect_uri: VALID_REGISTER_PAYLOAD.redirect_uris[0],
      scope: 'read write',
      state: 'e2e-toggle',
      resource: 'https://mcp.neon.tech/mcp',
    });

    await page.goto(`/api/authorize?${params.toString()}`);

    const checkbox = page.locator('.scope-checkbox');
    await expect(checkbox).toBeChecked();
    await page.locator('[data-category-disclosure] summary').click();
    const show = page.getByRole('button', { name: 'Included tools' });
    if (await show.isVisible()) {
      await show.click();
    }
    await expect(page.locator('[data-access-mode]')).toHaveText(
      'Read and write',
    );

    await page.getByRole('radio', { name: 'Read only', exact: true }).check();
    await expect(page.locator('[data-access-mode]')).toHaveText('Read only');
    await expect(page.locator('[data-write-tool]').first()).toBeHidden();

    await checkbox.check();
    await expect(page.locator('[data-write-tool]').first()).toBeVisible();
  });

  test('expanded tool list keeps Approve fixed at 720px height', async ({
    page,
    request,
  }) => {
    const registerBody = await registerClient(request);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: registerBody.client_id,
      redirect_uri: VALID_REGISTER_PAYLOAD.redirect_uris[0],
      scope: 'read write',
      state: 'e2e-scroll',
    });

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`/api/authorize?${params.toString()}`);
    await page.locator('[data-category-disclosure] summary').click();
    await page.getByRole('button', { name: 'Included tools' }).click();
    const approve = page.getByRole('button', {
      name: 'Approve',
    });
    await expect(approve).toBeInViewport();
    await expect(page.locator('[data-tool-content]')).toHaveCSS(
      'overflow-y',
      'visible',
    );
    const bodyOverflows = await page
      .locator('.card-body')
      .evaluate((element) => element.scrollHeight > element.clientHeight + 1);
    expect(bodyOverflows).toBe(true);
    await approve.focus();
    await expect(approve).toBeFocused();
  });

  test('Cancel sends access_denied to the client redirect', async ({
    page,
    request,
  }) => {
    const registerBody = await registerClient(request);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: registerBody.client_id,
      redirect_uri: VALID_REGISTER_PAYLOAD.redirect_uris[0],
      scope: 'read write',
      state: 'e2e-cancel',
    });
    await page.goto(`/api/authorize?${params.toString()}`);
    const responsePromise = page.waitForResponse(
      (res) =>
        res.request().method() === 'POST' &&
        res.url().includes('/api/authorize'),
    );
    await page.getByRole('button', { name: 'Cancel' }).click();
    const response = await responsePromise;
    expect(response.status()).toBe(303);
    const location = response.headers()['location'] ?? '';
    expect(location).toContain('error=access_denied');
    expect(location).toContain('state=e2e-cancel');
    expect(
      location.startsWith(`${VALID_REGISTER_PAYLOAD.redirect_uris[0]}?`),
    ).toBe(true);
  });

  // Codex's client metadata document registers portless loopback callbacks
  // and authorizes with the port its listener got, on IPv4 or IPv6.
  for (const host of ['127.0.0.1', '[::1]']) {
    test(`ephemeral-port redirect on ${host} comes back unchanged`, async ({
      page,
      request,
    }) => {
      const client = await registerClient(
        request,
        {},
        {
          ...VALID_REGISTER_PAYLOAD,
          redirect_uris: [
            'http://127.0.0.1/callback',
            'http://localhost/callback',
          ],
        },
      );
      const redirectUri = `http://${host}:61678/callback`;
      await page.goto(
        authorizePath(client, {
          state: 'e2e-ephemeral',
          redirect_uri: redirectUri,
        }),
      );
      const responsePromise = page.waitForResponse(
        (res) =>
          res.request().method() === 'POST' &&
          res.url().includes('/api/authorize'),
      );
      await page.getByRole('button', { name: 'Cancel' }).click();
      const response = await responsePromise;
      expect(response.status()).toBe(303);
      const header = response.headers()['location'];
      expect(header).toBeTruthy();
      const location = new URL(header ?? '');
      expect(`${location.origin}${location.pathname}`).toBe(redirectUri);
      expect(location.searchParams.get('error')).toBe('access_denied');
    });
  }

  test('Cancel from an empty one-project form still redirects', async ({
    page,
    request,
  }) => {
    const registerBody = await registerClient(request);
    await page.goto(
      authorizePath(registerBody, { state: 'e2e-cancel-empty-project' }),
    );
    await page.getByText('One project', { exact: true }).click();
    const responsePromise = page.waitForResponse(
      (res) =>
        res.request().method() === 'POST' &&
        res.url().includes('/api/authorize'),
    );
    await page.getByRole('button', { name: 'Cancel' }).click();
    const response = await responsePromise;
    expect(response.status()).toBe(303);
    expect(response.headers()['location'] ?? '').toContain(
      'error=access_denied',
    );
  });

  test('Cancel after a Postgres role validation error still redirects', async ({
    page,
    request,
  }) => {
    const registerBody = await registerClient(request);
    await page.goto(
      authorizePath(registerBody, { state: 'e2e-cancel-after-error' }),
    );
    await page.locator('[data-role-disclosure] summary').click();
    await page.locator('input[name="roleName"]').fill('app-reader');
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.locator('#role-name-error')).toBeVisible();
    const responsePromise = page.waitForResponse(
      (res) =>
        res.request().method() === 'POST' &&
        res.url().includes('/api/authorize'),
    );
    await page.getByRole('button', { name: 'Cancel' }).click();
    const response = await responsePromise;
    expect(response.status()).toBe(303);
    expect(response.headers()['location'] ?? '').toContain(
      'error=access_denied',
    );
  });

  test('two tabs for one client keep independent cookies', async ({
    page,
    context,
    request,
  }) => {
    const client = await registerClient(request);
    await page.goto(
      authorizePath(client, {
        state: 'tab-one',
        resource: 'https://mcp.neon.tech/mcp?projectId=proj-one',
      }),
    );
    const pageTwo = await context.newPage();
    await pageTwo.goto(
      authorizePath(client, {
        state: 'tab-two',
        resource: 'https://mcp.neon.tech/mcp?projectId=proj-two',
      }),
    );
    await expect(page.getByText('proj-one')).toBeVisible();
    await expect(pageTwo.getByText('proj-two')).toBeVisible();
    const cookies = await context.cookies();
    const txCookies = cookies.filter((cookie) =>
      cookie.name.startsWith('neon_mcp_at_'),
    );
    expect(txCookies.length).toBeGreaterThanOrEqual(2);
    await pageTwo.close();
  });

  test('forged write POST on a read-only request is rejected', async ({
    page,
    request,
  }) => {
    const client = await registerClient(request);
    await page.goto(
      authorizePath(client, { scope: 'read', state: 'e2e-forge' }),
    );
    const state = await page.locator('input[name="state"]').inputValue();
    const cookie = (await page.context().cookies())
      .map((item) => `${item.name}=${item.value}`)
      .join('; ');
    const body = new URLSearchParams();
    body.append('state', state);
    body.append('action', 'approve');
    body.append('projectMode', 'all');
    body.append('scopes', 'read');
    body.append('scopes', 'write');
    const response = await request.post('/api/authorize', {
      headers: {
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      data: body.toString(),
    });
    expect(response.status()).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: 'invalid_scope',
    });
  });

  test('unsigned consent state is rejected with a restart message', async ({
    request,
  }) => {
    const state = Buffer.from(
      JSON.stringify({
        responseType: 'code',
        clientId: 'client-123',
        redirectUri: VALID_REGISTER_PAYLOAD.redirect_uris[0],
        scope: ['read', 'write'],
        state: 'old',
      }),
    ).toString('base64');
    const response = await request.post('/api/authorize', {
      form: {
        state,
        action: 'approve',
      },
    });
    expect(response.status()).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: 'invalid_request',
      error_description:
        'This authorization request expired or is invalid. Start authorization again from your client.',
    });
  });

  test('authorize on 127.0.0.1 redirects to the callback host', async ({
    request,
  }) => {
    const client = await registerClient(request);
    const path = authorizePath(client, { state: 'e2e-host' });
    const port = process.env.E2E_PORT ?? '3100';
    const response = await request.get(`http://127.0.0.1:${port}${path}`, {
      maxRedirects: 0,
    });
    expect(response.status()).toBe(302);
    const location = new URL(response.headers()['location'] ?? '');
    expect(location.origin).toBe(`http://localhost:${port}`);
    expect(location.pathname).toBe('/api/authorize');
    expect(location.searchParams.get('state')).toBe('e2e-host');
    expect(location.searchParams.get('redirect_uri')).toBe(
      VALID_REGISTER_PAYLOAD.redirect_uris[0],
    );
    expect(response.headers()['set-cookie'] ?? '').not.toContain(
      'neon_mcp_at_',
    );
  });

  test('unknown client is rejected by authorize route', async ({ request }) => {
    const authorizeResponse = await request.get('/api/authorize', {
      params: {
        response_type: 'code',
        client_id: 'missing-client-id',
        redirect_uri: VALID_REGISTER_PAYLOAD.redirect_uris[0],
        scope: 'read write',
        state: 'e2e-state',
      },
    });

    expect(authorizeResponse.status()).toBe(400);
    const body = (await authorizeResponse.json()) as {
      error: string;
      error_description: string;
    };
    expect(body.error).toBe('invalid_client');
    expect(body.error_description).toContain('Invalid client ID');
  });
});

/**
 * The project picker: the whole browser flow for a one-project connection: consent, sign-in at
 * the upstream fixture, the project picker, and the hand-off to the client.
 * The fixture account is chosen with the `e2e_user` cookie (see
 * upstream-fixture.ts).
 */
const [CLIENT_CALLBACK] = VALID_REGISTER_PAYLOAD.redirect_uris;

const NATIVE_PAYLOAD = {
  ...VALID_REGISTER_PAYLOAD,
  client_name: 'E2E Desktop App',
  redirect_uris: ['e2e-app://oauth/callback'],
};

const signInAs = async (context: BrowserContext, account: string) => {
  await context.addCookies([
    { name: 'e2e_user', value: account, domain: '127.0.0.1', path: '/' },
  ]);
};

// Nothing listens on the client's loopback redirect, so the test reads where
// the server sent the browser instead of following it.
const clientHandOff = async (page: Page) => {
  const response = await page.waitForResponse((candidate) => {
    const location: string | undefined = candidate.headers().location;

    return location !== undefined && location.startsWith(`${CLIENT_CALLBACK}?`);
  });

  return new URL(response.headers().location);
};

const openPicker = async (input: {
  readonly page: Page;
  readonly request: APIRequestContext;
  readonly payload?: typeof VALID_REGISTER_PAYLOAD;
}) => {
  const { page, request } = input;
  const client = await registerClient(request, {}, input.payload);

  await page.goto(
    authorizePath(client, {
      redirect_uri: (input.payload ?? VALID_REGISTER_PAYLOAD).redirect_uris[0],
    }),
  );
  await page.getByText('One project', { exact: true }).click();
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.waitForURL('**/api/authorize/project?state=*');

  return client;
};

const neutralState = async (page: Page) => {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  await page.mouse.move(0, 0);
};

test.describe('OAuth project picker', () => {
  test('P2 lists the account’s projects and connects to the one picked', async ({
    page,
    context,
    request,
  }) => {
    await signInAs(context, 'default');
    const client = await openPicker({ page, request });

    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'Choose a project for E2E OAuth Client',
    );
    await expect(page.getByText('Signed in to Neon as')).toContainText(
      'ada@example.com',
    );
    await expect(page.getByRole('group', { name: 'Acme' })).toBeVisible();
    await expect(
      page.getByRole('group', { name: 'Shared with you' }),
    ).toBeVisible();
    await expect(page.getByRole('search')).toHaveCount(0);
    await neutralState(page);
    await capture(page, 'P2-picker-populated');

    await page.getByRole('radio', { name: /storefront/u }).check();

    const handOff = clientHandOff(page);

    await page.getByRole('button', { name: 'Approve' }).click();

    const landed = await handOff;

    expect(landed.searchParams.get('state')).toBe('e2e-state');

    const token = await request.post('/api/token', {
      form: {
        grant_type: 'authorization_code',
        code: z.string().parse(landed.searchParams.get('code')),
        redirect_uri: CLIENT_CALLBACK,
        client_id: client.client_id,
      },
    });

    expect(token.status()).toBe(200);

    const { access_token: accessToken } = z
      .object({ access_token: z.string() })
      .parse(await token.json());

    const tools = await request.post('/mcp', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-11-25',
      },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });

    const listed = await tools.text();

    expect(tools.status()).toBe(200);
    expect(listed).toContain('"run_sql"');
    expect(listed).not.toContain('"list_projects"');
  });

  test('P2 fits a phone screen', async ({ page, context, request }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signInAs(context, 'default');
    await openPicker({ page, request });
    await expect(
      page.getByRole('button', { name: 'Approve' }),
    ).toBeInViewport();
    await neutralState(page);
    await capture(page, 'P2-picker-mobile');
  });

  test('P3 searches a large account on the server', async ({
    page,
    context,
    request,
  }) => {
    await signInAs(context, 'many');
    await openPicker({ page, request });

    await expect(page.getByRole('search')).toBeVisible();
    await expect(
      page.getByText('Showing the first 100 projects. Search to find others.'),
    ).toBeVisible();
    await neutralState(page);
    await capture(page, 'P3-picker-truncated');

    await page.getByRole('searchbox').fill('service 115');
    await page.getByRole('searchbox').press('Enter');
    await expect(
      page.getByRole('radio', { name: /platform service 115/u }),
    ).toBeVisible();
    await expect(page.getByRole('radio')).toHaveCount(1);
    await expect(
      page.getByRole('link', { name: 'Clear search' }),
    ).toBeVisible();
    await neutralState(page);
    await capture(page, 'P3-picker-search');

    await page.getByRole('searchbox').fill('nothing-here');
    await page.getByRole('searchbox').press('Enter');
    await expect(
      page.getByText('No projects match “nothing-here”.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await neutralState(page);
    await capture(page, 'P3-picker-no-results');
  });

  test('P4 sends an account without projects to Change access', async ({
    page,
    context,
    request,
  }) => {
    await signInAs(context, 'empty');
    await openPicker({ page, request });

    await expect(
      page.getByText('new@example.com has no Neon projects yet.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await neutralState(page);
    await capture(page, 'P4-picker-empty');

    await page.getByRole('button', { name: 'Change access' }).click();
    await page.waitForURL('**/api/authorize?*prompt=consent*');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'Connect E2E OAuth Client to Neon',
    );
  });

  test('R1 a returning One project client goes from Neon to the picker', async ({
    page,
    context,
    request,
  }) => {
    await signInAs(context, 'default');

    const client = await openPicker({ page, request });

    await page.getByRole('radio', { name: /storefront/u }).check();

    const firstHandOff = clientHandOff(page);

    await page.getByRole('button', { name: 'Approve' }).click();
    await firstHandOff;

    // The first tab is still failing over to the client's closed loopback port.
    const returning = await context.newPage();
    const seen: string[] = [];

    returning.on('response', (response) => {
      seen.push(
        `${String(response.status())} ${new URL(response.url()).pathname}`,
      );
    });

    await returning.goto(authorizePath(client));
    await returning.waitForURL('**/api/authorize/project?state=*');
    expect(seen).not.toContain('200 /api/authorize');
    await neutralState(returning);
    await capture(returning, 'R1-returning-picker');

    await returning.getByRole('button', { name: 'Change access' }).click();
    await returning.waitForURL('**/api/authorize?*prompt=consent*');
    await expect(returning.getByRole('heading', { level: 1 })).toHaveText(
      'Connect E2E OAuth Client to Neon',
    );
  });

  test('R2 a returning All projects client gets no page of ours', async ({
    page,
    context,
    request,
  }) => {
    await signInAs(context, 'default');

    const client = await registerClient(request);

    await page.goto(authorizePath(client));

    const firstHandOff = clientHandOff(page);

    await page.getByRole('button', { name: 'Approve' }).click();
    await firstHandOff;

    const returning = await context.newPage();
    const responses: PlaywrightResponse[] = [];

    returning.on('response', (response) => {
      responses.push(response);
    });

    const returningHandOff = clientHandOff(returning);

    await returning.goto(authorizePath(client)).catch(() => undefined);

    const landed = await returningHandOff;

    expect(landed.searchParams.get('code')).toBeTruthy();

    const types = await Promise.all(
      responses.map(async (response) => response.headerValue('content-type')),
    );

    expect(
      types.filter((type) => String(type).startsWith('text/html')),
    ).toStrictEqual([]);
  });

  test('R3 prompt=consent shows consent to a returning client', async ({
    page,
    context,
    request,
  }) => {
    await signInAs(context, 'default');

    const client = await registerClient(request);

    await page.goto(authorizePath(client));

    const firstHandOff = clientHandOff(page);

    await page.getByRole('button', { name: 'Approve' }).click();
    await firstHandOff;

    const returning = await context.newPage();

    await returning.goto(authorizePath(client, { prompt: 'consent' }));
    await expect(returning.getByRole('heading', { level: 1 })).toHaveText(
      'Connect E2E OAuth Client to Neon',
    );
  });

  test('P5 asks for a reload when Neon cannot list projects', async ({
    page,
    context,
    request,
  }) => {
    await signInAs(context, 'failing');

    const listing = page.waitForResponse((response) =>
      response.url().includes('/api/authorize/project?'),
    );

    await openPicker({ page, request });

    const listed = await listing;

    expect(listed.status()).toBe(503);
    await expect(
      page.getByText(
        'Neon could not list your projects. Reload the page to try again.',
      ),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await neutralState(page);
    await capture(page, 'P5-picker-error');
  });

  test('P6 refuses a project the account cannot open', async ({
    page,
    context,
    request,
  }) => {
    await signInAs(context, 'default');
    await openPicker({ page, request });

    // A tampered form, or a project deleted since the page loaded.
    await page
      .getByRole('radio', { name: /billing-api/u })
      .evaluate((radio, value) => {
        radio.setAttribute('value', value);
      }, 'gone-00000000');
    await page.getByRole('radio', { name: /billing-api/u }).check();
    await page.getByRole('button', { name: 'Approve' }).click();

    await expect(page.getByRole('alert')).toHaveText(
      'Project gone-00000000 is not available to ada@example.com. Choose another project.',
    );
    await neutralState(page);
    await capture(page, 'P6-picker-unavailable-project');
  });

  test('P7 checks a projectId from the connection URL after sign-in', async ({
    page,
    context,
    request,
  }) => {
    await signInAs(context, 'default');

    const client = await registerClient(request);

    await page.goto(
      authorizePath(client, {
        resource: 'https://mcp.neon.tech/mcp?projectId=typo-00000000',
      }),
    );
    const handOff = clientHandOff(page);

    await page.getByRole('button', { name: 'Approve' }).click();

    const landed = await handOff;

    expect(landed.searchParams.get('error')).toBe('invalid_target');
    expect(landed.searchParams.get('code')).toBeNull();
  });

  test('P7 tells a desktop app’s user which setting is wrong', async ({
    page,
    context,
    request,
  }) => {
    await signInAs(context, 'default');

    const client = await registerClient(request, {}, NATIVE_PAYLOAD);

    await page.goto(
      authorizePath(client, {
        redirect_uri: NATIVE_PAYLOAD.redirect_uris[0],
        resource: 'https://mcp.neon.tech/mcp?projectId=typo-00000000',
      }),
    );
    await page.getByRole('button', { name: 'Approve' }).click();

    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'Couldn’t connect to Neon',
    );
    await expect(
      page.getByText(
        'The project in your connection URL is not available to the Neon account you signed in with.',
      ),
    ).toBeVisible();
    await capture(page, 'P7-invalid-url-project-native');
  });

  test('P8 hands a desktop app its code through the completion page', async ({
    page,
    context,
    request,
  }) => {
    await signInAs(context, 'default');
    await openPicker({ page, request, payload: NATIVE_PAYLOAD });
    await page.getByRole('radio', { name: /analytics/u }).check();
    await page.getByRole('button', { name: 'Approve' }).click();

    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'You’ve approved access to Neon',
    );
    await expect(
      page.getByRole('link', { name: 'Return to your app' }),
    ).toHaveAttribute('href', /^e2e-app:\/\/oauth\/callback\?code=/u);
  });

  test('P9 cancel on the picker tells the client access was denied', async ({
    page,
    context,
    request,
  }) => {
    await signInAs(context, 'default');
    await openPicker({ page, request });

    const handOff = clientHandOff(page);

    await page.getByRole('button', { name: 'Cancel' }).click();

    const landed = await handOff;

    expect(landed.searchParams.get('error')).toBe('access_denied');
    expect(landed.searchParams.get('state')).toBe('e2e-state');
  });
});
