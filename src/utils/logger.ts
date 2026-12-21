import { formatWithOptions, styleText } from 'util';
import { createConsola, LogLevels } from 'consola';

const ERROR = { text: 'ERROR', color: 'red' } as const;
const INFO = { text: 'INFO ', color: 'cyan' } as const;
const LABELS: Record<string, { text: string; color: 'cyan' | 'yellow' | 'red' | 'gray' }> = {
  error: ERROR,
  fatal: ERROR,
  warn: { text: 'WARN ', color: 'yellow' },
  debug: { text: 'DEBUG', color: 'gray' },
  trace: { text: 'TRACE', color: 'gray' },
};

/** Local time as `YYYY-MM-DD HH:mm:ss`; long runs span several days, so the date is included. */
export function formatLogTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

let verbosity = 0;
/** Sets which log lines are printed: 1 (`-v`) adds `debug`, 2 (`-vv`) also `trace`. */
export function setVerbosity(level: number): void {
  verbosity = level;
}

/**
 * Logger for everything that reports on running work. Prints `<time> <level> [tag] message` to stderr.
 * Use `logger.withTag('name')` per area.
 *
 * Plain `console.log` is only for command results, such as lists and status reports, so that stdout can be piped.
 */
export const logger = createConsola({
  // The reporter filters by verbosity, because tagged loggers do not follow a level that is set later
  level: LogLevels.trace,
  reporters: [
    {
      log({ type, tag, date, args }) {
        if ((type === 'debug' && verbosity < 1) || (type === 'trace' && verbosity < 2)) return;
        const label = LABELS[type] ?? INFO;
        // styleText leaves out colors when the stream is not a terminal or NO_COLOR is set
        const stream = process.stderr;
        const line = [
          styleText('dim', formatLogTime(date), { stream }),
          styleText(label.color, label.text, { stream }),
          ...(tag ? [styleText('dim', `[${tag}]`, { stream })] : []),
          formatWithOptions({}, ...args),
        ].join(' ');
        // console.* writes synchronously to terminals and files, so nothing is lost on process.exit()
        console.error(line);
      },
    },
  ],
});

/** Seconds since `startMs`, e.g. `12.3s`. */
export function elapsed(startMs: number): string {
  return `${((Date.now() - startMs) / 1000).toFixed(1)}s`;
}
