// netlify.toml headers do not apply to function responses, so they are set here.
// Every answer is data only: it can never run as a page on our origin.
const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

export function jsonResponse(status, body, headers) {
  return new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...headers } });
}
