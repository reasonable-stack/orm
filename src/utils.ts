const ASCII_STYLES = {
  black:   { open: '\x1b[30m', close: '\x1b[0m' },
  blue:    { open: '\x1b[34m', close: '\x1b[0m' },
  bold:    { open: '\x1b[1m',  close: '\x1b[0m' },
  cyan:    { open: '\x1b[36m', close: '\x1b[0m' },
  dim:     { open: '\x1b[2m',  close: '\x1b[0m' },
  green:   { open: '\x1b[32m', close: '\x1b[0m' },
  magenta: { open: '\x1b[35m', close: '\x1b[0m' },
  red:     { open: '\x1b[31m', close: '\x1b[0m' },
  white:   { open: '\x1b[37m', close: '\x1b[0m' },
  yellow:  { open: '\x1b[33m', close: '\x1b[0m' },
} as const;

const ascii: u.expand<{
  [K in keyof typeof ASCII_STYLES]: (str: string) => string;
} & {
  readonly default: (str: string) => string;
}> = Object.fromEntries(
  Object.entries(ASCII_STYLES)
        .map(([key, { open, close }]) => [key, (str: string) => `${open}${str}${close}`])
        .concat([['default', (str: string) => str]]),
);

export namespace u {
  export type ctor<T>   = new (...args: any[]) => T;
  export type expand<T> = T extends object ? { [K in keyof T]: T[K] }
                        : never;
  export type unwrap<T> = T extends Array<infer S>   ? S
                        : T extends Set<infer S>     ? S
                        : T extends WeakSet<infer S> ? S
                        : never;

  export const raise = (error: Error | string | unknown): never => {
    if (error instanceof Error)    throw error;
    if (typeof error === 'string') throw new Error(error);
                                   throw new Error('Unknown error');
  };

  export const self      = <T>(value: T): T => value;
  export const stringify = (obj: { toString(): string }) => obj.toString();
  export const into      = <T, S>(ctor: u.ctor<T> & { from: (value: S) => T }) => ctor.from.bind(ctor);

  export const black   = ascii.black;
  export const blue    = ascii.blue;
  export const bold    = ascii.bold;
  export const cyan    = ascii.cyan;
  export const dim     = ascii.dim;
  export const green   = ascii.green;
  export const magenta = ascii.magenta;
  export const red     = ascii.red;
  export const white   = ascii.white;
  export const yellow  = ascii.yellow;
}
