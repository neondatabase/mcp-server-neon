import { describe, expect, it } from 'vitest';
import { renderProjectPickerHtml } from '../oauth/project-picker-page';
import type { ProjectPickerProps } from '../oauth/project-picker-page';

const projects = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `proj-${String(index)}`,
    name: `Project ${String(index)}`,
  }));

const props = (overrides: Partial<ProjectPickerProps>): ProjectPickerProps => ({
  clientName: 'Cursor',
  signedInAs: 'user@example.com',
  state: 'a'.repeat(32),
  search: '',
  listing: {
    kind: 'loaded',
    groups: [
      {
        kind: 'organization',
        id: 'org-1',
        name: 'Acme',
        projects: projects(2),
        truncated: false,
      },
    ],
  },
  ...overrides,
});

describe('renderProjectPickerHtml', () => {
  it('lists projects under their organization, with Approve as the default button', () => {
    const html = renderProjectPickerHtml(props({}));

    expect(html).toContain('id="project-group-0">Acme</p>');
    expect(html).toContain('name="projectId" value="proj-1" required');
    expect(html).not.toContain('role="search"');
    expect(html.indexOf('value="approve"')).toBeLessThan(
      html.indexOf('value="cancel"'),
    );
  });

  it('offers search when an organization has more projects than it shows', () => {
    const html = renderProjectPickerHtml(
      props({
        listing: {
          kind: 'loaded',
          groups: [
            {
              kind: 'organization',
              id: 'org-1',
              name: 'Acme',
              projects: projects(3),
              truncated: true,
            },
          ],
        },
      }),
    );

    expect(html).toContain('role="search"');
    expect(html).toContain('Showing the first 100 projects.');
  });

  it('escapes the client, names, IDs, and the search term', () => {
    const html = renderProjectPickerHtml(
      props({
        clientName: '<b>x</b>',
        search: '"><script>alert(1)</script>',
        listing: {
          kind: 'loaded',
          groups: [
            {
              kind: 'shared',
              id: 'shared',
              name: '<i>org</i>',
              projects: [{ id: 'p"><x', name: '<img src=x>' }],
              truncated: false,
            },
          ],
        },
      }),
    );

    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x>');
    expect(html).not.toContain('<b>x</b>');
    expect(html).not.toContain('<i>org</i>');
    expect(html).toContain('&lt;i&gt;org&lt;/i&gt;');
    expect(html).toContain('value="p&quot;&gt;&lt;x"');
  });

  it('points an account without projects to Change access, with nothing to approve', () => {
    const html = renderProjectPickerHtml(
      props({ listing: { kind: 'loaded', groups: [] } }),
    );

    expect(html).toContain('user@example.com has no Neon projects yet.');
    expect(html).not.toContain('name="projectMode"');
    expect(html).not.toContain('value="approve"');
    expect(html).toContain(
      'value="change" formnovalidate>Change access</button>',
    );
  });

  it('puts Change access after Approve and Cancel, so Enter still approves', () => {
    const html = renderProjectPickerHtml(props({}));

    expect(html.indexOf('value="cancel"')).toBeLessThan(
      html.indexOf('value="change"'),
    );
  });

  it('says when a search matches nothing, without offering all projects', () => {
    const html = renderProjectPickerHtml(
      props({ search: 'nope', listing: { kind: 'loaded', groups: [] } }),
    );

    expect(html).toContain('No projects match “nope”.');
    expect(html).not.toContain('name="projectMode"');
    expect(html).not.toContain('value="approve"');
    expect(html).toContain('Clear search');
  });

  it('asks for a reload when the listing failed, and only offers Cancel', () => {
    const html = renderProjectPickerHtml(
      props({ listing: { kind: 'failed' } }),
    );

    expect(html).toContain('Neon could not list your projects.');
    expect(html).not.toContain('value="approve"');
    expect(html).toContain('value="cancel"');
  });

  it('marks the choice invalid with the error', () => {
    const html = renderProjectPickerHtml(
      props({ fieldError: 'Choose a project.' }),
    );

    expect(html).toContain('id="project-error" role="alert">Choose a project.');
    expect(html).toContain(
      'value="proj-0" required aria-describedby="project-error" aria-invalid="true"',
    );
  });
});
