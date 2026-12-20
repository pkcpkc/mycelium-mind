import { formatWithOptions, styleText } from 'util';
import { createConsola, LogLevels } from 'consola';

const LABELS: Record<string, { text: string; color: 'cyan' | 'yellow' | 'red' }> = {
  error: { text: 'ERROR', color: 'red' },
  fatal: { text: 'ERROR', color: 'red' },
  warn: { text: 'WARN ', color: 'yellow' },
};
const INFO = { text: 'INFO ', color: 'cyan' } as const;

/** Local time as `YYYY-MM-DD HH:mm:ss`; long runs span several days, so the date is included. */
export function formatLogTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

let lastLog = 0;
/** Time of the last printed log line in ms, or 0. */
export const lastLogTime = () => lastLog;

/**
 * Logger for everything that reports on running work. Prints `<time> <level> [tag] message`,
 * with warnings and errors on stderr. Use `logger.withTag('name')` per area.
 *
 * Plain `console.log` is only for command results, such as lists and status reports.
 */
export const logger = createConsola({
  // Set explicitly: consola hides info messages by default in test environments
  level: LogLevels.info,
  reporters: [
    {
      log({ type, tag, date, args }) {
        lastLog = Date.now();
        const label = LABELS[type] ?? INFO;
        const isProblem = type in LABELS;
        const stream = isProblem ? process.stderr : process.stdout;
        // styleText leaves out colors when the stream is not a terminal or NO_COLOR is set
        const line = [
          styleText('dim', formatLogTime(date), { stream }),
          styleText(label.color, label.text, { stream }),
          ...(tag ? [styleText('dim', `[${tag}]`, { stream })] : []),
          formatWithOptions({}, ...args),
        ].join(' ');
        // console.* writes synchronously to terminals and files, so nothing is lost on process.exit()
        if (type === 'warn') console.warn(line);
        else if (isProblem) console.error(line);
        else console.log(line);
      },
    },
  ],
});

/** Seconds since `startMs`, e.g. `12.3s`. */
export function elapsed(startMs: number): string {
  return `${((Date.now() - startMs) / 1000).toFixed(1)}s`;
}
