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

export function createReactiveProps<T extends Record<string, unknown>>(
  initial: T,
): T {
  const props = $state(initial);
  return props;
}
