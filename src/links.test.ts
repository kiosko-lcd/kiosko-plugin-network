import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import * as kit from '@loksly/lcd-canvas-kit';
import { THEMES, createBaseContext, defaultsOf } from '@kiosko/sdk';
import { renderWidget } from '@kiosko/sdk/testing';
import { MIN_PX } from './common.ts';
import {
  demoLinks,
  discoverLinks,
  LinksMonitor,
  nextRoundAt,
  aggregateMbps,
  parseDown,
  parseHardwarePorts,
  parseIpAddrs,
  parseIpRoutes,
  parseNetstatRoutes,
  parseProcRoutes,
  parseUp,
  parseWindowsRoutes,
  pinOf,
  type LinksData,
  type LinksSaved,
} from './links.ts';
import type { Run } from './ping.ts';
import { linkNames, links, LINKS_SOURCE } from './widget-links.ts';

const NOW = Date.parse('2026-12-28T21:10:00+01:00');

const IP_ROUTES = JSON.stringify([
  { dst: 'default', gateway: '192.168.50.1', dev: 'enp89s0', protocol: 'dhcp', prefsrc: '192.168.50.42', metric: 100, flags: [] },
  { dst: 'default', gateway: '192.168.50.1', dev: 'wlp88s0', protocol: 'dhcp', prefsrc: '192.168.50.50', metric: 600, flags: [] },
]);

test('Linux: every default route, with its address and metric', () => {
  assert.deepEqual(parseIpRoutes(IP_ROUTES), [
    { iface: 'enp89s0', address: '192.168.50.42', metric: 100 },
    { iface: 'wlp88s0', address: '192.168.50.50', metric: 600 },
  ]);
  assert.deepEqual(parseIpRoutes('not json'), []);
  const proc = 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\nenp3s0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\nenp3s0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\nwlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\n';
  assert.deepEqual(parseProcRoutes(proc), [
    { iface: 'enp3s0', address: null, metric: 100 },
    { iface: 'wlan0', address: null, metric: 600 },
  ]);
  const addrs = parseIpAddrs(JSON.stringify([{ ifname: 'lo', addr_info: [{ family: 'inet', local: '127.0.0.1' }] }, { ifname: 'wlan0', addr_info: [{ family: 'inet6', local: 'fe80::1' }, { family: 'inet', local: '192.168.1.9' }] }]));
  assert.equal(addrs.get('wlan0'), '192.168.1.9');
});

test('macOS and Windows: the default routes and the kind of each port', () => {
  const ns = 'Routing tables\n\nInternet:\nDestination        Gateway            Flags               Netif Expire\ndefault            192.168.1.1        UGScg                 en0\ndefault            192.168.1.1        UGScIg                en7\n127                127.0.0.1          UCS                   lo0\n';
  assert.deepEqual(parseNetstatRoutes(ns), [
    { iface: 'en0', metric: 0 },
    { iface: 'en7', metric: 1 },
  ]);
  const hp = 'Hardware Port: Ethernet Adapter (en7)\nDevice: en7\nEthernet Address: aa\n\nHardware Port: Wi-Fi\nDevice: en0\nEthernet Address: bb\n\nHardware Port: Thunderbolt Bridge\nDevice: bridge0\n';
  const kinds = parseHardwarePorts(hp);
  assert.equal(kinds.get('en0'), 'wifi');
  assert.equal(kinds.get('en7'), 'wired');
  const win = '===========================================================================\nIPv4 Route Table\n===========================================================================\nActive Routes:\nNetwork Destination        Netmask          Gateway       Interface  Metric\n          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.20     25\n          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.21     50\n';
  assert.deepEqual(parseWindowsRoutes(win), [
    { iface: '192.168.1.20', address: '192.168.1.20', metric: 25 },
    { iface: '192.168.1.21', address: '192.168.1.21', metric: 50 },
  ]);
  assert.equal(pinOf({ iface: 'wlan0', address: '10.0.0.2' }, 'linux'), 'wlan0');
  assert.equal(pinOf({ iface: '192.168.1.20', address: '192.168.1.20' }, 'win32'), '192.168.1.20');
});

test('discovery on Linux: cable first (lowest metric), Wi-Fi told apart by /sys', async () => {
  const run: Run = async (cmd, args) => (cmd === 'ip' && args.includes('route') ? { stdout: IP_ROUTES, stderr: '', code: 0 } : { stdout: '', stderr: '', code: 1 });
  const found = await discoverLinks({ run, os: 'linux', exists: async (p) => p === '/sys/class/net/enp89s0/device' });
  assert.deepEqual(
    found.map((l) => [l.iface, l.kind, l.primary]),
    [
      ['enp89s0', 'wired', true],
      ['wlp88s0', 'wifi', false],
    ],
  );
});

test("curl's numbers, and several connections at once added up from the first byte to the last", () => {
  assert.deepEqual(parseDown('200 10000000 0.002 0.014 0.200 0.400'), { size: 1e7, connect: 0.012, first: 0.2, total: 0.4 });
  assert.deepEqual(parseUp('200 5000000 0.050 0.162'), { size: 5e6, first: 0.05, total: 0.162 });
  assert.throws(() => parseDown('403 0 0 0 0 0'), /HTTP 403/);
  assert.throws(() => parseDown('200 0 0 0 0 0.1'), /nothing downloaded/);
  // One: 10 MB from 0.2 s to 0.4 s, 400 Mbit/s.
  assert.equal(aggregateMbps([{ size: 1e7, first: 0.2, total: 0.4 }]), 400);
  // Four of 10 MB side by side, from the first byte (0.2 s) to the last (0.36 s): 2000 Mbit/s.
  assert.equal(aggregateMbps([0.2, 0.21, 0.22, 0.2].map((first, i) => ({ size: 1e7, first, total: [0.34, 0.36, 0.35, 0.33][i]! }))), 2000);
  // A straggler (ended at 30 s when the rest were done by 0.36 s) is left out, not stretching the window.
  assert.equal(aggregateMbps([0.2, 0.21, 0.22, 0.2, 0.2].map((first, i) => ({ size: 1e7, first, total: [0.34, 0.36, 0.35, 0.33, 30][i]! }))), 2000);
  // Upload: less the last round trip.
  assert.equal(aggregateMbps([{ size: 5e6, first: 0.05, total: 0.162 }], 0.012), 400);
});

test('schedule: never in the first minute, every N minutes after, a failed round too', () => {
  const start = NOW;
  assert.equal(nextRoundAt({ everyMs: 30 * 60_000, startedAt: start, lastAt: null, lastFailed: false }), start + 60_000);
  assert.equal(nextRoundAt({ everyMs: 30 * 60_000, startedAt: start, lastAt: start - 10 * 60_000, lastFailed: false }), start + 20 * 60_000);
  assert.equal(nextRoundAt({ everyMs: 60 * 60_000, startedAt: start - 3_600_000, lastAt: start, lastFailed: true }), start + 60 * 60_000);
});

/** A clock the fake curls move: each one ends at its start plus the time it says it took. */
const virtualClock = () => ({ t: 0 });
type VClock = ReturnType<typeof virtualClock>;
async function took(vc: VClock, start: number, out: string): Promise<string> {
  await Promise.resolve();
  vc.t = Math.max(vc.t, start + Number(out.trim().split(/\s+/).at(-1)) * 1000);
  return out;
}

/** A fake curl: per interface, how fast; records what it ran. */
function fakeRun(speeds: Record<string, number | 'fail'>, calls: string[][], vc: VClock = virtualClock()): Run {
  const inner = fakeRunInner(speeds, calls);
  return async (cmd, args, o) => {
    const start = vc.t;
    const r = await inner(cmd, args, o);
    if (cmd === 'curl' && r.code === 0) r.stdout = await took(vc, start, r.stdout);
    return r;
  };
}

function fakeRunInner(speeds: Record<string, number | 'fail'>, calls: string[][]): Run {
  return async (cmd, args, o) => {
    if (cmd === 'ip') return args.includes('route') ? { stdout: IP_ROUTES, stderr: '', code: 0 } : { stdout: '[]', stderr: '', code: 0 };
    calls.push([cmd, ...args]);
    const iface = args[args.indexOf('--interface') + 1]!;
    const v = speeds[iface];
    if (v === 'fail') return { stdout: '', stderr: 'curl: (28) Connection timed out after 10001 milliseconds', code: 28 };
    if (args.includes('POST')) {
      assert.ok(o.input && o.input.byteLength === 5_000_000 && args.includes('-T'), 'the upload goes on stdin');
      return { stdout: `200 5000000 0.050 ${(0.05 + 0.012 + (5e6 * 8) / (v! * 1e6 / 2)).toFixed(3)}`, stderr: '', code: 0 };
    }
    return { stdout: `200 10000000 0.002 0.014 0.200 ${(0.2 + (1e7 * 8) / (v! * 1e6)).toFixed(3)}`, stderr: '', code: 0 };
  };
}

function memStore() {
  let saved: LinksSaved = {};
  return { store: { load: async () => structuredClone(saved), save: async (s: LinksSaved) => void (saved = structuredClone(s)) }, get: () => saved };
}

const OPTS = { everyMin: 30, downMb: 10, streams: 1, upload: true, only: [] as string[], historyMs: 24 * 3_600_000 };

test('monitor: a round measures each interface in turn through itself, keeps the history, then waits', async () => {
  const calls: string[][] = [];
  const mem = memStore();
  const vc = virtualClock();
  const m = new LinksMonitor({ run: fakeRun({ enp89s0: 900, wlp88s0: 450 }, calls, vc), clock: () => vc.t, os: 'linux', exists: async (p) => p.endsWith('enp89s0/device'), store: mem.store }, NOW);
  let d = await m.read(OPTS, NOW);
  assert.equal(d.links.length, 2);
  assert.equal(d.nextAt, NOW + 60_000);
  assert.equal(calls.length, 0, 'nothing in the first minute');
  d = await m.read(OPTS, NOW + 61_000);
  await m.idle();
  assert.deepEqual(
    calls.map((c) => c[c.indexOf('--interface') + 1]),
    ['enp89s0', 'enp89s0', 'wlp88s0', 'wlp88s0'],
  );
  assert.ok(calls.every((c) => c[0] === 'curl' && c.some((a) => a.startsWith('https://speed.cloudflare.com/'))));
  d = await m.read(OPTS, NOW + 120_000);
  const [cable, wifi] = d.links;
  assert.ok(Math.abs(cable!.last!.down! - 900) < 3, String(cable!.last!.down));
  assert.ok(Math.abs(wifi!.last!.down! - 450) < 2, String(wifi!.last!.down));
  assert.ok(Math.abs(wifi!.last!.up! - 225) < 2, String(wifi!.last!.up));
  assert.equal(d.nextAt, NOW + 61_000 + 30 * 60_000);
  assert.equal(mem.get().links?.wlp88s0?.points.length, 1);
  // Not again before its time.
  await m.read(OPTS, NOW + 20 * 60_000);
  await m.idle();
  assert.equal(calls.length, 4);
});

test('monitor: a failing interface gets a failed point, the other carries on; curl missing is said', async () => {
  const calls: string[][] = [];
  const mem = memStore();
  const vc = virtualClock();
  const m = new LinksMonitor({ run: fakeRun({ enp89s0: 900, wlp88s0: 'fail' }, calls, vc), clock: () => vc.t, os: 'linux', exists: async () => false, store: mem.store }, NOW - 3_600_000);
  await m.read(OPTS, NOW);
  await m.idle();
  const d = await m.read(OPTS, NOW + 1000);
  assert.ok(Math.abs(d.links[0]!.last!.down! - 900) < 3);
  assert.equal(d.links[1]!.last!.down, null);
  assert.match(d.links[1]!.last!.error!, /timed out/);

  const missing: Run = async (cmd, args) => {
    if (cmd === 'ip') return args.includes('route') ? { stdout: IP_ROUTES, stderr: '', code: 0 } : { stdout: '[]', stderr: '', code: 0 };
    throw Object.assign(new Error('spawn curl ENOENT'), { code: 'ENOENT' });
  };
  const m2 = new LinksMonitor({ run: missing, os: 'linux', exists: async () => false, store: memStore().store }, NOW - 3_600_000);
  await m2.read(OPTS, NOW);
  await m2.idle();
  assert.equal((await m2.read(OPTS, NOW + 1000)).error, 'curl not found');
});

test('monitor: only the chosen interfaces', async () => {
  const calls: string[][] = [];
  const vc = virtualClock();
  const m = new LinksMonitor({ run: fakeRun({ enp89s0: 900, wlp88s0: 450 }, calls, vc), clock: () => vc.t, os: 'linux', exists: async () => false, store: memStore().store }, NOW - 3_600_000);
  const d = await m.read({ ...OPTS, only: ['wlp88s0'], upload: false }, NOW);
  await m.idle();
  assert.deepEqual(d.links.map((l) => l.iface), ['wlp88s0']);
  assert.deepEqual(calls.map((c) => c[c.indexOf('--interface') + 1]), ['wlp88s0']);
});

// ── The widget ───────────────────────────────────────────────────────────

const SIZES = [{ w: 172, h: 320 }, { w: 240, h: 70 }, { w: 320, h: 200 }, { w: 480, h: 240 }, { w: 800, h: 160 }, { w: 1920, h: 140 }, { w: 200, h: 36 }, { w: 320, h: 480 }, { w: 960, h: 540 }];
const LOCALES = ['en', 'es', 'zh-Hant'];

function variants(): [string, LinksData][] {
  const d = demoLinks(NOW);
  const one = { ...structuredClone(d), links: d.links.slice(0, 1) };
  const fresh = { ...structuredClone(d), links: d.links.map((l) => ({ ...l, last: null, history: [] })) };
  const running = { ...structuredClone(fresh), running: 'wlp2s0', nextAt: null };
  const nocurl = { ...structuredClone(fresh), error: 'curl not found' };
  const none = { ...structuredClone(d), links: [], error: 'no default route' };
  const failed = structuredClone(d);
  failed.links[1]!.last = { at: NOW, down: null, up: null, latency: null, error: 'timed out' };
  const three = structuredClone(d);
  three.links.push({ ...structuredClone(d.links[1]!), iface: 'wlan1', primary: false });
  return [['demo', d], ['one', one], ['fresh', fresh], ['running', running], ['no curl', nocurl], ['none', none], ['failed', failed], ['three', three]];
}

test('links: paints at every size × language × state, without throwing or spilling', () => {
  for (const [name, data] of variants())
    for (const size of SIZES)
      for (const locale of LOCALES)
        for (const graph of name === 'demo' ? ['down', 'up'] : ['down']) {
          const r = renderWidget(links, { size, locale, now: NOW, options: { graph }, sources: { [LINKS_SOURCE]: data } });
          const where = `${name} ${size.w}x${size.h} ${locale} ${graph}`;
          assert.equal(r.error, undefined, where);
          assert.equal(r.outside, 0, where);
          assert.ok(r.texts.length > 0, `${where} paints text`);
        }
});

test('links: nothing under 11 px', () => {
  for (const [name, data] of variants())
    for (const size of SIZES)
      for (const locale of LOCALES) {
        const texts: { text: string; size: number }[] = [];
        const spy = { ...kit, drawTracked: (g: never, text: string, x: number, y: number, o: { size: number }) => (texts.push({ text, size: o.size }), kit.drawTracked(g, text, x, y, o as never)) };
        const g = createCanvas(size.w, size.h).getContext('2d');
        const theme = THEMES[0]!;
        links.render(g as never, { ...createBaseContext({ now: NOW, locale }), options: defaultsOf(links.options as never), data: undefined, sources: { [LINKS_SOURCE]: data }, working: true, box: { x: 0, y: 0, w: size.w, h: size.h }, theme, fonts: theme.fonts, kit: spy, canvas: { createCanvas }, preview: false } as never);
        assert.deepEqual(texts.filter((x) => x.size < MIN_PX), [], `${name} ${size.w}x${size.h} ${locale}`);
      }
});

test('links: names and figures, in Spanish', () => {
  const r = renderWidget(links, { size: { w: 480, h: 240 }, locale: 'es', now: NOW, sources: { [LINKS_SOURCE]: demoLinks(NOW) } });
  const all = r.texts.join(' | ');
  assert.ok(r.texts.includes('Cable') && r.texts.includes('Wi-Fi'), all);
  assert.ok(r.texts.some((t) => /^\d{3}$/.test(t)), all);
  assert.ok(r.texts.some((t) => /bajada/.test(t)), all);
  const t = (x: { en: string }) => x.en;
  assert.deepEqual(linkNames({ t } as never, [{ kind: 'wifi', iface: 'wlan0' }, { kind: 'wifi', iface: 'wlan1' }, { kind: 'other', iface: 'usb0' }] as never), ['Wi-Fi wlan0', 'Wi-Fi wlan1', 'usb0']);
  const empty = renderWidget(links, { size: { w: 480, h: 240 }, locale: 'es', now: NOW, sources: { [LINKS_SOURCE]: variants()[4]![1] } });
  assert.ok(empty.texts.includes('Hace falta curl'), empty.texts.join(' | '));
});

test('the history lives in memory: $XDG_RUNTIME_DIR, else the temporary folder, one folder per data folder', async () => {
  const { ramDir } = await import('./source-links.ts');
  const a = ramDir('/home/u/.local/share/kiosko/plugins/network', { XDG_RUNTIME_DIR: '/run/user/1000' });
  assert.match(a, /^[\\/]run[\\/]user[\\/]1000[\\/]kiosko-network[\\/][0-9a-f]{16}$/);
  assert.notEqual(a, ramDir('/elsewhere', { XDG_RUNTIME_DIR: '/run/user/1000' }));
  const { tmpdir } = await import('node:os');
  assert.ok(ramDir('/x', {}).startsWith(tmpdir()));
});

test('monitor: several connections at once per interface, the size shared among them', async () => {
  const calls: string[][] = [];
  const vc = virtualClock();
  const run: Run = async (cmd, args, o) => {
    if (cmd === 'ip') return args.includes('route') ? { stdout: IP_ROUTES, stderr: '', code: 0 } : { stdout: '[]', stderr: '', code: 0 };
    calls.push(args);
    const start = vc.t;
    if (args.includes('POST')) return { stdout: await took(vc, start, `200 ${o.input!.byteLength} 0.05 0.25`), stderr: '', code: 0 };
    const bytes = Number(/bytes=(\d+)/.exec(args.at(-1)!)![1]);
    // The fourth connection stalls and fails: the other three are counted.
    if (calls.filter((a) => !a.includes('POST')).length === 4) return { stdout: '', stderr: 'curl: (28) Operation timed out after 30001 milliseconds', code: 28 };
    return { stdout: await took(vc, start, `200 ${bytes} 0.002 0.014 0.2 0.3`), stderr: '', code: 0 };
  };
  const m = new LinksMonitor({ run, clock: () => vc.t, os: 'linux', exists: async () => false, store: memStore().store }, NOW - 3_600_000);
  await m.read({ ...OPTS, only: ['enp89s0'], streams: 4, downMb: 40 }, NOW);
  await m.idle();
  const d = await m.read({ ...OPTS, only: ['enp89s0'], streams: 4, downMb: 40 }, NOW + 1000);
  assert.equal(calls.filter((a) => !a.includes('POST')).length, 4);
  assert.ok(calls.filter((a) => !a.includes('POST')).every((a) => a.at(-1)!.endsWith('bytes=10000000')));
  assert.equal(calls.filter((a) => a.includes('POST')).length, 4);
  // Three of 10 MB in 0.1 s: 2400 Mbit/s; 4 × 5 MB up between 0.05 and 0.25 s less 12 ms: ~851.
  assert.equal(d.links[0]!.last!.down, 2400);
  assert.ok(Math.abs(d.links[0]!.last!.up! - 851) < 2, String(d.links[0]!.last!.up));
});

test('the source keeps one monitor per data folder between reads', async () => {
  const { linksSource } = await import('./source-links.ts');
  const ctx = (now: number) => ({ dataDir: `/nonexistent/kiosko-links-test-${process.pid}`, now, options: { ...OPTS, only: ['none-such'] }, log: () => {}, intervalMs: 30_000 }) as never;
  const a = await linksSource.read!(ctx(NOW));
  const b = await linksSource.read!(ctx(NOW + 30_000));
  // The same monitor: the first round's time doesn't move with the reads.
  assert.equal(b.nextAt, a.nextAt);
});
