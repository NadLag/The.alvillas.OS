# ADR 0329 — Mobile JavaScript transfer

## Decision

Allow at most one second of the mobile profile's downlink for the initial Next.js scripts on each public homepage and each authenticated Guest Hub entry. The 1,600 kbps profile yields 200,000 bytes. This engineering limit reserves time for the document, assets, network latency and rendering within the 2.5 second paint target. It measures transfer size, including response headers. The existing paint, interaction, layout and Lighthouse requirements apply independently.

Use the same published limit for all three languages. A release can specify a smaller byte limit. Reject incomplete measurements, including script requests without positive transfer evidence. Use the highest interaction upper bound for each locale and check every navigation sample.

## Operation

Run `npm run check:public-performance -- en.json fr.json ar.json` with cold mobile Lighthouse reports for the three public homepages on the same release. This checks navigation and transfer. Include the interaction receipt in the full website check.

Use `node scripts/load/check-web-performance.mjs --surface website --revision <sha> --javascript-budget-bytes 200000 --website-interactions <file> en.json fr.json ar.json` for release acceptance. For Guest Hub use `--surface guest`, replace the website interaction option with `--deployment <id>` and supply the matching authenticated staging reports. Keep capabilities, cookies and private addresses out of the evidence.

Measure production field behavior separately. A passing lab profile does not authorize launch.
