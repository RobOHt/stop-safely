<!-- source: https://developers.gorgias.com/reference/errors.md -->
---
updatedAt: 2025-09-16T01:47:15.000Z
agentTools:
  projectIndex: https://developers.gorgias.com/llms.txt
---

# Errors

The Gorgias API uses conventional HTTP response codes to indicate the success or failure of an API request.

<Table align={["left","left","left"]}>
  <thead>
    <tr>
      <th style={{ textAlign: "left" }}>
        Status code
      </th>

      <th style={{ textAlign: "left" }}>
        Meaning
      </th>

      <th style={{ textAlign: "left" }}>
        Description
      </th>
    </tr>
  </thead>

  <tbody>
    <tr>
      <td style={{ textAlign: "left" }}>
        2xx
      </td>

      <td style={{ textAlign: "left" }}>
        Success
      </td>

      <td style={{ textAlign: "left" }}>
        The request succeeded. Everything worked as expected.
      </td>
    </tr>

    <tr>
      <td style={{ textAlign: "left" }}>
        400
      </td>

      <td style={{ textAlign: "left" }}>
        Bad Request
      </td>

      <td style={{ textAlign: "left" }}>
        The request is invalid. Mainly due to:\
        • required parameters not specified\
        • parameters having invalid values\
        • unknown parameters were specified.  

        Read the `error` attribute contained in the data of the HTTP response to have more detailed information and understand the change you need to make to perform your request.
      </td>
    </tr>

    <tr>
      <td style={{ textAlign: "left" }}>
        401
      </td>

      <td style={{ textAlign: "left" }}>
        Unauthorized
      </td>

      <td style={{ textAlign: "left" }}>
        The request was not authenticated. Mainly due to:\
        • invalid or expired API token\
        • missing API token  

        Read [Authentication](https://developers.gorgias.com/reference/authentication) section to know how to authenticate your requests.
      </td>
    </tr>

    <tr>
      <td style={{ textAlign: "left" }}>
        403
      </td>

      <td style={{ textAlign: "left" }}>
        Forbidden
      </td>

      <td style={{ textAlign: "left" }}>
        The API token provided does not have the permissions to perform the request. This is mainly due to the role associated with the user performing the request.\
        See permissions associated with your role: [user permissions per role](https://docs.gorgias.com/user/adding-team-members#user_permissions).
      </td>
    </tr>

    <tr>
      <td style={{ textAlign: "left" }}>
        404
      </td>

      <td style={{ textAlign: "left" }}>
        Not found
      </td>

      <td style={{ textAlign: "left" }}>
        The requested resource does not exist. It can be a ticket, a customer, etc... Most of the time, it means that the resource has been deleted.
      </td>
    </tr>

    <tr>
      <td style={{ textAlign: "left" }}>
        409
      </td>

      <td style={{ textAlign: "left" }}>
        Conflict
      </td>

      <td style={{ textAlign: "left" }}>
        The request tried to create or update a resource with an identifier already in use. E.g: Attempting to create a customer with an email address already used by another customer.
      </td>
    </tr>

    <tr>
      <td style={{ textAlign: "left" }}>
        413
      </td>

      <td style={{ textAlign: "left" }}>
        Payload Too Large
      </td>

      <td style={{ textAlign: "left" }}>
        The request failed because the payload is too large. Most of the time, it means that you've attempted to upload files above the size limit.
      </td>
    </tr>

    <tr>
      <td style={{ textAlign: "left" }}>
        429
      </td>

      <td style={{ textAlign: "left" }}>
        Too Many Requests
      </td>

      <td style={{ textAlign: "left" }}>
        The request failed because you performed too many requests in a period of time. In such scenario, you need to retry later.\
        Read more information and learn how to handle this scenario programmatically in the [Limitations](https://developers.gorgias.com/reference/limitations)  section.
      </td>
    </tr>

    <tr>
      <td style={{ textAlign: "left" }}>
        5xx
      </td>

      <td style={{ textAlign: "left" }}>
        Server Errors
      </td>

      <td style={{ textAlign: "left" }}>
        The request is valid but something when wrong on our side. These are rare.
      </td>
    </tr>
  </tbody>
</Table>