import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "@covise/mcp";
const root = process.argv[2]!;
process.env.COVISE_E2E_PARTNER_KEY = "spike";
const created = createServer({ root });
const [a, b] = InMemoryTransport.createLinkedPair();
await created.server.connect(a);
const client = new Client({ name: "spike", version: "0" });
await client.connect(b);
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const t = r.content[0]!.text;
  try { return JSON.parse(t); } catch { return { error: r.isError, text: t }; }
};
const t0 = Date.now();
console.log("run:", JSON.stringify(await call("run", { wait_seconds: 600 })).slice(0, 200), `${Date.now() - t0}ms`);
const wait = async () => { for (;;) { const s = await call("load_status"); if (s.state !== "running") return s; await new Promise((r) => setTimeout(r, 2000)); } };
try {
  for (const [target, rps, seconds] of process.argv.slice(3).map((x) => x.split(":"))) {
    const cpu0 = process.cpuUsage(); const w0 = Date.now();
    console.log(`\n=== ${target} @ ${rps} rps for ${seconds}s:`, JSON.stringify(await call("load_test", { target, rps: Number(rps), seconds: Number(seconds) })).slice(0, 300));
    const s = await wait();
    const cpu = process.cpuUsage(cpu0); const wall = Date.now() - w0;
    console.log(`node process CPU: ${Math.round(((cpu.user + cpu.system) / 1000 / wall) * 100)}% of one core over ${wall} ms`);
    console.log(s.report ?? JSON.stringify(s));
  }
} finally {
  console.log("stop:", JSON.stringify(await call("stop")).slice(0, 120));
  await client.close(); await created.close();
}
