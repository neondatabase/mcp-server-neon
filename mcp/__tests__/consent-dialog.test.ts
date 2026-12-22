import type { NeonSecretsMode } from '@neon/tools';
import { describe, expect, it } from 'vitest';
import { DEFAULT_GRANT } from '../utils/grant-context';
import {
  buildConsentView,
  COLLAPSE_ABOVE,
  renderConsentHtml,
  visibleToolCount,
  type ConsentClientIdentity,
} from '../oauth/consent-dialog';

describe('buildConsentView', () => {
  it('shows all projects and all categories when the resource has no query', () => {
    const view = buildConsentView({
      grant: DEFAULT_GRANT,
      writeChecked: true,
    });

    expect(view.project.kind).toBe('all');
    expect(view.categories.kind).toBe('all');
    expect(view.writeChecked).toBe(true);
    expect(
      view.tools.some((tool) => tool.title === 'Search Neon resources'),
    ).toBe(true);
    expect(view.tools.some((tool) => tool.title === 'Create project')).toBe(
      true,
    );
  });

  it('lists the project and named categories from the grant', () => {
    const view = buildConsentView({
      grant: {
        projectId: 'proj-123',
        scopes: ['querying', 'schema'],
      },
      writeChecked: true,
    });

    expect(view.project).toEqual({ kind: 'one', projectId: 'proj-123' });
    expect(view.categories).toEqual({
      kind: 'subset',
      labels: ['Querying', 'Schema'],
    });
    expect(
      view.tools.some((tool) => tool.title === 'Search Neon resources'),
    ).toBe(false);
    expect(
      view.tools.some((tool) => tool.title === 'Get Database Tables'),
    ).toBe(true);
  });

  it('keeps write-only tools in the catalog when writes are off', () => {
    const view = buildConsentView({
      grant: DEFAULT_GRANT,
      writeChecked: false,
    });

    expect(view.writeChecked).toBe(false);
    expect(view.tools.some((tool) => tool.title === 'Create project')).toBe(
      false,
    );
  });

  it('describes an empty category list without a project as search, fetch, send_feedback, and list_incidents only', () => {
    const view = buildConsentView({
      grant: { projectId: null, scopes: [] },
      writeChecked: true,
    });

    expect(view.categories.kind).toBe('none');
    expect(view.tools.map((tool) => tool.name).sort()).toEqual([
      'fetch',
      'list_incidents',
      'search',
      'send_feedback',
    ]);
  });

  it('describes an empty category list with a project as send_feedback and list_incidents only', () => {
    const view = buildConsentView({
      grant: { projectId: 'proj-123', scopes: [] },
      writeChecked: true,
    });

    expect(view.tools.map((tool) => tool.name)).toEqual([
      'send_feedback',
      'list_incidents',
    ]);
  });

  it('does not collapse when hidden write tools alone cross the threshold', () => {
    const readView = buildConsentView({
      grant: { projectId: 'proj-123', scopes: ['data_api'] },
      writeChecked: false,
    });
    const writeView = buildConsentView({
      grant: { projectId: 'proj-123', scopes: ['data_api'] },
      writeChecked: true,
    });
    expect(visibleToolCount(readView)).toBeLessThanOrEqual(COLLAPSE_ABOVE);
    expect(visibleToolCount(writeView)).toBeGreaterThan(COLLAPSE_ABOVE);
  });
});

const toolSection = (html: string) =>
  /data-tool-content>(?<tools>[\s\S]*?)<\/section>/u.exec(html)?.groups
    ?.tools ?? '';

const renderSecretsPreview = (secrets: NeonSecretsMode) =>
  renderConsentHtml({
    client: {
      client_name: 'Cursor',
      redirect_uris: ['http://127.0.0.1:1/callback'],
    },
    identity: { kind: 'registered' },
    redirectUri: 'http://127.0.0.1:1/callback',
    state: 'abc',
    mode: 'editable',
    writeChecked: true,
    showWriteControl: true,
    grant: DEFAULT_GRANT,
    formState: {
      projectMode: 'all',
      projectId: '',
      roleName: '',
      categories: ['branches', 'realtime'],
      writeChecked: true,
      secrets,
    },
  });

describe('renderConsentHtml', () => {
  const client = {
    client_name: 'Cursor',
    redirect_uris: ['http://127.0.0.1:1/callback'],
  };

  const renderFor = ({
    identity = { kind: 'registered' },
    redirectUri = 'https://cursor.com/oauth/callback',
    clientOverrides = {},
  }: {
    identity?: ConsentClientIdentity;
    redirectUri?: string;
    clientOverrides?: Partial<{
      client_name: string;
      client_uri: string;
      redirect_uris: string[];
    }>;
  } = {}) =>
    renderConsentHtml({
      client: {
        client_name: 'Cursor',
        client_uri: 'https://cursor.com',
        redirect_uris: [
          'http://127.0.0.1:1/callback',
          'https://cursor.com/oauth/callback',
        ],
        ...clientOverrides,
      },
      identity,
      redirectUri,
      state: 'abc',
      mode: 'confirmation',
      writeChecked: false,
      showWriteControl: false,
      grant: DEFAULT_GRANT,
    });

  it('links to setup without passing OAuth state or replacing consent', () => {
    for (const html of [renderFor(), renderSecretsPreview('none')]) {
      expect(html).toContain(
        'href="/mcp#read-only" target="_blank" rel="noopener noreferrer"',
      );
    }
  });

  it("summarizes this request's redirect host and keeps every registered URL behind App details", () => {
    const html = renderFor();

    expect(html).toContain(
      '<summary><span class="app-details-title">App details</span><span class="client-summary">Returns to cursor.com</span></summary>',
    );
    expect(html).toContain('<details class="client-verify">');
    expect(html).not.toContain('<details class="client-verify" open>');
    expect(html).toContain('https://cursor.com');
    expect(html).toContain('http://127.0.0.1:1/callback');
    expect(html).toContain('https://cursor.com/oauth/callback');
    expect(html).not.toContain('<span class="client-local-note">');
  });

  it.each([
    'http://127.0.0.1:54321/callback',
    'http://localhost:54321/callback',
    'http://[::1]:54321/callback',
  ])(
    'notes that a loopback redirect %s returns to an app on this computer',
    (redirectUri) => {
      const html = renderFor({ redirectUri });

      expect(html).toMatch(
        /<span class="client-summary">Returns to an app on this computer \([^)]+:54321\)<\/span>/,
      );
      expect(html).toContain(
        '<span class="client-local-note">Continue only if you started this sign-in from an app on this computer.</span>',
      );
    },
  );

  it('shows the host that published a metadata document without claiming the app is verified', () => {
    const html = renderFor({
      identity: { kind: 'metadata-document', host: 'claude.ai' },
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      clientOverrides: {
        client_name: 'Claude',
        client_uri: 'https://claude.ai',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      },
    });

    expect(html).toContain('Connect Claude to Neon');
    expect(html).toContain(
      '<p class="client-identity">App identity published at <strong>claude.ai</strong></p>',
    );
    expect(html).not.toContain('Unverified');
  });

  it('shows no identity line for a registered client, whatever name it registered, and names where it returns', () => {
    const html = renderFor({
      redirectUri: 'https://attacker.example/cb',
      clientOverrides: {
        client_name: 'Claude',
        client_uri: 'https://claude.ai',
        redirect_uris: ['https://attacker.example/cb'],
      },
    });

    expect(html).toContain('Connect Claude to Neon');
    expect(html).not.toContain('<p class="client-identity">');
    expect(html).toContain('Returns to attacker.example');
  });

  it('escapes the metadata document host', () => {
    const html = renderFor({
      identity: { kind: 'metadata-document', host: '<b>x</b>' },
    });

    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });

  it('shows non-web client URIs as text instead of links', () => {
    const html = renderFor({
      redirectUri: 'cursor://oauth/callback',
      clientOverrides: {
        client_uri: 'javascript:alert(1)',
        redirect_uris: ['cursor://oauth/callback'],
      },
    });

    expect(html).toContain('javascript:alert(1)');
    expect(html).not.toContain('href="javascript:alert(1)"');
  });

  it('shows a custom-scheme redirect in full, not just its host', () => {
    const html = renderFor({
      redirectUri: 'cursor://anysphere.cursor-mcp/oauth/callback',
      clientOverrides: {
        redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback'],
      },
    });

    expect(html).toContain(
      '<span class="client-summary">Returns to cursor://anysphere.cursor-mcp/oauth/callback</span>',
    );
  });

  it('escapes a project id that looks like HTML', () => {
    const html = renderConsentHtml({
      client,
      identity: { kind: 'registered' },
      redirectUri: 'http://127.0.0.1:1/callback',
      state: 'abc',
      mode: 'confirmation',
      writeChecked: false,
      showWriteControl: false,
      grant: {
        projectId: '<script>alert(1)</script>',
        scopes: ['querying'],
      },
    });

    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
  });

  it('shows a pinned Postgres role and withholds connection strings', () => {
    const render = (roleName?: string) =>
      renderConsentHtml({
        client,
        identity: { kind: 'registered' },
        redirectUri: 'http://127.0.0.1:1/callback',
        state: 'abc',
        mode: 'confirmation',
        writeChecked: true,
        showWriteControl: false,
        grant: {
          projectId: null,
          scopes: null,
          ...(roleName ? { roleName } : {}),
        },
      });

    const pinned = render('mcp_pinned_reader');
    expect(pinned).toContain('<dt>Postgres role:</dt>');
    expect(pinned).toContain('mcp_pinned_reader');
    expect(pinned).not.toContain('Get connection string');

    const unpinned = render();
    expect(unpinned).not.toContain('Postgres role:');
    expect(unpinned).toContain('Get connection string');
  });

  it('renders confirmation without editors, including for a writable URL', () => {
    const html = renderConsentHtml({
      client,
      identity: { kind: 'registered' },
      redirectUri: 'http://127.0.0.1:1/callback',
      state: 'abc',
      mode: 'confirmation',
      writeChecked: true,
      showWriteControl: false,
      grant: {
        projectId: 'proj-123',
        scopes: ['querying'],
      },
    });

    expect(html).toContain('proj-123');
    expect(html).toContain('Querying');
    expect(html).toContain('Read and write');
    expect(html).toContain('<h2>Requested access</h2>');
    expect(html).not.toContain('<h3>Project</h3>');
    expect(html).not.toContain('class="scope-checkbox"');
    expect(html).not.toContain('name="projectMode"');
    expect(html).not.toContain('name="category"');
    expect(html).toContain(
      'To change this access, update the connection URL and authorize again.',
    );
    expect(html).toContain('name="action" value="cancel"');
    expect(html).toContain('formnovalidate');
    expect(html).not.toContain('history.replaceState');
  });

  it('renders editable project, category, and write controls', () => {
    const html = renderConsentHtml({
      client,
      identity: { kind: 'registered' },
      redirectUri: 'http://127.0.0.1:1/callback',
      state: 'abc',
      mode: 'editable',
      writeChecked: true,
      showWriteControl: true,
      grant: DEFAULT_GRANT,
    });

    expect(html).toContain(
      'var ALWAYS = {"search":true,"fetch":true,"send_feedback":true,"list_incidents":true};',
    );
    expect(html).toContain('name="projectMode"');
    expect(html).not.toContain('Next, sign in to Neon');
    expect(html).toContain('<h2>Choose access</h2>');
    expect(html).toContain('class="project-id" hidden');
    expect(html).toContain('name="category"');
    expect(html).toContain('data-category-select-all');
    expect(html).toContain('data-category-clear-all');
    expect(html).toContain('>Clear all</button>');
    expect(html).not.toContain(
      'With all projects selected, Search and Fetch remain available.',
    );
    expect(html).toContain('Read and write');
    expect(html).toContain(
      '<input type="hidden" name="scopes" value="read" />',
    );
    expect(html).toContain(
      'Allow changes through tools in the selected project scope and categories shown above.',
    );
    expect(html).toContain('src="/images/consent/neon.svg"');
    expect(html).toContain('>Included tools</button>');
    expect(html).toContain('is-collapsed');
    expect(html).toContain('147 tools available');
    expect(html).toContain('data-tool-content');
    expect(html).toContain('data-category-disclosure');
    expect(html).toContain(
      'data-category-summary>13/13 selected · 147 tools available</span>',
    );
    expect(html).toContain('choice-categories');
    expect(html).not.toMatch(/\.check-grid\s*\{[^}]*overflow-y/);
    expect(html).toMatch(/\.card-body\s*\{[^}]*overflow-y:\s*auto/);
    expect(html).toMatch(
      /\.check-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2/,
    );
    expect(html).toMatch(
      /<header class="consent-header">[\s\S]*?<div class="card-body"/,
    );
    expect(html).not.toContain('history.replaceState');
  });

  it('disables the project ID field when All projects is selected', () => {
    const html = renderConsentHtml({
      client,
      identity: { kind: 'registered' },
      redirectUri: 'http://127.0.0.1:1/callback',
      state: 'abc',
      mode: 'editable',
      writeChecked: true,
      showWriteControl: true,
      grant: DEFAULT_GRANT,
    });
    const input = html.match(
      /<input\b[^>]*name="projectId"[^>]*>|<input\b[\s\S]*?name="projectId"[\s\S]*?>/,
    );
    expect(input?.[0]).toContain('disabled');
    expect(html).toMatch(/data-project-id-help[^>]*hidden/);
  });

  it('enables the project ID field for One project', () => {
    const html = renderConsentHtml({
      client,
      identity: { kind: 'registered' },
      redirectUri: 'http://127.0.0.1:1/callback',
      state: 'abc',
      mode: 'editable',
      writeChecked: true,
      showWriteControl: true,
      grant: DEFAULT_GRANT,
      formState: {
        projectMode: 'one',
        projectId: 'proj-123',
        roleName: '',
        categories: [],
        writeChecked: true,
        secrets: 'setup',
      },
    });
    const input = html.match(
      /<input\b[^>]*name="projectId"[^>]*>|<input\b[\s\S]*?name="projectId"[\s\S]*?>/,
    );
    expect(input?.[0]).toBeDefined();
    expect(input?.[0]).not.toContain('disabled');
  });

  it('omits Read and write when the OAuth ceiling is read-only', () => {
    const html = renderConsentHtml({
      client,
      identity: { kind: 'registered' },
      redirectUri: 'http://127.0.0.1:1/callback',
      state: 'abc',
      mode: 'editable',
      writeChecked: false,
      showWriteControl: false,
      grant: DEFAULT_GRANT,
    });

    expect(html).toContain('Read only');
    expect(html).not.toContain('class="scope-checkbox"');
    expect(html).toContain('name="scopes" value="read"');
  });

  it('shows a project ID field error', () => {
    const html = renderConsentHtml({
      client,
      identity: { kind: 'registered' },
      redirectUri: 'http://127.0.0.1:1/callback',
      state: 'abc',
      mode: 'editable',
      writeChecked: false,
      showWriteControl: true,
      grant: DEFAULT_GRANT,
      fieldError: {
        field: 'projectId',
        message: 'Enter the project ID this connection should use.',
      },
      formState: {
        projectMode: 'one',
        projectId: '',
        roleName: '',
        categories: ['querying', 'schema'],
        writeChecked: false,
        secrets: 'setup',
      },
    });

    expect(html).toContain('Enter the project ID this connection should use.');
    expect(html).toContain(
      '<input type="hidden" name="scopes" value="read" disabled />',
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('autofocus');
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-category-summary>2/13 selected · ');
  });

  it('renders an empty optional Postgres role field on editable consent', () => {
    const html = renderConsentHtml({
      client,
      identity: { kind: 'registered' },
      redirectUri: 'http://127.0.0.1:1/callback',
      state: 'abc',
      mode: 'editable',
      writeChecked: false,
      showWriteControl: true,
      grant: DEFAULT_GRANT,
    });
    const input = html.match(/<input\b[^>]*name="roleName"[^>]*>/);

    expect(input?.[0]).toContain('value=""');
    expect(input?.[0]).not.toContain('disabled');
    expect(html).toContain('Role name (optional)');
    expect(html).toMatch(
      /<details class="choice choice-role" data-role-disclosure>/,
    );
    expect(html).toContain('data-role-summary>Database owner<');
    expect(html).toContain('Get connection string');
  });

  it('omits the Postgres role field on a confirmation', () => {
    const html = renderConsentHtml({
      client,
      identity: { kind: 'registered' },
      redirectUri: 'http://127.0.0.1:1/callback',
      state: 'abc',
      mode: 'confirmation',
      writeChecked: false,
      showWriteControl: false,
      grant: { ...DEFAULT_GRANT, roleName: 'app_reader' },
    });

    expect(html).not.toContain('name="roleName"');
    expect(html).toContain('Postgres role:');
    expect(html).toContain('app_reader');
  });

  it('keeps an escaped role value and its error after a rejected submission', () => {
    const html = renderConsentHtml({
      client,
      identity: { kind: 'registered' },
      redirectUri: 'http://127.0.0.1:1/callback',
      state: 'abc',
      mode: 'editable',
      writeChecked: false,
      showWriteControl: true,
      grant: DEFAULT_GRANT,
      fieldError: { field: 'roleName', message: 'Enter one Postgres role.' },
      formState: {
        projectMode: 'all',
        projectId: '',
        roleName: '"><script>x</script>',
        categories: ['querying'],
        writeChecked: false,
        secrets: 'setup',
      },
    });
    const input = html.match(/<input\b[^>]*name="roleName"[^>]*>/);

    expect(input?.[0]).toContain(
      'value="&quot;&gt;&lt;script&gt;x&lt;/script&gt;"',
    );
    expect(input?.[0]).toContain('aria-invalid="true"');
    expect(html).toContain('id="role-name-error" role="alert"');
    expect(html).toContain('data-role-disclosure open>');
    expect(html).not.toContain('<script>x</script>');
  });

  it('drops Get connection string from the preview when a role is entered', () => {
    const render = (roleName: string) =>
      renderConsentHtml({
        client,
        identity: { kind: 'registered' },
        redirectUri: 'http://127.0.0.1:1/callback',
        state: 'abc',
        mode: 'editable',
        writeChecked: true,
        showWriteControl: true,
        grant: DEFAULT_GRANT,
        formState: {
          projectMode: 'all',
          projectId: '',
          roleName,
          categories: ['querying', 'branches'],
          writeChecked: true,
          secrets: 'setup',
        },
      });
    const tools = (html: string) =>
      html.match(/data-tool-content>([\s\S]*?)<\/section>/)?.[1] ?? '';

    expect(tools(render(''))).toContain('Get connection string');
    expect(tools(render('app_reader'))).not.toContain('Get connection string');
    expect(tools(render('app_reader'))).toContain('Run SQL');
  });

  it('checks the selected secrets choice and drops secret-only tools from the preview under none', () => {
    const setup = renderSecretsPreview('setup');
    const none = renderSecretsPreview('none');

    expect(setup).toContain(
      '<input type="radio" name="secrets" value="setup" checked',
    );
    expect(setup).toContain(
      '<input type="radio" name="secrets" value="all" aria-describedby',
    );
    expect(setup).toContain('***redacted***');
    expect(toolSection(setup)).toContain('Get connection string');
    expect(renderSecretsPreview('all')).toContain(
      '<input type="radio" name="secrets" value="all" checked',
    );
    expect(none).toContain(
      '<input type="radio" name="secrets" value="none" checked',
    );
    expect(toolSection(none)).not.toContain('Get connection string');
    expect(toolSection(none)).toContain('List roles');
  });

  it.each([
    [DEFAULT_GRANT, true, '<dd>Setup credentials</dd>'],
    [DEFAULT_GRANT, false, '<dd>No secrets</dd>'],
    [
      { ...DEFAULT_GRANT, secrets: 'all' as const },
      true,
      '<dd>All secrets</dd>',
    ],
    [
      { ...DEFAULT_GRANT, secrets: 'none' as const },
      true,
      '<dd>No secrets</dd>',
    ],
  ])(
    'states whether a confirmation shows secrets (%o, writes %s)',
    (grant, writeChecked, expected) => {
      const html = renderConsentHtml({
        client,
        identity: { kind: 'registered' },
        redirectUri: 'http://127.0.0.1:1/callback',
        state: 'abc',
        mode: 'confirmation',
        writeChecked,
        showWriteControl: false,
        grant,
      });

      expect(html).toContain(expected);
    },
  );
});
