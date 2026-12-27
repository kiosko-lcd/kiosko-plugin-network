/**
 * `network/links`: the speed of each way out to the internet (cable, Wi-Fi…):
 * the last download and upload of each, big, and the graph of the day, one
 * line per interface, a red tick where a measurement failed.
 */
import { defineWidget, t, type Graphics } from '@kiosko/sdk';
import { arrow, clamp, clipped, drawMessage, MIN_PX, type Ctx } from './common.ts';
import { mbpsText, MBPS } from './format.ts';
import { L } from './i18n.ts';
import { fill, LAST_SPAN, NEXT_IN, WIFI, WIRED } from './labels.ts';
import { demoLinks, type LinkData, type LinkPoint, type LinksData } from './links.ts';
import { niceCeil } from './widget-latency.ts';

export const LINKS_SOURCE = 'network/links';

const MEASURING = L('Measuring {name}…', 'Midiendo {name}…', '{name} wird gemessen…', '正在测量 {name}…', '正在測量 {name}…');
const FIRST_IN = L('First measurement in {d}', 'Primera medida en {d}', 'Erste Messung in {d}', '{d}后首次测量', '{d}後首次測量');
const LOOKING = L('Looking for the connections…', 'Buscando las conexiones…', 'Verbindungen werden gesucht…', '正在查找网络连接…', '正在尋找網路連線…');
const NO_CURL = L('curl is needed', 'Hace falta curl', 'curl wird benötigt', '需要 curl', '需要 curl');
const NO_CURL_HOW = L('Install it to measure each connection', 'Instálalo para medir cada conexión', 'Installieren, um jede Verbindung zu messen', '安装后即可测量每个连接', '安裝後即可測量每個連線');
const NO_ROUTE = L('No connection to the internet', 'Sin conexión a internet', 'Keine Verbindung ins Internet', '未连接互联网', '未連線網際網路');
const NO_IFACE = L('None of the chosen interfaces is up', 'Ninguna de las interfaces elegidas está activa', 'Keine der gewählten Schnittstellen ist aktiv', '所选接口均未启用', '所選介面均未啟用');
const DOWN_GRAPH = L('download', 'bajada', 'Download', '下载', '下載');
const UP_GRAPH = L('upload', 'subida', 'Upload', '上传', '上傳');

const linksOf = (sources: Record<string, unknown>): LinksData | undefined => sources[LINKS_SOURCE] as LinksData | undefined;

/** "Cable", "Wi-Fi"; with the interface's name when two share a kind, the name alone for the rest. */
export function linkNames(ctx: Pick<Ctx, 't'>, links: LinkData[]): string[] {
  const base = links.map((l) => (l.kind === 'wired' ? ctx.t(WIRED) : l.kind === 'wifi' ? ctx.t(WIFI) : l.iface));
  return base.map((b, i) => (links[i]!.kind !== 'other' && base.filter((x) => x === b).length > 1 ? `${b} ${links[i]!.iface}` : b));
}

/** One colour per interface: the preferred route in accent, then info, ink and dim ink. */
export function linkColors(ctx: Pick<Ctx, 'theme'>, n: number): string[] {
  const c = ctx.theme.colors;
  const palette = [...new Set([c.accent, c.info, c.ink, c.inkDim].map((x) => x.toUpperCase()))];
  return Array.from({ length: n }, (_, i) => palette[i % palette.length]!);
}

type Metric = 'down' | 'up';
const valueOf = (p: LinkPoint, m: Metric): number | null => (m === 'down' ? p.down : p.up);

/** The time the graph spans: the history, or less while there isn't that much yet (in whole hours, one at least). */
export function spanOf(d: LinksData): number {
  const first = Math.min(d.at, ...d.links.map((l) => l.history[0]?.at ?? d.at));
  const hours = Math.ceil((d.at - first + d.everyMs / 2) / 3_600_000) * 3_600_000;
  return Math.max(3_600_000, Math.min(d.historyMs, hours));
}

function drawPlot(g: Graphics, ctx: Ctx, d: LinksData, metric: Metric, area: { x: number; y: number; w: number; h: number }, colors: string[], axisLabel: boolean): void {
  const { kit, theme } = ctx;
  const c = theme.colors;
  const end = d.at;
  const span = spanOf(d);
  const from = end - span;
  const tickH = Math.max(3, Math.round(area.h * 0.06));
  const plot = { x: area.x, y: area.y, w: area.w, h: area.h - tickH - 2 };
  const all = d.links.flatMap((l) => l.history.map((p) => valueOf(p, metric))).filter((v): v is number => v !== null);
  const top = niceCeil(Math.max(1, ...all) * 1.08);
  const xOf = (at: number) => plot.x + ((at - from) / span) * plot.w;
  const yOf = (v: number) => plot.y + plot.h - (Math.min(v, top) / top) * plot.h;
  g.save();
  g.strokeStyle = c.surfaceEdge;
  g.lineWidth = 1;
  g.beginPath();
  for (const y of [plot.y + plot.h, yOf(top), yOf(top / 2)]) {
    g.moveTo(plot.x, Math.round(y) + 0.5);
    g.lineTo(plot.x + plot.w, Math.round(y) + 0.5);
  }
  g.stroke();
  const lw = Math.max(1.5, Math.min(3, area.h / 60));
  // The preferred route last, over the rest.
  for (let i = d.links.length - 1; i >= 0; i--) {
    const l = d.links[i]!;
    const pts = l.history.filter((p) => p.at >= from);
    g.strokeStyle = colors[i]!;
    g.fillStyle = colors[i]!;
    g.lineWidth = lw;
    g.lineJoin = 'round';
    g.beginPath();
    let pen = false;
    for (const p of pts) {
      const v = valueOf(p, metric);
      if (v === null) {
        pen = false;
        continue;
      }
      if (pen) g.lineTo(xOf(p.at), yOf(v));
      else g.moveTo(xOf(p.at), yOf(v));
      pen = true;
    }
    g.stroke();
    // Dots where there's room for them, and always on a lone point.
    const room = plot.w / Math.max(1, pts.length) >= lw * 5;
    pts.forEach((p, k) => {
      const v = valueOf(p, metric);
      if (v === null) return;
      const lone = valueOf(pts[k - 1] ?? p, metric) === null && valueOf(pts[k + 1] ?? p, metric) === null;
      if (!room && !lone && k !== pts.length - 1) return;
      g.beginPath();
      g.arc(xOf(p.at), yOf(v), lw * 1.3, 0, Math.PI * 2);
      g.fill();
    });
    // Failed measurements: a red tick at the bottom.
    g.fillStyle = c.alert;
    for (const p of pts) if (valueOf(p, metric) === null && (metric === 'down' || p.down === null)) g.fillRect(xOf(p.at) - 1.5, area.y + area.h - tickH, 3, tickH);
  }
  g.restore();
  if (axisLabel) {
    const f = { size: MIN_PX, family: theme.fonts.sans, color: c.inkDim, align: 'right' as const };
    kit.drawTracked(g, `${mbpsText(ctx.locale, top)} ${MBPS}`, area.x + area.w, yOf(top) + MIN_PX + 2, f);
  }
}

/** Width of `▼ 425  ▲ 310`, or draws it from x on `base`. */
function pair(g: Graphics, ctx: Ctx, p: LinkPoint | null, x: number, base: number, size: number, draw: boolean): number {
  const { kit, theme } = ctx;
  const c = theme.colors;
  const f = { size, family: theme.fonts.sansBold, color: c.ink };
  if (!p || p.down === null) {
    const dash = { ...f, color: p ? c.alert : c.inkFaint };
    return draw ? kit.drawTracked(g, '—', x, base, dash) : kit.measureTracked(g, '—', dash);
  }
  const aw = size * 0.75;
  let w = 0;
  for (const [dir, v] of [['down', p.down], ['up', p.up]] as const) {
    if (v === null) continue;
    if (w) w += size * 0.6;
    if (draw) arrow(g, x + w + aw * 0.45, base, size, dir, dir === 'down' ? c.accent : c.inkDim);
    w += aw;
    const text = mbpsText(ctx.locale, v);
    w += draw ? kit.drawTracked(g, text, x + w, base, f) : kit.measureTracked(g, text, f);
  }
  return w;
}

function render(g: Graphics, ctx: Ctx): void {
  const d = linksOf(ctx.sources);
  if (!d) return drawMessage(g, ctx, ctx.t(LOOKING));
  if (!d.links.length) {
    if (d.error === 'curl not found') return drawMessage(g, ctx, ctx.t(NO_CURL), ctx.t(NO_CURL_HOW));
    if (d.error === 'no default route') return drawMessage(g, ctx, ctx.t(NO_ROUTE));
    if (d.error === 'no such interface') return drawMessage(g, ctx, ctx.t(NO_IFACE));
    return drawMessage(g, ctx, ctx.t(LOOKING));
  }
  const names = linkNames(ctx, d.links);
  const running = d.running ? (names[d.links.findIndex((l) => l.iface === d.running)] ?? d.running) : null;
  if (d.links.every((l) => !l.history.length)) {
    if (d.error === 'curl not found') return drawMessage(g, ctx, ctx.t(NO_CURL), ctx.t(NO_CURL_HOW));
    if (running) return drawMessage(g, ctx, fill(ctx.t(MEASURING), { name: running }));
    return drawMessage(g, ctx, fill(ctx.t(FIRST_IN), { d: ctx.fmt.duration(Math.max(60_000, (d.nextAt ?? ctx.now) - ctx.now), { round: 'up' }) }));
  }
  const { box, kit, theme } = ctx;
  const c = theme.colors;
  const metric: Metric = ctx.options.graph === 'up' ? 'up' : 'down';
  const colors = linkColors(ctx, d.links.length);
  const sw = (s: number) => Math.max(6, Math.round(s * 0.7));

  // Too short for a graph: one line, "Cable ▼ 925 ▲ 610 · Wi-Fi ▼ 498 ▲ 330".
  if (box.h < 60) {
    let s = clamp(Math.round(box.h * 0.5), MIN_PX, 22);
    const fName = (size: number) => ({ size, family: theme.fonts.sans, color: c.inkDim });
    const widthAt = (size: number) => d.links.reduce((w, l, i) => w + kit.measureTracked(g, names[i]!, fName(size)) + size * 0.4 + pair(g, ctx, l.last, 0, 0, size, false) + size * 1.2, 0);
    while (s > MIN_PX && widthAt(s) > box.w) s--;
    const base = box.y + box.h / 2 + s * 0.36;
    let x = box.x;
    d.links.forEach((l, i) => {
      if (x >= box.x + box.w) return;
      x += kit.drawTracked(g, names[i]!, x, base, fName(s)) + s * 0.4;
      x += pair(g, ctx, l.last, x, base, s, true) + s * 1.2;
    });
    return;
  }

  const s = clamp(Math.round(Math.min(box.h * 0.085, box.w / 22)), MIN_PX, 20);
  const big = clamp(Math.round(s * 1.5), MIN_PX, 34);
  const fName = { size: s, family: theme.fonts.sans, color: c.inkDim };
  const fUnit = { size: MIN_PX, family: theme.fonts.sans, color: c.inkFaint };
  const legendRow = (i: number, x: number, base: number, w: number) => {
    const l = d.links[i]!;
    g.fillStyle = colors[i]!;
    g.fillRect(x, base - big * 0.42, sw(s), Math.max(2, Math.round(s * 0.25)));
    const nx = x + sw(s) + s * 0.5;
    const label = l.iface === d.running ? `${names[i]} …` : names[i]!;
    kit.drawTracked(g, kit.truncate(g, label, Math.max(s * 3, w * 0.4), fName), nx, base, fName);
    const pw = pair(g, ctx, l.last, 0, 0, big, false);
    const uw = kit.measureTracked(g, MBPS, fUnit);
    const showUnit = nx + kit.measureTracked(g, label, fName) + s + pw + uw + s * 0.4 <= x + w;
    const px = x + w - pw - (showUnit ? uw + s * 0.4 : 0);
    pair(g, ctx, l.last, px, base, big, true);
    if (showUnit) kit.drawTracked(g, MBPS, x + w, base, { ...fUnit, align: 'right' });
  };
  const lh = big * 1.35;
  const footer = box.h >= 120;
  const fAxis = { size: MIN_PX, family: theme.fonts.sans, color: c.inkFaint };
  const drawFooter = (x: number, w: number) => {
    if (!footer) return;
    const y = box.y + box.h - 2;
    const span = fill(ctx.t(LAST_SPAN), { d: ctx.fmt.duration(spanOf(d), { compact: true }) });
    const left = `${span} · ${ctx.t(metric === 'down' ? DOWN_GRAPH : UP_GRAPH)}`;
    kit.drawTracked(g, kit.truncate(g, left, w * 0.55, fAxis), x, y, fAxis);
    const right = running ? fill(ctx.t(MEASURING), { name: running }) : d.nextAt ? fill(ctx.t(NEXT_IN), { d: ctx.fmt.duration(Math.max(60_000, d.nextAt - ctx.now), { round: 'up' }) }) : '';
    if (right) kit.drawTracked(g, kit.truncate(g, right, w * 0.42, fAxis), x + w, y, { ...fAxis, align: 'right' });
  };

  // A wide strip: the figures in a column on the left, the graph beside them.
  if (box.w >= box.h * 2.6 && box.w >= 420) {
    const rows = Math.max(1, Math.min(d.links.length, Math.floor(box.h / lh)));
    const legW = Math.min(box.w * 0.45, Math.max(...d.links.slice(0, rows).map((l, i) => sw(s) + s * 0.5 + kit.measureTracked(g, names[i]!, fName) + s + pair(g, ctx, l.last, 0, 0, big, false) + s * 0.4 + kit.measureTracked(g, MBPS, fUnit))));
    let y = box.y + (box.h - rows * lh) / 2;
    for (let i = 0; i < rows; i++) {
      y += lh;
      legendRow(i, box.x, y - lh * 0.28, legW);
    }
    const px = box.x + legW + s * 1.2;
    const bottom = box.y + box.h - (footer ? MIN_PX * 1.6 : 0);
    drawPlot(g, ctx, d, metric, { x: px, y: box.y + 2, w: box.x + box.w - px, h: bottom - box.y - 2 }, colors, true);
    drawFooter(px, box.x + box.w - px);
    return;
  }

  // The figures on top, one row per interface (as many as fit in 45 %), the graph under them.
  const rows = Math.max(1, Math.min(d.links.length, Math.floor((box.h * 0.45) / lh)));
  for (let i = 0; i < rows; i++) legendRow(i, box.x, box.y + lh * (i + 1) - lh * 0.28, box.w);
  const top = box.y + rows * lh + s * 0.4;
  const bottom = box.y + box.h - (footer ? MIN_PX * 1.6 : 0);
  if (bottom - top >= 24) drawPlot(g, ctx, d, metric, { x: box.x, y: top, w: box.w, h: bottom - top }, colors, bottom - top >= 50);
  drawFooter(box.x, box.w);
}

export const links = defineWidget({
  id: 'links',
  name: L('Speed of each connection', 'Velocidad de cada conexión', 'Geschwindigkeit jeder Verbindung', '各连接的速度', '各連線的速度'),
  description: L(
    'The speed of each way out to the internet, cable and Wi-Fi apart: the last download and upload of each, big, and a graph of the day, one line per interface. Measured every hour by default; how often, in the source\'s options.',
    'La velocidad de cada salida a internet, cable y Wi-Fi por separado: la última bajada y subida de cada una, en grande, y una gráfica del día, una línea por interfaz. Se mide cada hora por defecto; cada cuánto, en las opciones de la fuente.',
    'Die Geschwindigkeit jedes Wegs ins Internet, Kabel und WLAN getrennt: der letzte Download und Upload jeder Schnittstelle, groß, und eine Grafik des Tages, eine Linie pro Schnittstelle. Standardmäßig stündlich gemessen; wie oft, in den Optionen der Quelle.',
    '每个互联网出口的速度，有线和 Wi-Fi 分开显示：各自最近一次的下载和上传速度（大字），以及当天的曲线，每个接口一条线。默认每小时测量一次；频率可在数据源选项中设置。',
    '每個網際網路出口的速度，有線和 Wi-Fi 分開顯示：各自最近一次的下載和上傳速度（大字），以及當天的曲線，每個介面一條線。預設每小時測量一次；頻率可在資料來源選項中設定。',
  ),
  icon: 'gauge',
  category: 'system',
  tags: ['network', 'speedtest', 'bandwidth', 'wifi', 'ethernet', 'graph'],
  size: { min: { w: 140, h: 30 }, preferred: { w: 480, h: 240 } },
  sources: [LINKS_SOURCE],
  options: t.object({
    graph: t.enum(['down', 'up'] as const, {
      default: 'down',
      label: L('Graph', 'Gráfica', 'Grafik', '曲线', '曲線'),
      labels: { down: L('Download', 'Bajada', 'Download', '下载', '下載'), up: L('Upload', 'Subida', 'Upload', '上传', '上傳') },
    }),
  }),
  redraw: 'minute',
  /** Nothing measured yet. */
  empty: ({ sources }) => {
    const d = linksOf(sources);
    return !!d && d.links.every((l) => !l.history.length);
  },
  render(g, ctx) {
    clipped(g, ctx, () => render(g, ctx));
  },
  demo: ({ now }) => ({ sources: { [LINKS_SOURCE]: demoLinks(now) } }),
});
