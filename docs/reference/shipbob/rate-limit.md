<!-- source: https://developer.shipbob.com/2026-07/rate-limit.md -->
> This page is for version 2026-07 (default).
> For other versions, use one of these documentation indexes:
> - 2026-07 (default): https://developer.shipbob.com/2026-07/llms.txt
> - 2026-01: https://developer.shipbob.com/2026-01/llms.txt
> - 2025-07: https://developer.shipbob.com/2025-07/llms.txt
> - v2.0 (deprecated): https://developer.shipbob.com/v2.0/llms.txt
> - v1.0 (deprecated): https://developer.shipbob.com/v1.0/llms.txt
> - Experimental: https://developer.shipbob.com/experimental/llms.txt

> For clean Markdown of any page, append .md to the page URL.
> For a complete documentation index, see https://developer.shipbob.com/llms.txt.
> For AI client integration (Claude Code, Cursor, etc.), connect to the MCP server at https://developer.shipbob.com/_mcp/server.

# Rate limit

API calls will be rate-limited to 150 requests per-minute using a sliding window, and will be totalled per user, per application across calls to any of the ShipBob APIs.

Please give us time to process your requests. If you're sending too many requests too quickly, we'll respond with a 429 error code(TooManyRequests).

The API response headers also give you the following rate limit detailed information:

| Header              | Example | Description                                      |
| ------------------- | ------- | ------------------------------------------------ |
| `x-retry-after`     | 25      | Rate limit is exceeded. Try again in 25 seconds. |
| `x-remaining-calls` | 0       | You have 0 remaining calls.                      |

```javascript
{
    "statusCode": 429,
    "message": "Rate limit is exceeded. Try again in 25 seconds."
}
```