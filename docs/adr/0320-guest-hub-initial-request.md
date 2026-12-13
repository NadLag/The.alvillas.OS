# Start the initial Guest Hub visit during page load

The 360 px hosted profile in Frankfurt started the visit request at 2,448 ms and received its first byte 666 ms later. The Next.js script loader moved the start to 2,232 ms because the initial application modules were still loading. The Guest layout emits the static inline script so an initial document can start the request as the browser parses the HTML.

Use the existing token format and same-origin, private POST for an explicit Guest Hub fragment on a visible, online entry page. The browser holds the response in memory until the visit component claims it with the exact fragment. The existing response reader validates it and the component applies its request-generation checks. The capability stays in the fragment until the component clears it.

The pending request aborts if the page is hidden, closed, offline, or left unclaimed for twenty seconds. Every visit still reaches the original endpoint for authorization, audit and revocation checks. Returning visits and the interactive retry use the existing client flow.

The document-parsing candidate started the request at 1,173 ms. Its reply finished before the application modules, including the 38 KB transfer for the Zod runtime. The visitor and server share a Zod Mini schema for the closed visit response. The staff and configuration schemas retain their existing contracts.
