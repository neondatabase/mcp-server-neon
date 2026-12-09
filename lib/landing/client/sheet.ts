/** Keep the address shareable as the reader moves between sheets. */
export const syncPartAddress = (
  sheet: HTMLElement,
  first: HTMLElement | undefined,
  barHeight: number,
): void => {
  const { hash, pathname, search } = location;

  if (barHeight > 0 && scrollY === 0) {
    if (hash) {
      history.replaceState(history.state, '', pathname + search);
    }

    return;
  }

  // A bare URL starts on the desktop installation sheet or on the mobile cover.
  if (
    !hash &&
    sheet === first &&
    (barHeight === 0 || sheet.getBoundingClientRect().top > barHeight + 2)
  ) {
    return;
  }

  if (hash && sheet.querySelector(`#${CSS.escape(hash.slice(1))}`)) {
    return;
  }

  // The section URL already opens the first tab. Other clients need their own link.
  const client = sheet.querySelector<HTMLAnchorElement>(
    '.tab[aria-selected="true"]:not(:first-child)',
  );

  const next = client?.hash ?? `#${sheet.id}`;

  if (hash !== next) {
    history.replaceState(history.state, '', next);
  }
};

type ScrollState = {
  part?: HTMLElement;
  timer?: ReturnType<typeof setTimeout>;
};

/** Keep the sticky navigation and the shareable URL in sync with document scroll. */
export const partTracking = (syncAddress: typeof syncPartAddress): void => {
  const root = document.documentElement;
  const sheets = [...document.querySelectorAll<HTMLElement>('.sheet')];
  const partStrip = document.querySelector<HTMLElement>('.bar');
  const partLinks = partStrip?.querySelectorAll<HTMLAnchorElement>('a') ?? [];
  const head = document.querySelector<HTMLElement>('.sheet-head');
  const state: ScrollState = {};

  const follow = (): void => {
    const line =
      Math.max(partStrip?.offsetHeight ?? 0, head?.offsetHeight ?? 0) + 2;

    const here =
      sheets.findLast((sheet) => sheet.getBoundingClientRect().top <= line) ??
      sheets.at(0);

    if (here !== undefined && here !== state.part) {
      state.part = here;
      root.dataset.part = here.id;

      for (const link of partLinks) {
        link.setAttribute(
          'aria-current',
          link.hash === `#${here.id}` ? 'location' : 'false',
        );
      }
    }
  };

  globalThis.addEventListener(
    'scroll',
    () => {
      follow();
      clearTimeout(state.timer);
      state.timer = setTimeout(() => {
        if (state.part) {
          syncAddress(state.part, sheets.at(0), partStrip?.offsetHeight ?? 0);
        }
      }, 150);
    },
    { passive: true },
  );
  globalThis.addEventListener('resize', follow);
  follow();
};

/** Native summary activation fires a click, including for Enter and Space. */
export const trackToolGroupToggles = (): void => {
  for (const group of document.querySelectorAll<HTMLDetailsElement>(
    '.tool-group',
  )) {
    group.querySelector('summary')?.addEventListener('click', () => {
      const hash = `#${group.id}`;

      if (!group.open || location.hash === hash) {
        history.replaceState(history.state, '', group.open ? '#tools' : hash);
      }
    });
  }
};

/** An address names one category. Open it before the browser scrolls to its link. */
export const toolGroups = (): void => {
  const groups = [
    ...document.querySelectorAll<HTMLDetailsElement>('.tool-group'),
  ];

  const groupAt = (hash: string): HTMLDetailsElement | undefined =>
    groups.find((group) => `#${group.id}` === hash);

  const show = (group: HTMLDetailsElement): boolean => {
    const changed = groups.some((other) => other.open !== (other === group));

    for (const other of groups) {
      other.open = other === group;
    }

    return changed;
  };

  const open = (behavior: ScrollBehavior): void => {
    const group = groupAt(location.hash);

    if (group && show(group)) {
      group.scrollIntoView({ behavior });
    }
  };

  for (const link of document.querySelectorAll<HTMLAnchorElement>(
    'a[href^="#tools-"]',
  )) {
    link.addEventListener('click', (event) => {
      const group = groupAt(link.hash);

      const modified =
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;

      if (group && !event.defaultPrevented && event.button === 0 && !modified) {
        show(group);
      }
    });
  }

  globalThis.addEventListener('hashchange', () => {
    open('auto');
  });

  open('instant');
};
