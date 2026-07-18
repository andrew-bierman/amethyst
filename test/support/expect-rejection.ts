/**
 * Awaits `promise`, expecting it to reject, and returns the caught error.
 *
 * Under the Workers-pool test harness, a rejection that crosses a real RPC
 * boundary must have its rejection handler attached synchronously, or the
 * harness's unhandled-rejection tracking flags a false-positive failure --
 * hence `.catch()` here rather than a bare `await expect(promise).rejects`.
 * Custom Error subclasses also do NOT survive `instanceof` across an RPC
 * boundary -- callers should assert on `.name`/`.message`, not the class.
 */
export async function expectRejection(promise: Promise<unknown>): Promise<Error> {
  let error: unknown;
  await promise.catch((e: unknown) => {
    error = e;
  });
  if (!(error instanceof Error)) {
    throw new Error(
      "expected the promise to reject with an Error, but it resolved or rejected with a non-Error value",
    );
  }
  return error;
}
