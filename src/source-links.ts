/**
 * The `network/links` source: the speed of every interface with a way out to
 * the internet (cable, Wi-Fi…), each through itself, every few minutes,
 * with the history the graph draws. It only runs while a widget shows it.
 */
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineSource, t } from '@kiosko/sdk';
import { L } from './i18n.ts';
import { demoLinks, LinksMonitor, type LinksOptions, type LinksSaved, type LinksStore } from './links.ts';
import { execRun } from './ping.ts';
import { AGENT } from './source.ts';
import type { LinksData } from './links.ts';

export const linksOptions = t.object({
  everyMin: t.integer({
    default: 60,
    min: 5,
    max: 1440,
    unit: 'min',
    label: L('Measure every', 'Medir cada', 'Messen alle', '测量间隔', '測量間隔'),
    help: L(
      'Minutes between rounds; each round measures every interface in turn. Each interface moves about 1.5 times the size below (37.5 MB by default): two interfaces every hour is some 1.8 GB a day.',
      'Minutos entre rondas; cada ronda mide las interfaces una tras otra. Cada interfaz mueve 1,5 veces el tamaño de abajo (37,5 MB por defecto): dos interfaces cada hora son unos 1,8 GB al día.',
      'Minuten zwischen den Runden; jede Runde misst die Schnittstellen nacheinander. Jede Schnittstelle überträgt etwa das 1,5-Fache der Größe unten (standardmäßig 37,5 MB): zwei Schnittstellen jede Stunde sind rund 1,8 GB am Tag.',
      '两轮之间的分钟数；每轮依次测量各个接口。每个接口消耗约为下方大小的 1.5 倍（默认 37.5 MB）：两个接口每小时测一次约每天 1.8 GB。',
      '兩輪之間的分鐘數；每輪依次測量各個介面。每個介面消耗約為下方大小的 1.5 倍（預設 37.5 MB）：兩個介面每小時測一次約每天 1.8 GB。',
    ),
  }),
  downMb: t.integer({
    default: 25,
    min: 2,
    max: 500,
    unit: 'MB',
    label: L('Download size', 'Tamaño de la descarga', 'Download-Größe', '下载大小', '下載大小'),
    help: L(
      'Shared among the connections, plus half as much uploaded. Fast lines need more to be measured well: some 25 MB per 500 Mbit/s (100 MB for a 2 Gbit/s one), at the cost of the data.',
      'Repartido entre las conexiones, más la mitad de subida. Las líneas rápidas necesitan más para medirse bien: unos 25 MB por cada 500 Mbit/s (100 MB para una de 2 Gbit/s), a costa de los datos.',
      'Auf die Verbindungen verteilt, plus die Hälfte im Upload. Schnelle Leitungen brauchen mehr, um gut gemessen zu werden: rund 25 MB je 500 Mbit/s (100 MB bei 2 Gbit/s), auf Kosten der Daten.',
      '分摊到各个连接，另加一半的上传量。高速线路需要更多数据才能测准：每 500 Mbit/s 约 25 MB（2 Gbit/s 约 100 MB），代价是更耗流量。',
      '分攤到各個連線，另加一半的上傳量。高速線路需要更多資料才能測準：每 500 Mbit/s 約 25 MB（2 Gbit/s 約 100 MB），代價是更耗流量。',
    ),
    advanced: true,
  }),
  streams: t.integer({
    default: 4,
    min: 1,
    max: 16,
    label: L('Connections at once', 'Conexiones a la vez', 'Gleichzeitige Verbindungen', '同时连接数', '同時連線數'),
    help: L('One connection alone does not fill a fast line (over 1 Gbit/s needs several), as speed tests know.', 'Una sola conexión no llena una línea rápida (más de 1 Gbit/s necesita varias), como saben los tests de velocidad.', 'Eine Verbindung allein füllt keine schnelle Leitung (über 1 Gbit/s braucht mehrere), wie Geschwindigkeitstests wissen.', '单个连接无法跑满高速线路（1 Gbit/s 以上需要多个连接），测速工具都是这样做的。', '單一連線無法跑滿高速線路（1 Gbit/s 以上需要多個連線），測速工具都是這樣做的。'),
    advanced: true,
  }),
  upload: t.boolean({ default: true, label: L('Measure the upload too', 'Medir también la subida', 'Auch den Upload messen', '同时测量上传', '同時測量上傳'), advanced: true }),
  only: t.list(t.string({ placeholder: 'wlan0' }), {
    default: [],
    max: 8,
    label: L('Only these interfaces', 'Solo estas interfaces', 'Nur diese Schnittstellen', '仅这些接口', '僅這些介面'),
    help: L(
      'Empty: every interface with a default route. Otherwise their names (eth0, wlan0, en0) or, on Windows, their addresses.',
      'Vacío: todas las interfaces con ruta por defecto. Si no, sus nombres (eth0, wlan0, en0) o, en Windows, sus direcciones.',
      'Leer: alle Schnittstellen mit Standardroute. Sonst ihre Namen (eth0, wlan0, en0) oder unter Windows ihre Adressen.',
      '留空：所有带默认路由的接口。否则填接口名（eth0、wlan0、en0），Windows 上填其地址。',
      '留空：所有帶預設路由的介面。否則填介面名稱（eth0、wlan0、en0），Windows 上填其位址。',
    ),
    advanced: true,
  }),
  historyMs: t.duration({
    default: 24 * 3_600_000,
    min: 3_600_000,
    max: 7 * 86_400_000,
    label: L('History for the graph', 'Historia de la gráfica', 'Verlauf für die Grafik', '图表的历史时长', '圖表的歷史時長'),
  }),
});

/**
 * Where the history and the upload file live: in memory, not on the disk
 * ($XDG_RUNTIME_DIR, a tmpfs on Linux; else the system's temporary folder),
 * one folder per data folder. It outlives a restart of Kiosko, not one of the
 * machine: a day of speeds isn't worth wearing the disk for.
 */
export function ramDir(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_RUNTIME_DIR || tmpdir();
  return join(base, 'kiosko-network', createHash('sha256').update(dataDir).digest('hex').slice(0, 16));
}

/**
 * The history in a file in memory, or only in the process when it can't
 * write there (an isolated plugin writes nowhere but its data folder, which
 * is on the disk): then a restart of Kiosko starts it again. Never the disk.
 */
const ramStore = (dir: string, log?: (m: string) => void): LinksStore => {
  const file = join(dir, 'links.json');
  let writable = true;
  return {
    async load() {
      try {
        return JSON.parse(await readFile(file, 'utf8')) as LinksSaved;
      } catch {
        return {};
      }
    },
    async save(s) {
      if (!writable) return;
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(file, JSON.stringify(s));
      } catch (err) {
        writable = false;
        log?.(`network: the speed history stays in this process (can't write ${dir}: ${(err as Error).message})`);
      }
    },
  };
};

const exists = async (p: string) => {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
};

const monitors = new Map<string, LinksMonitor>();

export const linksSource = defineSource({
  id: 'links',
  name: L('Speed of each connection', 'Velocidad de cada conexión', 'Geschwindigkeit jeder Verbindung', '各连接的速度', '各連線的速度'),
  description: L(
    "Download and upload speed of every interface with a way out to the internet (cable, Wi-Fi…), each measured through itself with curl and Cloudflare's speed test, every few minutes (an hour by default), with a day of history, kept in memory (not on the disk).",
    'Velocidad de bajada y subida de cada interfaz con salida a internet (cable, Wi-Fi…), cada una medida por sí misma con curl y el test de velocidad de Cloudflare, cada pocos minutos (una hora por defecto), con un día de historia, guardada en memoria (no en el disco).',
    'Download- und Upload-Geschwindigkeit jeder Schnittstelle mit Weg ins Internet (Kabel, WLAN…), jede über sich selbst gemessen mit curl und dem Geschwindigkeitstest von Cloudflare, alle paar Minuten (standardmäßig stündlich), mit einem Tag Verlauf.',
    '每个可访问互联网的接口（有线、Wi-Fi…）的下载和上传速度，用 curl 和 Cloudflare 测速分别经由各自接口测量，每隔几分钟一次（默认每小时），保留一天的历史。',
    '每個可存取網際網路的介面（有線、Wi-Fi…）的下載和上傳速度，用 curl 和 Cloudflare 測速分別經由各自介面測量，每隔幾分鐘一次（預設每小時），保留一天的歷史。',
  ),
  options: linksOptions,
  intervalMs: 30_000,
  minIntervalMs: 15_000,
  timeoutMs: 15_000,
  async read(ctx): Promise<LinksData> {
    let m = monitors.get(ctx.dataDir);
    if (!m) {
      const dir = ramDir(ctx.dataDir);
      m = new LinksMonitor({ run: execRun, os: process.platform, exists, store: ramStore(dir, (s) => ctx.log(s)), log: (s) => ctx.log(s), agent: AGENT }, ctx.now);
      monitors.set(ctx.dataDir, m);
    }
    return m.read(ctx.options as unknown as LinksOptions, ctx.now, ctx.signal);
  },
  demo: ({ now }) => demoLinks(now),
});
