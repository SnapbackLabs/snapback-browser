import {
  cleanList,
  defineIntegration,
  idCodec,
  known,
  notRunning,
  planByKey,
  restoreByKey,
  splitCsv,
  toHttpUrl,
  unknown,
  type BuildContext,
  type CaptureContext,
  type CaptureItem,
  type DriftReport,
  type LayerPlan,
  type Live,
  type RestoreContext,
} from '@lockethq/snapback-sdk';
import { type OsaError, foregroundApps, openApp, osa, runAppleScript } from '@lockethq/snapback-sdk/macos';

interface Tab {
  url: string;
  title: string;
}
interface Browser {
  app: string;
  tabs: Tab[];
}
interface State {
  browsers: Browser[];
}

// Chromium-family browsers share one AppleScript dictionary; Safari has its own.
const CHROMIUM = [
  'Arc', 'Dia', 'Comet', 'Google Chrome', 'Google Chrome Beta', 'Google Chrome Canary', 'Google Chrome Dev',
  'Brave Browser', 'Microsoft Edge', 'Chromium', 'Vivaldi', 'Opera',
];
const SUPPORTED = [...CHROMIUM, 'Safari'];
const SHORT: Record<string, string> = {
  'Google Chrome': 'Chrome', 'Google Chrome Beta': 'Chrome Beta', 'Google Chrome Canary': 'Chrome Canary',
  'Google Chrome Dev': 'Chrome Dev', 'Brave Browser': 'Brave', 'Microsoft Edge': 'Edge',
};
const short = (app: string): string => SHORT[app] ?? app;

/** Tab ids are app-qualified so the same URL open in two browsers stays
 *  independently toggleable. */
const tabKey = idCodec('tab', ['app', 'url'] as const);

function host(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** Canonicalise a URL for "is this the same tab" comparisons. A page's URL
 *  drifts in trivial ways between capture and restore (trailing slash, empty
 *  `#`, `www.`, scheme/host case); matching raw strings would treat the
 *  still-open tab as missing and reopen a duplicate. */
function normUrl(u: string): string {
  try {
    const x = new URL(u);
    const host = x.hostname.toLowerCase().replace(/^www\./, '');
    const path = x.pathname.replace(/\/+$/, '');
    const hash = x.hash === '#' ? '' : x.hash;
    return `${x.protocol.toLowerCase()}//${host}${x.port ? `:${x.port}` : ''}${path}${x.search}${hash}`;
  } catch {
    return u.trim().replace(/\/+$/, '');
  }
}

const runningBrowsers = (running: string[] | undefined): string[] =>
  SUPPORTED.filter((b) => (running ?? []).includes(b));

/** Read the live tabs of one browser. The `ok` distinction matters: a running
 *  browser whose tabs can't be read must be treated as unknown, never empty,
 *  or restore would reopen every saved tab as a duplicate. */
async function readTabs(app: string): Promise<{ ok: true; tabs: Tab[] } | OsaError> {
  const titleProp = app === 'Safari' ? 'name' : 'title';
  const script =
    osa.preamble +
    'set out to ""\n' +
    `tell application ${osa.str(app)}\n` +
    '  repeat with w in windows\n' +
    '    try\n' +
    '      repeat with t in tabs of w\n' +
    '        try\n' +
    `          set out to out & (URL of t) & ${osa.tab} & (${titleProp} of t) & ${osa.newline}\n` +
    '        end try\n' +
    '      end repeat\n' +
    '    end try\n' +
    '  end repeat\n' +
    'end tell\n' +
    'return out';
  const res = await runAppleScript(script, { timeoutMs: 6000 });
  if (!res.ok) return res;

  const tabs: Tab[] = [];
  for (const line of res.value.split('\n')) {
    const at = line.indexOf('\t');
    if (at === -1) continue;
    const url = line.slice(0, at);
    const title = line.slice(at + 1).trim();
    if (/^https?:/.test(url)) tabs.push({ url, title: title || url });
  }
  return { ok: true, tabs };
}

/** Read several browsers in parallel — each `tell` targets a different app, so
 *  they don't serialise behind one event queue. */
function readAll(apps: string[]): Promise<({ app: string } & ({ ok: true; tabs: Tab[] } | OsaError))[]> {
  return Promise.all(apps.map(async (app) => ({ app, ...(await readTabs(app)) })));
}

async function closeTabs(app: string, tabs: Tab[]): Promise<void> {
  if (tabs.length === 0) return;
  // Walk each window's tabs back-to-front so closing one doesn't reindex the
  // tabs still to check. Exact URL match against the live strings.
  const script =
    `tell application ${osa.str(app)}\n` +
    '  repeat with w in windows\n' +
    '    set i to (count of tabs of w)\n' +
    '    repeat while i > 0\n' +
    '      try\n' +
    `        if (URL of tab i of w) is in ${osa.list(tabs.map((t) => t.url))} then close tab i of w\n` +
    '      end try\n' +
    '      set i to i - 1\n' +
    '    end repeat\n' +
    '  end repeat\n' +
    'end tell';
  await runAppleScript(script, { timeoutMs: 8000 });
}

const item = (app: string, t: Tab, many: boolean): CaptureItem => ({
  id: tabKey.encode({ app, url: t.url }),
  label: t.title,
  sub: many ? `${host(t.url)} · ${short(app)}` : host(t.url),
});

/** URLs from keep/skip ids that belong to `app` (tolerating legacy bare-URL ids). */
function urlsForApp(app: string, ids: string[]): string[] {
  return ids.flatMap((id) => {
    const decoded = tabKey.decode(id);
    if (decoded) return decoded.app === app ? [decoded.url] : [];
    return id.includes('://') ? [id] : [];
  });
}

export default defineIntegration<State>({
  emptyState: { browsers: [] },
  // v2 stored a single browser as `{ app, tabs }`; v3 supports several.
  migrations: {
    2: (v2: { app?: string; tabs?: Tab[] }) =>
      (v2?.app && Array.isArray(v2.tabs) ? { browsers: [{ app: v2.app, tabs: v2.tabs }] } : { browsers: [] }),
  },
  manifest: {
    id: 'sh.snapback.browser',
    name: 'Browser',
    version: '1.0.0',
    schemaVersion: 3,
    by: 'Snapback Labs',
    category: 'Browsers',
    description: 'Open tabs and windows across Chrome, Arc, Brave, Edge and Safari — all running browsers at once.',
    platforms: ['darwin'],
    permissions: ['automation:browser'],
    restorePriority: 1,
    appKey: 'chrome',
    tint: 'blue',
    detectsApps: SUPPORTED,
    layout: [{ x: 3, y: 6, w: 58, h: 88, tint: 'blue' }],
    settings: [
      {
        kind: 'text', key: 'ignoreHosts', label: 'Never capture these sites',
        placeholder: 'bank.com, mail.google.com',
        help: 'Comma-separated hostnames whose tabs are skipped when capturing.',
      },
    ],
    builder: {
      blurb: 'List the tabs you want this context to open.',
      itemNoun: 'tab',
      fields: [
        {
          kind: 'select', key: 'browser', label: 'Open in', default: 'Google Chrome',
          options: [
            { value: 'Google Chrome', label: 'Chrome' },
            { value: 'Safari', label: 'Safari' },
            { value: 'Arc', label: 'Arc' },
            { value: 'Brave Browser', label: 'Brave' },
            { value: 'Microsoft Edge', label: 'Edge' },
          ],
        },
        {
          kind: 'list', key: 'tabs', label: 'Tabs',
          placeholder: 'https://github.com/acme/api',
          help: 'One URL per row — these tabs open on restore.',
        },
      ],
    },
  },
  async capture(ctx: CaptureContext) {
    const results = await readAll(runningBrowsers(ctx.runningApps));
    const failed = results.filter((r): r is { app: string } & OsaError => !r.ok && !r.benign);
    for (const f of failed) {
      console.warn(f.reason === 'permission'
        ? `[browser] ${short(f.app)}: grant Automation access in System Settings › Privacy & Security › Automation.`
        : `[browser] ${short(f.app)} tab capture skipped: ${f.detail}`);
    }

    const ignore = splitCsv(ctx.settings.ignoreHosts).map((h) => h.toLowerCase().replace(/^www\./, ''));
    const ignoreSet = new Set(ignore);
    let browsers = results
      .filter((r): r is { app: string; ok: true; tabs: Tab[] } => r.ok && r.tabs.length > 0)
      .map((r) => ({
        app: r.app,
        tabs: r.tabs.filter((t) =>
          !ignoreSet.has(host(t.url)) && (!ctx.select || ctx.select.includes(tabKey.encode({ app: r.app, url: t.url })))),
      }))
      .filter((b) => b.tabs.length > 0);

    const total = browsers.reduce((n, b) => n + b.tabs.length, 0);
    if (total === 0) {
      if (failed.length > 0) {
        return notRunning({ browsers: [] }, 'capture failed', failed.map((f) => `${short(f.app)}: ${f.detail}`).join('; ').slice(0, 200));
      }
      return notRunning({ browsers: [] }, 'not running', 'no supported browser open');
    }

    const many = browsers.length > 1;
    return {
      payload: { browsers },
      digest: {
        label: many ? 'Browsers' : short(browsers[0].app),
        detail: many ? `${total} tabs, ${browsers.length} browsers` : `${total} tab${total === 1 ? '' : 's'}`,
        sub: many
          ? browsers.map((b) => `${short(b.app)} ${b.tabs.length}`).join(', ')
          : browsers[0].tabs.slice(0, 3).map((t) => t.title).join(', ') || browsers[0].app,
      },
      items: browsers.flatMap((b) => b.tabs.map((t) => item(b.app, t, many))),
    };
  },
  async plan(state: State, ctx: CaptureContext): Promise<LayerPlan> {
    const live = await readAll(runningBrowsers(ctx.runningApps));
    const liveByApp = new Map(live.map((r) => [r.app, r.ok ? known(r.tabs) : unknown<Tab[]>()] as const));
    const savedByApp = new Map(state.browsers.map((b) => [b.app, b.tabs] as const));
    const apps = [...new Set([...savedByApp.keys(), ...liveByApp.keys()])];
    const many = apps.length > 1;

    const merged: LayerPlan = { open: [], close: [], keep: [] };
    for (const app of apps) {
      const part = planByKey({
        saved: savedByApp.get(app) ?? [],
        live: liveByApp.get(app) ?? known<Tab[]>([]),
        keyOf: (t) => normUrl(t.url),
        toItem: (t) => item(app, t, many),
      });
      merged.open.push(...part.open);
      merged.close.push(...part.close);
      merged.keep.push(...part.keep);
    }
    return merged;
  },
  async restore(state: State, ctx: RestoreContext) {
    const running = runningBrowsers(await foregroundApps());
    const liveByApp = new Map<string, Live<Tab[]>>(
      (await readAll(running)).map((r) => [r.app, r.ok ? known(r.tabs) : unknown<Tab[]>()]),
    );
    const savedByApp = new Map(state.browsers.map((b) => [b.app, b.tabs] as const));
    const apps = [...new Set([...savedByApp.keys(), ...liveByApp.keys()])];

    let opened = 0;
    let closed = 0;
    const names = new Set<string>();
    for (const app of apps) {
      const desired = (savedByApp.get(app) ?? []).filter(
        (t) => !ctx.skipItemIds.includes(tabKey.encode({ app, url: t.url })) && !ctx.skipItemIds.includes(t.url));
      const { opened: o, closed: c } = await restoreByKey({
        desired,
        live: liveByApp.get(app) ?? known<Tab[]>([]),
        keyOf: (t) => normUrl(t.url),
        keepKeys: urlsForApp(app, ctx.keepItemIds).map(normUrl),
        // Reopening a duplicate tab is worse than missing one, so never open
        // against a browser whose live tabs we couldn't read.
        openWhenUnknown: false,
        open: (tabs) => openApp(app, { args: tabs.map((t) => t.url) }).then(() => undefined),
        close: (tabs) => closeTabs(app, tabs),
        mode: ctx.mode,
      });
      if (o.length) {
        opened += o.length;
        names.add(short(app));
      }
      closed += c.length;
    }
    return {
      ok: true,
      detail: `${opened} tabs opened${closed ? `, ${closed} closed` : ''}${names.size ? ` in ${[...names].join(', ')}` : ''}`,
    };
  },
  async diff(state: State, ctx: CaptureContext): Promise<DriftReport> {
    if (state.browsers.length === 0) return { score: 0, changed: [] };
    const live = new Map((await readAll(runningBrowsers(ctx.runningApps))).map((r) => [r.app, r.ok ? r.tabs : []]));
    let matched = 0;
    let total = 0;
    const changed: string[] = [];
    for (const b of state.browsers) {
      const savedUrls = new Set(b.tabs.map((t) => normUrl(t.url)));
      total += savedUrls.size;
      for (const t of live.get(b.app) ?? []) {
        if (savedUrls.has(normUrl(t.url))) matched += 1;
        else changed.push(t.url);
      }
    }
    return { score: total === 0 ? 100 : Math.round((Math.min(matched, total) / total) * 100), changed };
  },
  build(ctx: BuildContext) {
    const app = typeof ctx.values.browser === 'string' && ctx.values.browser ? ctx.values.browser : 'Google Chrome';
    const tabs: Tab[] = cleanList(ctx.values.tabs)
      .map(toHttpUrl)
      .filter((u): u is string => u !== null)
      .map((url) => ({ url, title: host(url) }));
    if (tabs.length === 0) return null;
    return {
      payload: { browsers: [{ app, tabs }] },
      digest: {
        label: short(app),
        detail: `${tabs.length} tab${tabs.length === 1 ? '' : 's'}`,
        sub: tabs.slice(0, 3).map((t) => host(t.url)).join(', ') || short(app),
      },
      items: tabs.map((t) => item(app, t, false)),
    };
  },
  toBuild(state) {
    if (state.browsers.length === 0) return null;
    return { browser: state.browsers[0].app, tabs: state.browsers.flatMap((b) => b.tabs.map((t) => t.url)) };
  },
  itemsOf(state) {
    const many = state.browsers.length > 1;
    return state.browsers.flatMap((b) => b.tabs.map((t) => item(b.app, t, many)));
  },
  removeItem(state, itemId) {
    return {
      browsers: state.browsers
        .map((b) => ({ app: b.app, tabs: b.tabs.filter((t) => tabKey.encode({ app: b.app, url: t.url }) !== itemId && t.url !== itemId) }))
        .filter((b) => b.tabs.length > 0),
    };
  },
  healthCheck() {
    return { ok: true };
  },
});
