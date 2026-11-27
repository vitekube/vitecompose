import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const seedPath = process.env.SEED_FILE ?? "/data/seed.txt";

const server = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }
  let seed = "(unseeded)";
  try {
    seed = readFileSync(seedPath, "utf8").trim();
  } catch {
    // Missing seed file until the seed stage runs.
  }
  res.writeHead(200, { "content-type": "text/plain" });
  res.end(seed);
});

server.listen(8080, "0.0.0.0", () => {
  console.log("example-app listening on 8080");
});
