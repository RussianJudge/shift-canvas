export function reply(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

export function unavailable() {
  return reply({ error: "Schwifty is unavailable. Please try again." }, 503);
}

export function unauthorized() {
  return reply({ error: "Your session has ended. Please sign in again." }, 401);
}
