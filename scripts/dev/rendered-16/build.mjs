import { build } from "vite";
await build({
  configFile: false,
  logLevel: "error",
  define: {
    "import.meta.url": JSON.stringify("https://pb.bevsoft.com/qa-client.js"),
    "import.meta.env.VITE_MATCH_WEBTRANSPORT_URL": JSON.stringify("https://pb-wt.bevsoft.com/match-wt"),
  },
  build: {
    target: "es2022",
    lib: { entry: "client.ts", formats: ["iife"], name: "ProdTest", fileName: () => "client.js" },
  },
});
