import { describe, expect, it } from "vitest";
import { SearchEngine } from "../src/search/engine.js";
import type { AgentRecord } from "../src/storage/database.js";

const agent = (n: number): AgentRecord =>
  ({
    id: `1:${n}`,
    name: `Trading agent ${n}`,
    description: "trading helper",
    owner: "0x0000000000000000000000000000000000000001",
    services: "[]",
    reputationScore: n,
  }) as unknown as AgentRecord;

describe("SearchEngine.search", () => {
  it("honours the limit for text queries", () => {
    const engine = new SearchEngine();
    for (let i = 0; i < 10; i++) engine.addAgent(agent(i));
    expect(engine.search("trading", 3)).toHaveLength(3);
  });
});
