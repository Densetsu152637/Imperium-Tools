export interface Saver {
  save(key: string): boolean;
}

export abstract class Base<T> {
  items: T[] = [];
}

export class Disk extends Base<string> implements Saver {
  save(key: string): boolean {
    return check(key);
  }
}

export class Memory implements Saver {
  save(key: string) {
    return key !== '';
  }
}

export function check(key: string): boolean {
  return key.length > 0;
}

export const LIMIT = 10
export const retry = (times: number) => times < LIMIT
