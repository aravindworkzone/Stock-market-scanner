import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/server.js";
import { CANDLE_INTERVALS } from "../src/config/candle-intervals.js";

/** The 19 tools that existed before this branch; they must all still be registered unchanged. */
const ORIGINAL_TOOL_NAMES = [
  "ping",
  "search_instruments",
  "get_historical_candles",
  "get_index_stocks",
  "get_calculator_indicator_sma",
  "get_calculator_indicator_ema",
  "calculate_rsi",
  "calculate_macd",
  "calculate_atr",
  "calculate_volume_average",
  "calculate_support_resistance",
  "get_52_week_high_low",
  "calculate_all_indicators",
  "bulk_indicators_scanner",
  "get_profile",
  "get_funds_and_margin",
  "get_holdings",
  "get_all_holdings",
  "get_positions",
];

/** Swing tools added on feat/swing. */
const SWING_TOOL_NAMES = ["scan_swing", "generate_trade_plan", "backtest_swing", "check_candle_integrity"];

async function connectClient(): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverTransport);
  const client = new Client({ name: "server-tools-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

describe("MCP tool registry", () => {
  it("still registers every original tool, all read-only", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    const registeredNames = tools.map((tool) => tool.name);

    for (const toolName of ORIGINAL_TOOL_NAMES) {
      expect(registeredNames).toContain(toolName);
    }
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    await client.close();
  });

  it("keeps the same interval values in every interval schema", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    const intervalSchemas = tools
      .map((tool) => (tool.inputSchema.properties as Record<string, { enum?: string[] }> | undefined)?.interval)
      .filter((intervalSchema) => intervalSchema !== undefined);

    expect(intervalSchemas).toHaveLength(9);
    for (const intervalSchema of intervalSchemas) {
      expect(intervalSchema?.enum).toEqual([...CANDLE_INTERVALS]);
    }
    await client.close();
  });

  it("ping still answers pong", async () => {
    const client = await connectClient();
    const pingResult = await client.callTool({ name: "ping", arguments: {} });
    expect(pingResult.content).toEqual([{ type: "text", text: "pong" }]);
    await client.close();
  });
});

describe("swing tools", () => {
  it("registers scan_swing, generate_trade_plan, backtest_swing and check_candle_integrity as read-only tools", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    for (const toolName of SWING_TOOL_NAMES) {
      const tool = tools.find((registeredTool) => registeredTool.name === toolName);
      expect(tool, toolName).toBeDefined();
      expect(tool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
      const properties = (tool?.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      expect(Object.keys(properties).length).toBeGreaterThan(0);
      for (const [propertyName, propertySchema] of Object.entries(properties)) {
        expect(propertySchema.description, `${toolName}.${propertyName}`).toBeTruthy();
      }
    }
    expect(tools).toHaveLength(ORIGINAL_TOOL_NAMES.length + 1 + SWING_TOOL_NAMES.length);
    await client.close();
  });

  it("exposes no order, GTT, position-conversion, eDIS or logout tool", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool.name).not.toMatch(/order|gtt|rule|convert|dis|tpin|logout/i);
    }
    await client.close();
  });

  it("leaves the original tool definitions unchanged (snapshot of name, title, description, schema, annotations)", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    const originalDefinitions = tools
      .filter((tool) => ORIGINAL_TOOL_NAMES.includes(tool.name) || tool.name === "get_candle_freshness")
      .map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }));
    expect(originalDefinitions).toMatchSnapshot();
    await client.close();
  });

  it("rejects invalid trade plan input before touching the database", async () => {
    const client = await connectClient();
    const result = await client.callTool({ name: "generate_trade_plan", arguments: { equity: -1, availableCash: 1000 } });
    expect(result.isError).toBe(true);
    await client.close();
  });
});
describe("backtest_swing returns saved results instead of running", () => {
  it("returns the run-the-CLI message when nothing is saved, and the latest saved file otherwise", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "swing-results-"));
    const previousDataDirectory = process.env.DATA_DIR;
    process.env.DATA_DIR = temporaryDirectory;
    const client = await connectClient();
    try {
      const emptyResult = await client.callTool({ name: "backtest_swing", arguments: { index: "NIFTY 50" } });
      const emptyPayload = JSON.parse((emptyResult.content as Array<{ text: string }>)[0].text);
      expect(emptyPayload).toMatchObject({ status: "NO_SAVED_RESULT" });
      expect(emptyPayload.message).toMatch(/npm run backtest_swing -- --index "NIFTY 50"/);

      fs.mkdirSync(path.join(temporaryDirectory, "backtests"));
      const saved = { verdicts: ["x"], variants: { variantB: { development: { trades: 3, recentTrades: [{ symbol: "A" }] } } } };
      fs.writeFileSync(path.join(temporaryDirectory, "backtests", "swing-evaluation-nifty50-2026-11-01.json"), JSON.stringify({ verdicts: ["old"] }));
      fs.writeFileSync(path.join(temporaryDirectory, "backtests", "swing-evaluation-nifty50-2026-11-22.json"), JSON.stringify(saved));
      const savedResult = await client.callTool({ name: "backtest_swing", arguments: { index: "NIFTY 50" } });
      const savedPayload = JSON.parse((savedResult.content as Array<{ text: string }>)[0].text);
      expect(savedPayload).toMatchObject({ status: "SAVED_RESULT", verdicts: ["x"] });
      expect(savedPayload.savedFile).toMatch(/2026-11-22\.json$/);
      expect(savedPayload.variants.variantB.development.recentTrades).toBeUndefined();
      const withTrades = await client.callTool({ name: "backtest_swing", arguments: { index: "NIFTY 50", includeTrades: true } });
      expect(JSON.parse((withTrades.content as Array<{ text: string }>)[0].text).variants.variantB.development.recentTrades).toEqual([{ symbol: "A" }]);
    } finally {
      await client.close();
      if (previousDataDirectory === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previousDataDirectory;
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });
});
