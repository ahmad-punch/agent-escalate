import { defineConfig } from "tsup";

export default defineConfig({
  entry: { cli: "src/cli.ts" },
  format: "esm",
  target: "node22",
  platform: "node",
  clean: true,
  // node:sqlite only exists with its prefix, so the prefix must survive bundling.
  removeNodeProtocol: false,
});
