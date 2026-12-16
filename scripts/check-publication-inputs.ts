import { privatePacket } from "./private-packet";
import { checkPublicationInputs } from "./publication-inputs";

async function run() {
  const [directory, ...extra] = process.argv.slice(2);
  if (!directory || extra.length) throw new Error();
  const packet = await privatePacket(directory);
  console.log(JSON.stringify(checkPublicationInputs(
    await packet.json("website-legal.json"), await packet.json("lead-capture.json"), await packet.json("reviewed.json")
  )));
}

run().catch(() => {
  console.error(JSON.stringify({ matched: false, published: false }));
  process.exitCode = 1;
});
