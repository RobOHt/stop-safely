// Refreshes the API contracts the tests validate against. Run with `npm run schemas`.
//
//  schemas/shopify-admin-2026-10.introspection.json  full introspection of Shopify's Admin GraphQL API 2026-10,
//      from the public docs proxy that Shopify's own GraphiQL explorer uses (no shop or token needed).
//  docs/reference/shipbob/*.md     ShipBob API 2026-07 reference pages (markdown versions published for agents).
//  docs/reference/gorgias/*.md     Gorgias REST API reference pages, each with its OpenAPI 3.1 fragment.
//
// The files are committed, so tests never need the network. Re-run when an API version changes and review the diff.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getIntrospectionQuery } from 'graphql';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const SHOPIFY_VERSION = '2026-10';
const SHIPBOB_PAGES = [
  'api/orders/get-orders',
  'api/orders/get-order',
  'api/orders/get-all-shipments-for-order',
  'api/orders/get-shipment-by-order-id-and-shipment-id',
  'api/orders/cancel-order',
  'api/orders/cancel-shipment',
  'api/orders/bulk-place-shipments-on-hold',
  'api/orders/bulk-release-shipments-from-hold',
  'api/orders/update-shipment-address',
  'rate-limit',
  'auth',
];
const GORGIAS_PAGES = [
  'create-ticket-message',
  'create-ticket-tags',
  'get-ticket',
  'limitations',
  'errors',
];

async function get(url: string, init?: RequestInit): Promise<string> {
  const res = await fetch(url, { ...init, headers: { 'user-agent': 'stop-safely-schema-fetch', ...(init?.headers ?? {}) } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.text();
}

async function save(rel: string, body: string) {
  const path = join(root, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
  console.log(`saved ${rel} (${body.length} bytes)`);
}

async function shopify() {
  const body = await get(`https://shopify.dev/admin-graphql-direct-proxy/${SHOPIFY_VERSION}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: getIntrospectionQuery({ descriptions: false, inputValueDeprecation: true }) }),
  });
  const json = JSON.parse(body) as { data?: unknown; errors?: unknown };
  if (!json.data) throw new Error(`Shopify introspection failed: ${body.slice(0, 300)}`);
  await save(`schemas/shopify-admin-${SHOPIFY_VERSION}.introspection.json`, JSON.stringify({ data: json.data }));
}

async function shipbob() {
  for (const page of SHIPBOB_PAGES) {
    const url = `https://developer.shipbob.com/2026-07/${page}.md`;
    try {
      await save(`docs/reference/shipbob/${page.replaceAll('/', '_')}.md`, `<!-- source: ${url} -->\n${await get(url)}`);
    } catch (e) {
      console.warn(`shipbob: skipped ${url}: ${(e as Error).message}`);
    }
  }
}

async function gorgias() {
  for (const page of GORGIAS_PAGES) {
    const url = `https://developers.gorgias.com/reference/${page}.md`;
    try {
      await save(`docs/reference/gorgias/${page}.md`, `<!-- source: ${url} -->\n${await get(url)}`);
    } catch (e) {
      console.warn(`gorgias: skipped ${url}: ${(e as Error).message}`);
    }
  }
}

await shopify();
await shipbob();
await gorgias();
