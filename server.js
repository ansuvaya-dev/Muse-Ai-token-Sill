import { createServer } from "node:http";
import worker, { autoSetup } from "./bot.js";

const port = process.env.PORT || 3000;
createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = `https://${req.headers.host || "localhost"}${req.url}`;
    const request = new Request(url, {
      method: req.method,
      headers: req.headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
    });
    const response = await worker.fetch(request, process.env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error(error);
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("Server error");
  }
}).listen(port, async () => { console.log(`Bot server running on port ${port}`); try { await autoSetup(process.env); console.log("Webhook auto setup done"); } catch (e) { console.error("Webhook setup failed", e); } });
