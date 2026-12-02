import assert from "node:assert/strict";
import test from "node:test";

import { analyzeArchitectureSource } from "../../scripts/verification/architecture.ts";

const sharedAliases = (leaf: string): string => `
  const leaf = ${leaf};
  const left = [leaf, leaf];
  const right = { left, again: left };
  const root = [left, right];
`;

test("architecture entry guards preserve shared and cyclic alias reachability", () => {
  const cases = [
    {
      name: "shared argv aliases",
      source: `${sharedAliases("process.argv[1]")} if (root === import.meta.url) {}`,
      expected: true,
    },
    {
      name: "shared module aliases",
      source: `${sharedAliases("import.meta.url")} if (process.argv[1] === root) {}`,
      expected: true,
    },
    {
      name: "argv aliases without module identity",
      source: `${sharedAliases("process.argv[1]")} if (root === "not a module URL") {}`,
      expected: false,
    },
    {
      name: "module aliases without argv identity",
      source: `${sharedAliases("import.meta.url")} if ("not argv" === root) {}`,
      expected: false,
    },
    {
      name: "cycle with reachable argv identity",
      source: `
        const first = [second, process.argv[1]];
        const second = [first, first];
        if (second === import.meta.url) {}
      `,
      expected: true,
    },
    {
      name: "cycle without argv identity",
      source: `
        const first = [second, "process.argv"];
        const second = [first, first];
        if (second === import.meta.url) {}
      `,
      expected: false,
    },
  ] as const;

  for (const fixture of cases) {
    const facts = analyzeArchitectureSource(`verification/${fixture.name.replaceAll(" ", "-")}.ts`, fixture.source);
    assert.equal(facts.directExecutionEntrypoint, fixture.expected, fixture.name);
  }
});
