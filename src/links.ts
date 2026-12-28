/**
 * The speed of each way out to the internet: every interface with a default
 * route (cable, Wi-Fi, a USB modem…), measured one after another every few
 * minutes against Cloudflare's speed test, each pinned to its interface with
 * `curl --interface` (SO_BINDTODEVICE on Linux, IP_BOUND_IF on macOS, the
 * interface's address on Windows), so that the Wi-Fi is measured through the
 * Wi-Fi even when the cable is the route the system prefers.
 *
 * Node's own fetch can't be pinned to a device, which is why this one takes
 * curl, which every one of the three systems ships.
 *
 * Everything it touches comes in `deps`, and time is the read's `now`, so the
 * tests drive it with a fake clock and fake commands.
 */
import { performance } from 'node:perf_hooks';
import { SPEED_HOST } from './speedtest.ts';
import type { Run } from './ping.ts';

export type LinkKind = 'wired' | 'wifi' | 'other';

/** One way out: an interface with a default route. */
export interface Link {
  /** `enp89s0`, `wlp88s0`, `en0`; on Windows, the interface's address. */
  iface: string;
  kind: LinkKind;
  /** Its IPv4 address, when known. */
  address: string | null;
  /** The route the system prefers (the lowest metric). */
  primary: boolean;
  metric: number;
}

/** One measurement of one interface. */
export interface LinkPoint {
  at: number;
  /** Mbit/s; null when it failed. */
  down: number | null;
  up: number | null;
  /** TCP connection time to the server, ms. */
  latency: number | null;
  error?: string;
}

export interface LinkData {
  iface: string;
  kind: LinkKind;
  address: string | null;
  primary: boolean;
  last: LinkPoint | null;
  /** Oldest first, within the history kept. */
  history: LinkPoint[];
}

export interface LinksData {
  at: number;
  everyMs: number;
  /** When the next round is due (epoch ms). */
  nextAt: number | null;
  /** The interface being measured right now. */
  running: string | null;
  links: LinkData[];
  historyMs: number;
  /** curl missing, or no interface found. */
  error?: string;
  demo?: boolean;
}

export interface LinksOptions {
  everyMin: number;
  downMb: number;
  /** Connections at once per interface. */
  streams: number;
  upload: boolean;
  /** Only these interfaces; empty: every one with a default route. */
  only: string[];
  historyMs: number;
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

// ── Discovery ────────────────────────────────────────────────────────────

const withPrimary = (list: Omit<Link, 'primary'>[]): Link[] => {
  const seen = new Set<string>();
  const out = list.filter((l) => (seen.has(l.iface) ? false : (seen.add(l.iface), true))).sort((a, b) => a.metric - b.metric);
  return out.map((l, i) => ({ ...l, primary: i === 0 }));
};

/** `ip -j route show default`: every default route with its device, source address and metric. */
export function parseIpRoutes(text: string): Omit<Link, 'kind' | 'primary'>[] {
  try {
    const list = JSON.parse(text) as { dst?: string; dev?: string; prefsrc?: string; metric?: number }[];
    return list.filter((r) => r.dst === 'default' && r.dev).map((r) => ({ iface: r.dev!, address: r.prefsrc && IPV4.test(r.prefsrc) ? r.prefsrc : null, metric: r.metric ?? 0 }));
  } catch {
    return [];
  }
}

/** `ip -j -4 addr show`: the first IPv4 of each interface. */
export function parseIpAddrs(text: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    for (const i of JSON.parse(text) as { ifname?: string; addr_info?: { family?: string; local?: string }[] }[]) {
      const a = i.addr_info?.find((x) => x.family === 'inet' && x.local)?.local;
      if (i.ifname && a) out.set(i.ifname, a);
    }
  } catch {
    /* none */
  }
  return out;
}

/** /proc/net/route: the interfaces with a default route, when `ip` is missing. */
export function parseProcRoutes(text: string): Omit<Link, 'kind' | 'primary'>[] {
  const out: Omit<Link, 'kind' | 'primary'>[] = [];
  for (const line of text.split(/\r?\n/).slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 8 || f[1] !== '00000000' || f[7] !== '00000000' || f[2] === '00000000') continue;
    out.push({ iface: f[0]!, address: null, metric: Number(f[6]) || 0 });
  }
  return out;
}

/** `netstat -rn -f inet` (macOS): `default 192.168.1.1 UGScg en0`; the scoped ones (`I`) are the secondary routes. */
export function parseNetstatRoutes(text: string): Omit<Link, 'kind' | 'primary' | 'address'>[] {
  const out: Omit<Link, 'kind' | 'primary' | 'address'>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (f[0] !== 'default' || f.length < 4 || !IPV4.test(f[1]!)) continue;
    out.push({ iface: f[3]!, metric: f[2]!.includes('I') ? 1 : 0 });
  }
  return out;
}

/** `networksetup -listallhardwareports` (macOS): device → Wi-Fi or not. */
export function parseHardwarePorts(text: string): Map<string, LinkKind> {
  const out = new Map<string, LinkKind>();
  let port = '';
  for (const line of text.split(/\r?\n/)) {
    const p = /^Hardware Port:\s*(.+)$/.exec(line.trim());
    if (p) port = p[1]!;
    const d = /^Device:\s*(\S+)$/.exec(line.trim());
    if (d) out.set(d[1]!, /wi-?fi|airport/i.test(port) ? 'wifi' : /ethernet|thunderbolt|lan/i.test(port) ? 'wired' : 'other');
  }
  return out;
}

/** `route print -4 0.0.0.0` (Windows): the interface address of every default route. */
export function parseWindowsRoutes(text: string): Omit<Link, 'kind' | 'primary'>[] {
  const out: Omit<Link, 'kind' | 'primary'>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (f.length >= 5 && f[0] === '0.0.0.0' && f[1] === '0.0.0.0' && IPV4.test(f[2]!) && IPV4.test(f[3]!)) out.push({ iface: f[3]!, address: f[3]!, metric: Number(f[4]) || 0 });
  }
  return out;
}

/** What kind of interface a Linux one is, from /sys: Wi-Fi has `wireless`, real hardware has `device`. */
export async function linuxKind(iface: string, exists: (p: string) => Promise<boolean>): Promise<LinkKind> {
  if (/^(wl|wlan|ath|ra)\w*/.test(iface) || (await exists(`/sys/class/net/${iface}/wireless`)) || (await exists(`/sys/class/net/${iface}/phy80211`))) return 'wifi';
  if (/^(tun|tap|wg|ppp|wwan|tailscale|zt|docker|veth|br-|virbr)/.test(iface)) return 'other';
  if (/^(en|eth|em)\w*/.test(iface) || (await exists(`/sys/class/net/${iface}/device`))) return 'wired';
  return 'other';
}

export interface DiscoverDeps {
  run: Run;
  os: NodeJS.Platform;
  exists: (p: string) => Promise<boolean>;
  readProc?: () => Promise<string>;
  signal?: AbortSignal;
}

/** Every interface with a default route, the preferred one first. */
export async function discoverLinks(d: DiscoverDeps): Promise<Link[]> {
  const tryRun = async (cmd: string, args: string[]) => {
    try {
      const r = await d.run(cmd, args, { timeoutMs: 5000, ...(d.signal ? { signal: d.signal } : {}) });
      return r.code === 0 ? r.stdout : null;
    } catch {
      return null;
    }
  };
  if (d.os === 'win32') {
    const t = await tryRun('route', ['print', '-4', '0.0.0.0']);
    return withPrimary((t ? parseWindowsRoutes(t) : []).map((r) => ({ ...r, kind: 'other' as const })));
  }
  if (d.os === 'darwin') {
    const t = await tryRun('netstat', ['-rn', '-f', 'inet']);
    const routes = t ? parseNetstatRoutes(t) : [];
    const ports = parseHardwarePorts((await tryRun('networksetup', ['-listallhardwareports'])) ?? '');
    const out = [];
    for (const r of routes) {
      const a = (await tryRun('ipconfig', ['getifaddr', r.iface]))?.trim() ?? '';
      out.push({ ...r, address: IPV4.test(a) ? a : null, kind: ports.get(r.iface) ?? 'other' });
    }
    return withPrimary(out);
  }
  let routes: Omit<Link, 'kind' | 'primary'>[] = [];
  const j = await tryRun('ip', ['-j', 'route', 'show', 'default']);
  if (j) routes = parseIpRoutes(j);
  if (!routes.length) {
    try {
      routes = parseProcRoutes(await (d.readProc ?? (async () => (await import('node:fs/promises')).readFile('/proc/net/route', 'utf8')))());
    } catch {
      routes = [];
    }
  }
  if (routes.some((r) => !r.address)) {
    const addrs = parseIpAddrs((await tryRun('ip', ['-j', '-4', 'addr', 'show'])) ?? '');
    routes = routes.map((r) => ({ ...r, address: r.address ?? addrs.get(r.iface) ?? null }));
  }
  const out = [];
  for (const r of routes) out.push({ ...r, kind: await linuxKind(r.iface, d.exists) });
  return withPrimary(out);
}

// ── The measurement ──────────────────────────────────────────────────────

const BASE = `https://${SPEED_HOST}`;
const DOWN_FMT = '%{http_code} %{size_download} %{time_namelookup} %{time_connect} %{time_starttransfer} %{time_total}';
const UP_FMT = '%{http_code} %{size_upload} %{time_pretransfer} %{time_total}';

/** What curl wrote with `-w`: numbers separated by spaces (seconds, with a point: curl runs with LC_ALL=C). */
const numbers = (text: string): number[] =>
  text
    .trim()
    .split(/\s+/)
    .map((x) => Number(x.replace(',', '.')));

const round1 = (v: number) => Math.round(v * 10) / 10;

/** One download as curl tells it with `-w`: bytes, connection time (s, after the DNS), first and last byte (s from its start). */
export function parseDown(text: string): { size: number; connect: number; first: number; total: number } {
  const [code, size, dns, conn, start, total] = numbers(text);
  if (code !== 200) throw new Error(`HTTP ${code} from ${SPEED_HOST}`);
  if (!(size! > 0)) throw new Error('nothing downloaded');
  return { size: size!, connect: conn! - dns!, first: start!, total: total! };
}

/** One upload as curl tells it: bytes, when the request started going out and when the answer ended (s from its start). */
export function parseUp(text: string): { size: number; first: number; total: number } {
  const [code, size, pre, total] = numbers(text);
  if (code !== 200) throw new Error(`HTTP ${code} from ${SPEED_HOST}`);
  if (!(size! > 0)) throw new Error('nothing uploaded');
  return { size: size!, first: pre!, total: total! };
}

/**
 * Mbit/s of transfers that ran side by side, all started at once: every byte,
 * from the first one moving in any of them to the last one of all (less
 * `lessS`, the upload's last round trip). One connection alone doesn't fill a
 * fast line (a 2.5 Gbit/s one needs several), which is why there are a few.
 */
export function aggregateMbps(parts: { size: number; first: number; total: number }[], lessS = 0): number {
  // A straggler (one that ended past twice the median end: a connection the
  // server slowed down) would stretch the window of them all: it's left out.
  const ends = parts.map((p) => p.total).sort((a, b) => a - b);
  const median = ends[(ends.length - 1) >> 1]!;
  const kept = parts.filter((p) => p.total <= median * 2);
  const bytes = kept.reduce((a, p) => a + p.size, 0);
  const from = Math.min(...kept.map((p) => p.first));
  const to = Math.max(...kept.map((p) => p.total));
  let t = to - from - lessS;
  if (!(t > 0.02)) t = Math.max(0.02, to);
  return round1((bytes * 8) / (t * 1e6));
}

/** What `--interface` takes: the device name on Linux and macOS, the address on Windows. */
export const pinOf = (l: Pick<Link, 'iface' | 'address'>, os: NodeJS.Platform): string => (os === 'win32' ? (l.address ?? l.iface) : l.iface);

export interface MeasureDeps {
  run: Run;
  os: NodeJS.Platform;
  agent?: string;
  signal?: AbortSignal;
  /** A monotonic clock in ms (performance.now). */
  clock?: () => number;
}

/** Seconds a single connection may take: past it, one that stalled is left out (if most finished). */
export const STREAM_MAX_S = 30;

/** Download (and upload, unless off) through one interface, `streams` connections at once, `downMb` among them all. */
export async function measureLink(l: Link, o: { downMb: number; upload: boolean; streams?: number }, d: MeasureDeps, at: number): Promise<LinkPoint> {
  const sink = d.os === 'win32' ? 'NUL' : '/dev/null';
  const curl = d.os === 'win32' ? 'curl.exe' : 'curl';
  const common = ['-s', '-S', '-o', sink, '--interface', pinOf(l, d.os), '--connect-timeout', '10', '-A', d.agent ?? 'Kiosko (+https://kioskolcd.dev)'];
  const exec = async (args: string[], timeoutMs: number, input?: Uint8Array) => {
    const r = await d.run(curl, args, { timeoutMs, ...(d.signal ? { signal: d.signal } : {}), ...(input ? { input } : {}) });
    if (r.code !== 0) throw new Error((r.stderr.trim().split(/\r?\n/).pop() || `curl exited with ${r.code}`).replace(/^curl:\s*/, ''));
    return r.stdout;
  };
  const n = Math.max(1, Math.min(16, Math.round(o.streams ?? 1)));
  const each = Math.max(100_000, Math.round((o.downMb * 1e6) / n));
  const clock = d.clock ?? (() => performance.now());
  const limit = ['--max-time', String(STREAM_MAX_S)];
  /**
   * `n` transfers started at once. Each one's first byte comes from curl (s
   * from its start), its end from this clock (s from the start of them all),
   * so that a connection that started late doesn't count as quicker. The
   * ones that failed are left out while most finished.
   */
  const group = async <T extends { first: number; total: number }>(args: string[], parse: (out: string) => T, input?: Uint8Array): Promise<T[]> => {
    const t0 = clock();
    const res = await Promise.allSettled(
      Array.from({ length: n }, async () => {
        const out = await exec(args, (STREAM_MAX_S + 10) * 1000, input);
        return { ...parse(out), total: (clock() - t0) / 1000 };
      }),
    );
    const ok = res.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    if (ok.length * 2 < n || !ok.length) throw (res.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason;
    return ok;
  };
  const downs = await group([...common, ...limit, '-w', DOWN_FMT, `${BASE}/__down?bytes=${each}`], parseDown);
  const latency = round1(Math.max(0.1, Math.min(...downs.map((x) => x.connect)) * 1000));
  const down = aggregateMbps(downs);
  let up: number | null = null;
  if (o.upload) {
    // Zeros on curl's stdin: no file to write (an isolated plugin may write nowhere but its data folder).
    const body = new Uint8Array(Math.max(50_000, Math.round(each / 2)));
    up = aggregateMbps(await group([...common, ...limit, '-X', 'POST', '-H', 'Content-Type: application/octet-stream', '-T', '-', '-w', UP_FMT, `${BASE}/__up`], parseUp, body), latency / 1000);
  }
  return { at, down, up, latency };
}

// ── Schedule and history ─────────────────────────────────────────────────

/** A round never starts in the first minute after starting (a restart isn't a test). */
export const FIRST_DELAY_MS = 60_000;
/** Most points kept per interface, whatever the history asked. */
export const MAX_POINTS = 2000;

/**
 * When the next round is due. A failed one waits its whole interval too:
 * retrying sooner is what gets a client refused by the test server (403).
 */
export function nextRoundAt(p: { everyMs: number; startedAt: number; lastAt: number | null; lastFailed: boolean }): number {
  const after = [p.startedAt + FIRST_DELAY_MS];
  if (p.lastAt !== null) after.push(p.lastAt + p.everyMs);
  return Math.max(...after);
}

/** What survives a restart. */
export interface LinksSaved {
  lastAt?: number;
  lastFailed?: boolean;
  /** iface → its points and what it was. */
  links?: Record<string, { kind: LinkKind; address: string | null; points: LinkPoint[] }>;
}

export interface LinksStore {
  load(): Promise<LinksSaved>;
  save(s: LinksSaved): Promise<void>;
}

export interface LinksDeps extends Omit<DiscoverDeps, 'signal'>, Omit<MeasureDeps, 'signal'> {
  store: LinksStore;
  log?: (m: string) => void;
}

/** Interfaces seen within the history are kept, so a Wi-Fi that dropped still shows its line. */
export const DISCOVER_EVERY_MS = 60_000;

export class LinksMonitor {
  private saved: LinksSaved | null = null;
  private links: Link[] = [];
  private linksAt = -Infinity;
  private running: string | null = null;
  private busy = false;
  private error: string | undefined;
  private inflight = new Set<Promise<unknown>>();
  readonly startedAt: number;
  private deps: LinksDeps;

  constructor(deps: LinksDeps, startedAt: number) {
    this.deps = deps;
    this.startedAt = startedAt;
  }

  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  private background(p: Promise<unknown>): void {
    const q = p.catch(() => {}).finally(() => this.inflight.delete(q));
    this.inflight.add(q);
  }

  private async state(): Promise<LinksSaved> {
    if (!this.saved) {
      try {
        this.saved = await this.deps.store.load();
      } catch {
        this.saved = {};
      }
    }
    return this.saved;
  }

  private chosen(o: LinksOptions): Link[] {
    const only = o.only.map((x) => x.trim()).filter(Boolean);
    return only.length ? this.links.filter((l) => only.includes(l.iface) || (l.address !== null && only.includes(l.address))) : this.links;
  }

  async read(o: LinksOptions, now: number, signal?: AbortSignal): Promise<LinksData> {
    const s = await this.state();
    if (now - this.linksAt >= DISCOVER_EVERY_MS || !this.links.length) {
      this.links = await discoverLinks({ ...this.deps, ...(signal ? { signal } : {}) });
      this.linksAt = now;
    }
    const everyMs = Math.max(1, o.everyMin) * 60_000;
    const nextAt = nextRoundAt({ everyMs, startedAt: this.startedAt, lastAt: s.lastAt ?? null, lastFailed: !!s.lastFailed });
    const targets = this.chosen(o);
    if (!this.busy && now >= nextAt && targets.length) {
      this.busy = true;
      this.background(this.round(targets, o, now));
    }

    // Old points out; the interfaces of the history that aren't up now stay, after the live ones.
    const from = now - o.historyMs;
    const out: LinkData[] = [];
    const live = new Set(targets.map((l) => l.iface));
    for (const l of targets) {
      const h = (s.links?.[l.iface]?.points ?? []).filter((p) => p.at > from);
      out.push({ iface: l.iface, kind: l.kind, address: l.address, primary: l.primary, last: h[h.length - 1] ?? null, history: h });
    }
    const only = o.only.map((x) => x.trim()).filter(Boolean);
    for (const [iface, v] of Object.entries(s.links ?? {})) {
      if (live.has(iface) || (only.length && !only.includes(iface))) continue;
      const h = v.points.filter((p) => p.at > from);
      if (h.length) out.push({ iface, kind: v.kind, address: v.address, primary: false, last: h[h.length - 1] ?? null, history: h });
    }
    const error = this.error ?? (this.links.length ? (targets.length ? undefined : 'no such interface') : 'no default route');
    return { at: now, everyMs, nextAt: this.busy ? null : nextAt, running: this.running, links: out, historyMs: o.historyMs, ...(error ? { error } : {}) };
  }

  /** One round: each interface in turn (never two at once: they share the line out). */
  private async round(targets: Link[], o: LinksOptions, at: number): Promise<void> {
    const s = await this.state();
    let ok = 0;
    try {
      for (const l of targets) {
        this.running = l.iface;
        let p: LinkPoint;
        try {
          p = await measureLink(l, o, { ...this.deps, signal: AbortSignal.timeout(220_000) }, at);
          ok++;
          this.error = undefined;
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          const message = e.code === 'ENOENT' ? 'curl not found' : e instanceof Error ? e.message : String(e);
          if (e.code === 'ENOENT') this.error = message;
          this.deps.log?.(`network: speed through ${l.iface} failed: ${message}`);
          p = { at, down: null, up: null, latency: null, error: message };
        }
        s.links ??= {};
        const prev = s.links[l.iface]?.points ?? [];
        const points = [...prev, p].filter((x) => x.at > at - Math.max(o.historyMs, 7 * 86_400_000)).slice(-MAX_POINTS);
        s.links[l.iface] = { kind: l.kind, address: l.address, points };
      }
    } finally {
      this.running = null;
      this.busy = false;
      s.lastAt = at;
      s.lastFailed = ok === 0;
      this.background(this.deps.store.save(s));
    }
  }
}

// ── Demo ─────────────────────────────────────────────────────────────────

/** A day of cable and Wi-Fi every 30 minutes, the Wi-Fi dipping in the evening. */
export function demoLinks(now: number): LinksData {
  const every = 30 * 60_000;
  const end = Math.floor(now / every) * every;
  const mk = (seed: number, base: number, upBase: number, dip: (h: number) => number): LinkPoint[] => {
    const pts: LinkPoint[] = [];
    for (let i = 47; i >= 0; i--) {
      const at = end - i * every;
      const h = new Date(at).getHours() + new Date(at).getMinutes() / 60;
      const n = Math.sin(i * 1.7 + seed) * 0.5 + Math.sin(i * 0.37 + seed * 3) * 0.5;
      const f = dip(h);
      pts.push({ at, down: round1(base * f * (0.93 + n * 0.06)), up: round1(upBase * f * (0.95 + n * 0.04)), latency: round1(8 + Math.abs(n) * 6) });
    }
    return pts;
  };
  const cable = mk(1, 930, 610, (h) => (h >= 20 && h <= 23 ? 0.9 : 1));
  const wifi = mk(2, 520, 340, (h) => (h >= 19 && h <= 23 ? 0.62 : 1));
  wifi[30] = { at: wifi[30]!.at, down: null, up: null, latency: null, error: 'Connection timed out' };
  return {
    at: now,
    everyMs: every,
    nextAt: end + every,
    running: null,
    historyMs: 24 * 3_600_000,
    links: [
      { iface: 'enp3s0', kind: 'wired', address: '192.168.1.20', primary: true, last: cable[cable.length - 1]!, history: cable },
      { iface: 'wlp2s0', kind: 'wifi', address: '192.168.1.21', primary: false, last: wifi[wifi.length - 1]!, history: wifi },
    ],
    demo: true,
  };
}
