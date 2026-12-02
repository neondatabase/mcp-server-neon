import he from 'he';
import { PROJECTS_PER_GROUP } from '../server/neon-projects';
import type { ProjectGroup } from '../server/neon-projects';
import {
  OAUTH_PAGE_BASE_CSS,
  OAUTH_PAGE_CONNECTION_ICONS,
  OAUTH_PAGE_FONT_LINKS,
} from './page-shell';

export const PROJECT_PICKER_ACTION = '/api/authorize/project';

// Fewer projects than this fit on the page without a search box.
const SEARCH_ABOVE = 10;

export type ProjectListing =
  | { readonly kind: 'loaded'; readonly groups: readonly ProjectGroup[] }
  | { readonly kind: 'failed' };

export type ProjectPickerProps = {
  readonly clientName: string | undefined;
  /** Who signed in upstream: the email, else the account name. */
  readonly signedInAs: string;
  readonly state: string;
  /** The active search, empty when there is none. */
  readonly search: string;
  readonly listing: ProjectListing;
  readonly fieldError?: string;
};

const projectCount = (groups: readonly ProjectGroup[]) =>
  groups.reduce((count, group) => count + group.projects.length, 0);

const showsSearch = (props: ProjectPickerProps) =>
  props.listing.kind === 'loaded' &&
  (props.search !== '' ||
    projectCount(props.listing.groups) > SEARCH_ABOVE ||
    props.listing.groups.some((group) => group.truncated));

const renderSearch = (props: ProjectPickerProps): string => {
  const clear =
    props.search === ''
      ? ''
      : `<a class="clear-search" href="${PROJECT_PICKER_ACTION}?state=${encodeURIComponent(props.state)}">Clear search</a>`;

  return `
      <form method="GET" action="${PROJECT_PICKER_ACTION}" class="search" role="search">
        <input type="hidden" name="state" value="${he.escape(props.state)}" />
        <label for="project-search" class="sr-only">Search projects</label>
        <input id="project-search" type="search" name="search" value="${he.escape(props.search)}" placeholder="Project name or ID" autocomplete="off" spellcheck="false" />
        <button type="submit" class="button button-secondary">Search</button>
      </form>
      ${clear}`;
};

const renderGroup = (input: {
  readonly group: ProjectGroup;
  readonly index: number;
  readonly describedBy: string;
}): string => {
  const { group, index, describedBy } = input;

  const options = group.projects
    .map(
      (project) => `
          <label class="project-option">
            <input type="radio" name="projectId" value="${he.escape(project.id)}" required${describedBy} />
            <span class="project-text">
              <span class="project-name">${he.escape(project.name)}</span>
              <span class="project-id">${he.escape(project.id)}</span>
            </span>
          </label>`,
    )
    .join('');

  const truncated = group.truncated
    ? `<p class="note">Showing the first ${String(PROJECTS_PER_GROUP)} projects. Search to find others.</p>`
    : '';

  // Not a fieldset: a legend sits on the border that separates the groups.
  return `
        <div class="project-group" role="group" aria-labelledby="project-group-${String(index)}">
          <p class="group-name" id="project-group-${String(index)}">${he.escape(group.name)}</p>${options}
          ${truncated}
        </div>`;
};

const renderList = (props: ProjectPickerProps): string => {
  if (props.listing.kind === 'failed') {
    return `<p class="message" role="alert">Neon could not list your projects. Reload the page to try again.</p>`;
  }

  const { groups } = props.listing;

  if (groups.length === 0 && props.search !== '') {
    return `<p class="message">No projects match “${he.escape(props.search)}”.</p>`;
  }

  if (groups.length === 0) {
    return `<p class="message">${he.escape(props.signedInAs)} has no Neon projects yet. Change access to connect to all projects instead.</p>`;
  }

  const error =
    props.fieldError === undefined
      ? ''
      : `<p class="field-error" id="project-error" role="alert">${he.escape(props.fieldError)}</p>`;

  const describedBy =
    props.fieldError === undefined
      ? ''
      : ' aria-describedby="project-error" aria-invalid="true"';

  return `${error}${groups
    .map((group, index) => renderGroup({ group, index, describedBy }))
    .join('')}`;
};

const renderPrimary = (props: ProjectPickerProps): string => {
  if (props.listing.kind === 'failed' || props.listing.groups.length === 0) {
    return '';
  }

  return `<button type="submit" form="project-form" class="button button-primary" name="action" value="approve">Approve</button>`;
};

const PAGE_CSS = `
    html, body { height: 100%; overflow: hidden; }
    body { font-size: 15px; }
    .page { display: flex; align-items: flex-start; justify-content: center; height: 100vh; height: 100dvh; padding: 80px 24px; overflow: clip; }
    .card { display: flex; flex-direction: column; width: 651px; max-width: 100%; max-height: 100%; min-height: 0; overflow: hidden; }
    .picker-header { flex: 0 0 auto; padding: 32px 28px 28px; border-bottom: 1px solid var(--line); }
    h1 { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; margin: 0; font-size: 24px; line-height: 1.375; font-weight: 400; letter-spacing: -0.02em; color: #fff; overflow-wrap: anywhere; }
    .signed-in { margin: 8px 0 0; color: var(--muted); overflow-wrap: anywhere; }
    .signed-in strong { color: var(--text); font-weight: 500; }
    .card-body { min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 20px 28px 28px; scrollbar-width: thin; scrollbar-color: #494b50 transparent; }
    .search { display: flex; gap: 12px; }
    .search input { flex: 1; min-width: 0; height: 40px; padding: 9px 16px; border: 1px solid var(--line); border-radius: 0; background: var(--card); color: #fff; font-size: 16px; }
    .search .button { width: auto; flex-shrink: 0; }
    .clear-search { display: inline-block; margin-top: 12px; color: var(--green); text-underline-offset: 3px; }
    .clear-search:hover { color: #fff; }
    .search + .project-list, .clear-search + .project-list { margin-top: 20px; }
    .project-group { min-width: 0; margin: 0; padding: 0; border: 0; }
    .project-group + .project-group { margin-top: 24px; padding-top: 20px; border-top: 1px dashed var(--line); }
    .group-name { margin: 0 0 4px; color: var(--muted); overflow-wrap: anywhere; }
    .project-option { display: flex; align-items: flex-start; gap: 10px; padding: 8px 0; cursor: pointer; }
    .project-option input { appearance: none; flex-shrink: 0; width: 16px; height: 16px; margin: 3px 0 0; border: 1px solid #494b50; border-radius: 50%; background: #000; cursor: pointer; }
    .project-option input:checked { border: 4px solid #39a57d; background: var(--card); }
    .project-option input[aria-invalid="true"] { border-color: var(--danger); }
    .project-option:hover .project-name { color: #fff; }
    .project-text { display: grid; gap: 2px; min-width: 0; }
    .project-name, .project-id { overflow-wrap: anywhere; }
    .project-id { color: var(--muted); font-size: 14px; }
    .note, .field-error { margin: 8px 0 0; color: var(--muted); font-size: 14px; }
    .field-error { margin: 0 0 16px; color: var(--danger); font-size: 15px; }
    .message { margin: 0; color: var(--text); }
    .card-foot { flex: 0 0 auto; padding: 19px 28px; border-top: 1px solid var(--line); background: var(--card); }
    .card-foot { display: flex; flex-direction: row-reverse; align-items: center; justify-content: space-between; gap: 16px; }
    .actions { display: flex; flex-direction: row-reverse; justify-content: flex-start; gap: 12px; }
    .change-access { padding: 0; border: 0; background: none; color: var(--green); font-size: 15px; text-decoration: underline; text-underline-offset: 3px; }
    .change-access:hover { color: #fff; }
    @media (max-width: 600px) {
      .page { padding: 56px 16px; }
      .picker-header { padding: 24px 20px; }
      .card-body { padding: 16px 20px 24px; }
      .card-foot { padding: 16px 20px; flex-direction: column-reverse; align-items: stretch; }
      .change-access { align-self: flex-start; }
      .actions .button { flex: 1; max-width: 220px; width: auto; }
    }
    @media (max-height: 520px) {
      .page { overflow-y: auto; padding: 16px 8px; }
      .card { max-height: none; }
      .card-body { flex-shrink: 0; overflow: visible; }
    }
    @media (forced-colors: active) {
      .project-option input { appearance: auto; }
    }`;

/** The page that picks the connection's project after the upstream sign-in. */
export const renderProjectPickerHtml = (props: ProjectPickerProps): string => {
  const clientName = he.escape(props.clientName ?? 'your MCP client');
  const title = `Choose a project for ${clientName}`;
  const search = showsSearch(props) ? renderSearch(props) : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  ${OAUTH_PAGE_FONT_LINKS}
  <style>${OAUTH_PAGE_BASE_CSS}${PAGE_CSS}
  </style>
</head>
<body>
  <div class="page">
    <div class="card">
      <header class="picker-header">
        ${OAUTH_PAGE_CONNECTION_ICONS}
        <h1 title="${title}">${title}</h1>
        <p class="signed-in">Signed in to Neon as <strong>${he.escape(props.signedInAs)}</strong></p>
      </header>
      <div class="card-body" tabindex="0" role="region" aria-label="Projects">
        ${search}
        <form method="POST" action="${PROJECT_PICKER_ACTION}" id="project-form" class="project-list">
          <input type="hidden" name="state" value="${he.escape(props.state)}" />
          ${renderList(props)}
        </form>
      </div>
      <div class="card-foot">
        <div class="actions">
          ${renderPrimary(props)}
          <button type="submit" form="project-form" class="button button-secondary" name="action" value="cancel" formnovalidate>Cancel</button>
        </div>
        <button type="submit" form="project-form" class="change-access" name="action" value="change" formnovalidate>Change access</button>
      </div>
    </div>
  </div>
</body>
</html>`;
};
