export function hasExactRequestOrigin(request: Request): boolean {
  return request.headers.get("origin") === new URL(request.url).origin;
}
