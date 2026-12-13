import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSaveConfig = vi.hoisted(() => vi.fn());
const mockRequestJson = vi.hoisted(() => vi.fn());
const mockSpawn = vi.hoisted(() => vi.fn(() => ({ unref: vi.fn() })));
const mockCreateInterface = vi.hoisted(() => vi.fn());
const mockRandomUUID = vi.hoisted(() => vi.fn(() => "test-session-id"));

vi.mock("./config.js", () => ({
  saveConfig: mockSaveConfig,
}));

vi.mock("./http.js", () => ({
  requestJson: mockRequestJson,
}));

vi.mock("node:crypto", () => ({
  randomUUID: mockRandomUUID,
}));

vi.mock("node:child_process", () => ({
  spawn: mockSpawn,
}));

vi.mock("node:readline", () => ({
  createInterface: mockCreateInterface,
}));

import { POLL_INTERVAL_MS, getBrowserLaunchSpec, login } from "./login.js";

describe("login internals", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: { status: "approved", token: "tok", handle: "juan294" },
    });
    mockCreateInterface.mockImplementation(() => {
      const handlers = new Map<string, () => void>();
      return {
        on: (event: string, handler: () => void) => {
          handlers.set(event, handler);
        },
        question: (_prompt: string, cb: () => void) => {
          cb();
        },
        close: () => {
          handlers.get("close")?.();
        },
      };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function advancePoll() {
    await Promise.resolve();
    return vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + 10);
  }

  it("returns the darwin browser launch spec", () => {
    expect(getBrowserLaunchSpec("https://example.com", "darwin")).toEqual({
      command: "open",
      args: ["https://example.com"],
      shell: false,
    });
  });

  it("returns the linux browser launch spec", () => {
    expect(getBrowserLaunchSpec("https://example.com", "linux")).toEqual({
      command: "xdg-open",
      args: ["https://example.com"],
      shell: false,
    });
  });

  it("uses the built-in readline and child_process helpers in TTY mode", async () => {
    const promise = login("https://example.com");
    await advancePoll();
    await promise;

    expect(mockCreateInterface).toHaveBeenCalledTimes(1);
    const expectedSpec = getBrowserLaunchSpec("https://example.com/cli/authorize?session=test-session-id");
    expect(mockSpawn).toHaveBeenCalledWith(
      expectedSpec.command,
      expectedSpec.args,
      expect.objectContaining({ shell: false, stdio: "ignore" }),
    );
  });

  it("logs verbose HTTP poll failures without the one-time retry banner", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockRequestJson
      .mockResolvedValueOnce({
        ok: false,
        category: "http",
        status: 503,
        message: "HTTP 503",
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { status: "approved", token: "tok", handle: "juan294" },
      });

    const promise = login("https://example.com", { verbose: true });
    await advancePoll();
    await advancePoll();
    await promise;

    expect(errorSpy.mock.calls.map(([msg]) => String(msg)).join("\n")).toContain("[poll 1] HTTP 503");
    expect(errorSpy.mock.calls.map(([msg]) => String(msg)).join("\n")).not.toContain("Retrying");
    errorSpy.mockRestore();
  });

  it("suppresses duplicate non-verbose server error banners", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockRequestJson
      .mockResolvedValueOnce({
        ok: false,
        category: "http",
        status: 503,
        message: "HTTP 503",
      })
      .mockResolvedValueOnce({
        ok: false,
        category: "http",
        status: 503,
        message: "HTTP 503",
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { status: "approved", token: "tok", handle: "juan294" },
      });

    const promise = login("https://example.com");
    await advancePoll();
    await advancePoll();
    await advancePoll();
    await promise;

    const output = errorSpy.mock.calls.map(([msg]) => String(msg)).join("\n");
    expect(output.match(/Server returned 503/g)).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it("prints 'no status' in verbose mode when the poll response omits status", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockRequestJson
      .mockResolvedValueOnce({
        ok: true,
        data: {},
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { status: "approved", token: "tok", handle: "juan294" },
      });

    const promise = login("https://example.com", { verbose: true });
    await advancePoll();
    await advancePoll();
    await promise;

    expect(errorSpy.mock.calls.map(([msg]) => String(msg)).join("\n")).toContain("no status");
    errorSpy.mockRestore();
  });

  it("continues polling when requestJson throws a non-Error value", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockRequestJson
      .mockRejectedValueOnce("socket closed")
      .mockResolvedValueOnce({
        ok: true,
        data: { status: "approved", token: "tok", handle: "juan294" },
      });

    const promise = login("https://example.com", { verbose: true });
    await advancePoll();
    await advancePoll();
    await promise;

    expect(errorSpy.mock.calls.map(([msg]) => String(msg)).join("\n")).toContain("socket closed");
    expect(mockSaveConfig).toHaveBeenCalledOnce();
    errorSpy.mockRestore();
  });

  it("still reports a certificate error after an HTTP error and omits peer details", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockRequestJson
      .mockResolvedValueOnce({ ok: false, category: "http", status: 503 })
      .mockResolvedValueOnce({ ok: false, category: "network", message: "private-name", chain: "ERR_TLS_CERT_ALTNAME_INVALID" })
      .mockResolvedValueOnce({ ok: true, data: { status: "approved", token: "tok", handle: "fixture" } });
    const promise = login("https://example.com");
    await advancePoll();
    await advancePoll();
    await advancePoll();
    await promise;
    const output = errorSpy.mock.calls.flat().join(" ");
    expect(output).toContain("hostname mismatch");
    expect(output).not.toContain("private-name");
    errorSpy.mockRestore();
  });

  it("explains trusted CA setup even when the TLS failure has no detail field", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockRequestJson
      .mockResolvedValueOnce({
        ok: false,
        category: "network",
        message: "network error",
        chain: "SELF_SIGNED_CERT_IN_CHAIN",
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { status: "approved", token: "tok", handle: "juan294" },
      });

    const promise = login("https://example.com");
    await advancePoll();
    await advancePoll();
    await promise;

    expect(errorSpy.mock.calls.map(([msg]) => String(msg)).join("\n")).toContain("self-signed certificate");
    expect(errorSpy.mock.calls.map(([msg]) => String(msg)).join("\n")).toContain("NODE_EXTRA_CA_CERTS");
    errorSpy.mockRestore();
  });

  it("continues silently when requestJson throws an Error outside verbose mode", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockRequestJson
      .mockRejectedValueOnce(new Error("request blew up"))
      .mockResolvedValueOnce({
        ok: true,
        data: { status: "approved", token: "tok", handle: "juan294" },
      });

    const promise = login("https://example.com");
    await advancePoll();
    await advancePoll();
    await promise;

    expect(errorSpy.mock.calls.map(([msg]) => String(msg)).join("\n")).not.toContain("request blew up");
    expect(mockSaveConfig).toHaveBeenCalledOnce();
    errorSpy.mockRestore();
  });
});

describe("assertHttpsServerUrl guard (via login)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: { status: "approved", token: "tok", handle: "juan294" },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function advancePoll() {
    await Promise.resolve();
    return vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + 10);
  }

  // Line 136: invalid URL throws before any polling
  it("throws on an unparseable server URL", async () => {
    await expect(login("not-a-valid-url")).rejects.toThrow("Invalid server URL.");
    expect(mockRequestJson).not.toHaveBeenCalled();
  });

  // Line 147: plain http with a non-loopback host is rejected
  it("throws when server URL is http with a non-loopback host", async () => {
    await expect(login("http://example.com")).rejects.toThrow("--server must use HTTPS");
    expect(mockRequestJson).not.toHaveBeenCalled();
  });

  // Lines 143-144: http + localhost is allowed
  it("allows http://localhost for local development", async () => {
    const p = login("http://localhost:3000", { _openBrowser: vi.fn(), _waitForEnter: vi.fn().mockResolvedValue(undefined) });
    await advancePoll();
    await p;
    expect(mockSaveConfig).toHaveBeenCalledOnce();
  });

  // Line 128: hostname.endsWith(".localhost") branch
  it("allows http with a .localhost subdomain", async () => {
    const p = login("http://app.localhost:3000", { _openBrowser: vi.fn(), _waitForEnter: vi.fn().mockResolvedValue(undefined) });
    await advancePoll();
    await p;
    expect(mockSaveConfig).toHaveBeenCalledOnce();
  });

  // Line 128: hostname === "127.0.0.1" branch
  it("allows http://127.0.0.1 as loopback", async () => {
    const p = login("http://127.0.0.1:3000", { _openBrowser: vi.fn(), _waitForEnter: vi.fn().mockResolvedValue(undefined) });
    await advancePoll();
    await p;
    expect(mockSaveConfig).toHaveBeenCalledOnce();
  });

  // Line 128: hostname === "::1" branch
  it("allows http://[::1] as loopback IPv6", async () => {
    const p = login("http://[::1]:3000", { _openBrowser: vi.fn(), _waitForEnter: vi.fn().mockResolvedValue(undefined) });
    await advancePoll();
    await p;
    expect(mockSaveConfig).toHaveBeenCalledOnce();
  });
});
