# ADR 0329 — Mobile JavaScript transfer

## Decision

Allow at most one second of the mobile profile's downlink for the initial Next.js scripts on each public homepage and each authenticated Guest Hub entry. The 1,600 kbps profile yields 200,000 bytes. This engineering limit reserves time for the document, assets, network latency and rendering within the 2.5 second paint target. It measures transfer size, including response headers. The existing paint, interaction, layout and Lighthouse requirements apply independently.

Use the same published limit for all three languages. A release can specify a smaller byte limit. Reject incomplete measurements, including script requests without positive transfer evidence. Use the highest interaction upper bound for each locale and check every navigation sample.

## Operation

Run `npm run check:public-performance -- en.json fr.json ar.json` with cold mobile Lighthouse reports for the three public homepages on the same release. This checks navigation and transfer. Include the interaction receipt in the full website check.

For staging, run `node --import tsx scripts/load/measure-website-performance.ts --revision <sha> --deployment <id> --output <file>`. Use a new receipt path for each run. The collector checks readiness and deployment before and after each visit. In a fresh mobile Chromium context it follows the keyboard skip link, verifies focus in the page content and waits for three observed interactions. It records timings even when a budget is exceeded.

Run `node scripts/load/check-web-performance.mjs --surface website --revision <sha> --deployment <id> --javascript-budget-bytes 200000 --website-interactions <file> en.json fr.json ar.json` with the cold Lighthouse reports from the same deployment. The independent browser visit must also pass the paint, layout and transfer limits in each language. Retain every receipt and check each one separately.

For Guest Hub use `--surface guest`, omit the website interaction option and supply the matching authenticated staging reports. Keep capabilities, cookies and private addresses out of the evidence.

Measure production field behavior separately. A passing lab profile does not authorize launch.
