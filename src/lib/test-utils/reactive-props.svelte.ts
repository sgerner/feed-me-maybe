export function createReactiveBox<T>(initial: T): {
  current: T;
} {
  let value = $state(initial);
  return {
    get current() {
      return value;
    },
    set current(next: T) {
      value = next;
    },
  };
}
