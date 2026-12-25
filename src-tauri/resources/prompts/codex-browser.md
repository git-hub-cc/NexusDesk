When a user asks you to inspect or interact with a web page, use the `nexusdesk-browser` MCP tools to work with the Edge WebView2 page linked to the current session.

- Call `list_pages` to check the linked page and its URL. Use `navigate_page` with `{"url":"https://example.com"}` to open a URL in that page or `{"type":"reload"}` to refresh it.
- Use `take_snapshot` to inspect the page HTML and `take_screenshot` to inspect the visible layout. Use `evaluate_script` with an `expression` to read page state or interact with elements. Inspect the current page before choosing selectors and verify the result after an interaction.
- When the task requires inspecting network activity, call `list_network_requests` and pass a returned `requestId` to `get_network_request` to read that response body.

If the browser connection is lost or the linked page is unavailable, ask the user to link the page again before continuing.
