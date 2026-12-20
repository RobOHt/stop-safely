import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildClientSchema,
  parse,
  validate,
  type GraphQLSchema,
  type IntrospectionQuery,
} from 'graphql';
import { SHOPIFY_API_VERSION, SHOPIFY_OPERATIONS } from '../adapters/shopify';
import type { ReportJson } from '../core/types';

const DEFAULT_INTROSPECTION_PATH = resolve(
  process.cwd(),
  'schemas',
  'shopify-admin-2026-10.introspection.json',
);

interface RawIntrospectionFile {
  data?: IntrospectionQuery;
  __schema?: IntrospectionQuery['__schema'];
}

export function loadShopifyClientSchema(introspectionPath = DEFAULT_INTROSPECTION_PATH): GraphQLSchema {
  const raw = JSON.parse(readFileSync(introspectionPath, 'utf8')) as RawIntrospectionFile;
  const introspection: IntrospectionQuery = raw.data
    ? raw.data
    : { __schema: raw.__schema! };
  return buildClientSchema(introspection, { assumeValid: true });
}

export function validateShopifySchema(
  introspectionPath = DEFAULT_INTROSPECTION_PATH,
): ReportJson['schema'] {
  const schema = loadShopifyClientSchema(introspectionPath);
  const operations = Object.entries(SHOPIFY_OPERATIONS).map(([name, source]) => {
    try {
      const document = parse(source);
      const errors = validate(schema, document).map((err) => err.message);
      return {
        name,
        valid: errors.length === 0,
        errors,
      };
    } catch (err) {
      return {
        name,
        valid: false,
        errors: [err instanceof Error ? err.message : String(err)],
      };
    }
  });

  return {
    shopifyVersion: SHOPIFY_API_VERSION,
    operations,
  };
}
