// Bound a Playwright operation even when a renderer thread is stuck in a synchronous GPU call.
export async function bounded(label, operation, ms = 15000) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + " timed out after " + ms + " ms")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function startRenderers(pages) {
  const t = Date.now();
  // Finish a small batch of shader uploads at a time. Completed clients defer
  // continuous draws until every page has finished its real warm-up and first frame.
  for (let i = 0; i < pages.length; i += 4) {
    await Promise.all(
      pages.slice(i, i + 4).map(async (p, j) => {
        const info = await bounded(
          "graphics client " + (i + j),
          p.evaluate(() => window.graphics(window.r.mySlot)),
        );
        if (!info.gpu.includes("Vulkan") || /SwiftShader|llvmpipe/i.test(info.gpu))
          throw Error("unexpected GPU " + info.gpu);
        console.log("renderer ready", i + j, Date.now() - t);
      }),
    );
  }
  await Promise.all(
    pages.map((p, i) =>
      bounded(
        "first frames client " + i,
        p.evaluate(async () => {
          window.renderEnabled = true;
          const stats = window.report.graphics;
          while (stats.frames < 2 && !stats.lost) await new Promise((resolve) => setTimeout(resolve, 25));
          if (stats.lost) throw Error("lost WebGL context");
        }),
      ),
    ),
  );
  console.log("all rendering", Date.now() - t);
}
