export namespace u {
  export type ctor<T>   = new (...args: any[]) => T;
  export type expand<T> = T extends object ? { [K in keyof T]: T[K] }
                        : never;

  export const raise = (error: Error | string | unknown): never => {
    if (error instanceof Error)    throw error;
    if (typeof error === 'string') throw new Error(error);
                                   throw new Error('Unknown error');
  };

  export const stringify = (obj: { toString(): string }) => obj.toString();
  export const into      = <T, S>(ctor: u.ctor<T> & { from: (value: S) => T }) => ctor.from.bind(ctor);
  export const self      = <T>(value: T): T => value;
}
