/** A provider rejection whose HTTP status survives wrapping by processing jobs. */
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly retryAt?: number;

  constructor(message: string, status: number, retryAt?: number) {
    super(message);
    this.status = status;
    this.retryAt = retryAt;
  }

  get permanent(): boolean {
    return (
      this.status >= 400 &&
      this.status < 500 &&
      ![408, 425, 429].includes(this.status)
    );
  }
}

export { retryAtFromHeader } from '#lib/server/network.ts';
