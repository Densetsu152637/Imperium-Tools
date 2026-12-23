import { check, Disk } from './store';
import * as text from './util/index.js';
export { LIMIT } from './store.js';

export function run() {
  const disk = new Disk();
  return disk.save('a') && check<string>('b') && text.trim(' x ');
}

export const filtered = (keys: string[]) => keys.filter(check);
