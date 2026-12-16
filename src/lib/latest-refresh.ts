/** Only the most recently started refresh may commit its result or status. */
export function createLatestRefresh() {
  let version = 0;
  return {
    async run<T>(
      read: () => Promise<T>,
      apply: (result: T) => void,
      onError: (cause: unknown) => void,
      onSettled: () => void,
    ) {
      const currentVersion = ++version;
      try {
        const result = await read();
        if (currentVersion === version) apply(result);
      } catch (cause) {
        if (currentVersion === version) onError(cause);
      } finally {
        if (currentVersion === version) onSettled();
      }
    },
    invalidate() {
      version += 1;
    },
  };
}
