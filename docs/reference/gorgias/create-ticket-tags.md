<!-- source: https://developers.gorgias.com/reference/create-ticket-tags.md -->
---
updatedAt: 2026-04-20T19:43:50.000Z
agentTools:
  projectIndex: https://developers.gorgias.com/llms.txt
---

# Add ticket tags

Add tags to a ticket.

# OpenAPI definition

```json
{
  "security": [
    {
      "basicAuth": []
    }
  ],
  "info": {
    "description": "The Gorgias REST API. Please go to https://developers.gorgias.com for more details.",
    "title": "Gorgias REST API",
    "version": "1.0.0"
  },
  "servers": [
    {
      "url": "https://{domain}.gorgias.com",
      "variables": {
        "domain": {
          "default": "your-domain"
        }
      }
    }
  ],
  "x-readme": {
    "proxy-enabled": false
  },
  "paths": {
    "/api/tickets/{ticket_id}/tags": {
      "post": {
        "summary": "Add ticket tags",
        "operationId": "create-ticket-tags",
        "description": "Add tags to a ticket.",
        "parameters": [
          {
            "in": "path",
            "name": "ticket_id",
            "description": "The ID of the ticket.",
            "required": true,
            "schema": {
              "type": "integer"
            }
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "properties": {
                  "names": {
                    "type": "array",
                    "description": "The names of the tags.",
                    "example": [
                      "refund",
                      "billing"
                    ],
                    "items": {
                      "type": "string"
                    }
                  },
                  "ids": {
                    "type": "array",
                    "description": "The IDs of the tags.",
                    "example": [
                      12,
                      34
                    ],
                    "items": {
                      "type": "integer"
                    }
                  }
                }
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "No content."
          }
        },
        "tags": [
          "Tickets"
        ]
      }
    }
  },
  "tags": [
    {
      "name": "Tickets"
    }
  ],
  "openapi": "3.1.0",
  "components": {
    "securitySchemes": {
      "basicAuth": {
        "type": "http",
        "scheme": "basic",
        "description": "The username will be the email address of your Gorgias account and the password will be your API key."
      }
    }
  }
}
```