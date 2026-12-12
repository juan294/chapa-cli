import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "tsup";
import { expect, it, vi } from "vitest";
import { queueRecalculate } from "./insights.js";
import { EMPTY_TELEMETRY_STATS, queueTelemetry } from "./telemetry.js";

// Observe the real unref'ed children so the test waits for both successes and failures.
vi.mock("node:child_process", { spy: true });

function issueCertificates(dir: string) {
  function openssl(...args: string[]) {
    execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  }
  writeFileSync(join(dir, "index"), "");
  writeFileSync(join(dir, "serial"), "01\n");
  writeFileSync(join(dir, "ca.cnf"), `[ca]
default_ca = issuer
[issuer]
database = index
new_certs_dir = .
serial = serial
certificate = ca.pem
private_key = ca.key
default_days = 2
default_md = sha256
policy = names
[names]
commonName = supplied
[root]
basicConstraints = critical,CA:true
keyUsage = critical,keyCertSign
[local]
subjectAltName = IP:127.0.0.1
[other]
subjectAltName = DNS:other.invalid
[req]
distinguished_name = names
`);
  function request(name: string) {
    return ["req", "-config", "ca.cnf", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-subj", "/CN=" + name, "-keyout", name + ".key"];
  }
  openssl(...request("ca"), "-x509", "-extensions", "root", "-days", "2", "-out", "ca.pem");
  for (const name of ["valid", "wrong-host", "expired"]) {
    openssl(...request(name), "-out", name + ".csr");
    const dates = name === "expired" ? ["-startdate", "200101000000Z", "-enddate", "200102000000Z"] : [];
    openssl("ca", "-batch", "-config", "ca.cnf", "-extensions", name === "wrong-host" ? "other" : "local",
      "-notext", "-in", name + ".csr", "-out", name + ".pem", ...dates);
  }
}

function runCli(dir: string, url: string, ca?: string) {
  // Node loads the extra CA at process startup. Use an isolated home for the real CLI.
  const env = { HOME: dir, USERPROFILE: dir, NODE_EXTRA_CA_CERTS: ca };
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [join(dir, "index.mjs"), "unlink", "--server", url, "--json", "--token", "fixture-token"],
      { env, timeout: 5000 }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") return reject(error);
        resolve({ code: Number(error?.code ?? 0), stdout, stderr });
      });
  });
}

async function detached(run: () => void) {
  const calls = vi.mocked(spawn);
  const index = calls.mock.calls.length;
  run();
  const child = calls.mock.results[index]?.value;
  if (!child) throw new Error("Missing detached process");
  const [code] = await once(child, "close");
  expect(code).toBe(0);
}

it("checks CA, host and expiry before sending any CLI, recalculation or telemetry payload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chapa-tls-"));
  console.info("Disposable TLS fixture", process.pid, dir);
  try {
    issueCertificates(dir);
    await build({
      entry: ["src/index.ts"], outDir: dir, config: false, silent: true, splitting: false, format: ["esm"],
      platform: "node", target: "node20", noExternal: ["linkedom"], outExtension: () => ({ js: ".mjs" }),
    });

    for (const scenario of ["untrusted", "wrong-host", "expired", "valid"]) {
      const leaf = scenario === "untrusted" ? "valid" : scenario;
      const ca = scenario === "untrusted" ? undefined : join(dir, "ca.pem");
      vi.stubEnv("NODE_EXTRA_CA_CERTS", ca);
      vi.stubEnv("HOME", dir);
      const received: Array<{ path?: string; auth?: string; body: string }> = [];
      let connections = 0;
      const server = createServer({
        cert: readFileSync(join(dir, leaf + ".pem")),
        key: readFileSync(join(dir, leaf + ".key")),
      }, (req, res) => {
        const record = { path: req.url, auth: req.headers.authorization, body: "" };
        received.push(record);
        req.on("data", chunk => { record.body += chunk; });
        req.on("end", () => res.end(JSON.stringify({ linked: false })));
      });
      server.on("connection", () => { connections++; });
      server.listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing listener");
        const url = "https://127.0.0.1:" + address.port;
        console.info("Listening", scenario, url);
        const [result] = await Promise.all([
          runCli(dir, url, ca),
          detached(() => queueRecalculate(url, "fixture-token")),
          detached(() => queueTelemetry(url, {
            command: "merge", operationId: "fixture", success: true, stage: "complete",
            stats: EMPTY_TELEMETRY_STATS, timing: { totalMs: 1 }, cliVersion: "fixture",
          })),
        ]);
        expect(connections).toBe(3);
        expect(result.stderr).toBe("");
        expect(result.stdout).not.toContain("fixture-token");
        const response = JSON.parse(result.stdout);
        if (scenario !== "valid") {
          expect(received).toEqual([]);
          expect(result.code).toBe(1);
          expect(response).toMatchObject({ success: false, error: expect.stringContaining("NODE_EXTRA_CA_CERTS") });
          expect(response.error).not.toContain("--insecure");
        } else {
          expect(result.code).toBe(0);
          expect(response.success).toBe(true);
          expect(received).toHaveLength(3);
          expect(received).toContainEqual({ path: "/api/github-linked/disconnect", auth: "Bearer fixture-token", body: "" });
          expect(received).toContainEqual({ path: "/api/recalculate", auth: "Bearer fixture-token", body: "" });
          const telemetry = received.find(r => r.path === "/api/telemetry");
          expect(telemetry?.auth).toBeUndefined();
          expect(telemetry?.body).toContain('"operationId":"fixture"');
          expect(telemetry?.body).not.toContain("fixture-token");
        }
      } finally {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
        console.info("Closed", scenario, connections, "connections,", received.length, "requests");
      }
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
    console.info("Removed TLS fixture", dir);
  }
});
