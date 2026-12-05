/**
 * A test that prints a warning or an error fails.
 *
 * Measured on 2026-12-05, before this: a green run printed 46 of them. Most
 * were failures tests cause on purpose, logged by the app and asserted by
 * nobody. The rest were the tests' own defects: a bridge missing a method the
 * code calls, a log file written under a mocked path, a constructor mock
 * Vitest warned about. One was the app's: a false "spinner will persist"
 * warning, which also reached users' main.log. Printed and passing, they all
 * read as noise, and the next real one would have been lost among them.
 *
 * A test that causes a warning or an error on purpose spies on the logger,
 * which silences it, and asserts what was logged:
 *
 *   const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
 *   …
 *   expect(error).toHaveBeenCalledExactlyOnceWith('Failed to load config', new Error('Load failed'));
 *
 * Both loggers end at `console.warn` / `console.error` — the renderer's
 * directly, electron-log through its console transport, which takes the
 * methods it finds when it loads. This file runs before a test file imports
 * anything, and every test file gets a process of its own (measured: three
 * files, three pids), so it sees them all. What a test writes straight to
 * `process.stderr` it does not see.
 *
 * Without Node APIs: the browser suite (vitest.browser.config.mts) runs it
 * in Chromium.
 */

import { afterAll, afterEach } from 'vitest';

const printed: string[] = [];

function describeArgument(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

for (const level of ['warn', 'error'] as const) {
  const write = console[level];
  console[level] = (...args: unknown[]) => {
    printed.push(`console.${level}: ${args.map(describeArgument).join(' ')}`);
    // Still printed, so the output shows it next to the test that failed.
    write.apply(console, args);
  };
}

function failOnPrinted(where: string): void {
  if (printed.length === 0) return;
  const lines = printed.splice(0);
  throw new Error(
    `${where} printed ${lines.length} warning(s) or error(s) that no test asserted. `
      + 'Fix their cause, or, when the test causes them on purpose, spy on the logger and assert them:\n'
      + lines.join('\n'),
  );
}

afterEach(() => failOnPrinted('This test'));
// What a file prints outside its tests: at import, in beforeAll or afterAll.
afterAll(() => failOnPrinted('This file, outside its tests,'));
