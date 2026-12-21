import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";
import { appLocales } from "../src/i18n/routing";

// Both the parser script and the hydrated page import this same immutable module.
// Keep the module source out of client bundles and out of the localized HTML.
const ui = "src/modules/guest-hub/ui/";
const output = await build({
  entryPoints: [ui + "guest-view-reader.ts"], bundle: true, write: false, minify: true,
  legalComments: "eof", platform: "browser", format: "esm", target: "es2022"
});
const code = output.outputFiles[0].text;
const file = createHash("sha256").update(code).digest("hex") + ".js";
for (const [name, value] of [["code", { code }], ["file", { file }]] as const) {
  const path = ui + "guest-view-" + name + ".generated.json";
  await writeJson(path, value);
}

// Generate only the optional Guest scopes from the reviewed locale files.
const options = [
  "GuestProfile", "GuestStayDetails", "GuestIdentityDocuments", "GuestHouseRules",
  "GuestAgreement", "GuestServiceOrders", "Groceries", "Transfers"
];
for (const locale of appLocales) {
  const messages = JSON.parse(await readFile("messages/" + locale + ".json", "utf8")) as Record<string, unknown>;
  const entries = options.map(key => {
    if (!messages[key]) throw new Error("Missing Guest messages for " + locale + "/" + key);
    return [key, messages[key]] as const;
  });
  await writeJson(ui + "guest-options." + locale + ".generated.json", Object.fromEntries(entries));
}

async function writeJson(path: string, value: unknown) {
  const body = JSON.stringify(value);
  if (await readFile(path, "utf8").catch(() => "") !== body) await writeFile(path, body);
}
console.log("Guest view reader built", output.outputFiles[0].contents.byteLength, "bytes");
