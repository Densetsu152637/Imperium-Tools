export class Queue {
  push(item) {
    return item;
  }
}

export class Priority extends Queue {}

export function drain(queue) {
  return queue.push(1);
}
