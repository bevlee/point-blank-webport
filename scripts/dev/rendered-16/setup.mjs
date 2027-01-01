import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
const assets = resolve("../public/assets"),
  html = readFileSync("../index.html", "utf8").replace(/<script.*script>/, "");
export async function setup(p, i) {
  p.on("console", (m) => {
    if (/TRACE|WebGL.*lost|Too many active/i.test(m.text()))
      console.log(Date.now(), i, m.text().slice(0, 95));
  });
  p.on("pageerror", (e) => console.log("pageerror", i, e.stack.slice(0, 450)));
  p.on("console", (m) => {
    if (
      i === 0 &&
      /fallback|Failed to load real level|WebGL: CONTEXT|\[preload\]|real assets/i.test(m.text())
    )
      console.log(m.text().slice(0, 165));
  });
  await p.route("https://pb.bevsoft.com/assets/**", (route) => {
    const file = resolve("../public", "." + decodeURIComponent(new URL(route.request().url()).pathname));
    return file.startsWith(assets + "/") && existsSync(file)
      ? route.fulfill({ path: file })
      : route.fulfill({ status: 404, body: "" });
  });
  await p.route("https://pb.bevsoft.com/qa-render", (r) =>
    r.fulfill({ contentType: "text/html", body: html }),
  );
  await p.goto("https://pb.bevsoft.com/qa-render");
  await p.route("https://pb.bevsoft.com/qa-client.js", (r) => r.fulfill({ path: "dist/client.js" }));
  await p.addStyleTag({ path: "dist/point-blank-webport.css" });
  await p.addScriptTag({ url: "/qa-client.js" });
  if (i >= Number(process.env.PB_RENDER_COUNT)) return;
  await p.evaluate((i) => window.prepare(i % 2), i);
  console.log("prepared", i);
}
