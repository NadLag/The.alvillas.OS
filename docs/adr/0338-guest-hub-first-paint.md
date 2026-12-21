# ADR 0338 | F-PRF-03 | Guest Hub first paint

## Decision

The private visit can finish before the application scripts. Use the existing Guest Hub browser decoder and public view schema to display the authorized property heading while the rest of the page loads. Build one content-addressed browser module with esbuild. Serve only its static code from the unlocalized asset path. The mobile collector counts its transfer alongside every initial Next.js script under the same 200,000 byte budget.

Keep only GuestAccess and GuestStay in the static entry document. Generate the remaining scoped translations directly from each locale file and load them only when the response grants an optional section. This reduces transfer before the parser can start the visit. No permission depends on loading a catalogue.

The fragment exchange still starts before importing the reader. Require a same-origin, unredirected, private, no-store visit, valid response bounds, the closed view schema and validity beyond the handover deadline. Assign only the property name to the heading's textContent. Recheck the current history entry, visibility, connectivity and deadline after asynchronous work. Clear the text on interruption or expiry. Leave the original response available for hydration, which checks the complete view again before enabling the stay. If the reader is unavailable, load the application schema and follow the existing full visit path.

After handover, apply the same private response checks to the original response and each cookie refresh. Reject redirects before forwarding the request body. Share bounded JSON decoding with the heading reader. Reject a response that expired before hydration finished. Retire the visible stay and invalidate pending reads at the effective expiry even if the guest leaves the page open in the foreground. The server continues to enforce every authorization check.

## Verification and rollback

Delay the application scripts in guest-hub-links.spec.ts. Check the heading before releasing them, one visit, the cookie-scoped refresh and removal of private content on loss of access. Cover cancellation and rejection of malformed or cacheable responses in guest-hub-visit-bootstrap.test.ts. Requalify all three languages on the next authorized protected release. Roll back the page and reader together without changing capabilities, authorization, provider bindings or stored records.
