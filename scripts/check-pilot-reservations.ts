import { privatePacket } from "./private-packet";
import { checkPilotReservations, pilotColumns, PilotInputError } from "@/modules/reservations/domain/pilot-import";

async function run() {
  const [directory, ...extra] = process.argv.slice(2);
  if (!directory || extra.length) throw new Error();
  if (directory === "--headers") return console.log(pilotColumns);
  const packet = await privatePacket(directory);
  console.log(JSON.stringify(await checkPilotReservations(await packet.json("reservations.json"), packet.read)));
}

run().catch(error => {
  const detail = error instanceof PilotInputError ? { code: error.message, file: error.file, record: error.record } : { code: "invalid_packet" };
  console.error(JSON.stringify({ checked: false, imported: false, ...detail }));
  process.exitCode = 1;
});
