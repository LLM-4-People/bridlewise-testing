import { shellWords } from "./network-install.ts";
import { initTreeSitterForExtract, parseSync } from "../../engine/src/intelligence/tree-sitter-backend.ts";

// One canonical parser owner; a refusal never supplies an empty shell tree.
await initTreeSitterForExtract(["bash"]);

const DATA_PROGRAMS = new Set(["gh", "jq", "printf", "echo", "read", "sort", "head", "set", "shopt", "local", "return", "exit", "break", "continue"]);

/** Check the closed data-only shell contract with labels from the caller's one label owner. */
export function dataOnlyShellViolations(text, declaredLabels) {
  let parsed;
  try { parsed = parseSync("bash", text); }
  catch (error) { return [`the data-only shell could not be parsed: ${error.code ?? "parse failure"}`]; }
  try {
    if (parsed.root.hasError) return ["the data-only shell has a Bash syntax error"];
    const nodes = [];
    const walk = (node) => { nodes.push(node); node.namedChildren.forEach(walk); };
    walk(parsed.root);
    const violations = [];
    const functions = new Set(nodes.filter((node) => node.type === "function_definition").map((node) => node.childForFieldName("name")?.text));
    const assignments = new Map();
    for (const node of nodes.filter((node) => node.type === "variable_assignment")) {
      const name = node.childForFieldName("name")?.text;
      if (!assignments.has(name)) assignments.set(name, []);
      assignments.get(name).push(node.childForFieldName("value"));
      if (/^[A-Z_][A-Z0-9_]*$/u.test(name ?? "") && !(name === "IFS" && /^IFS=$/u.test(node.text))) violations.push("the data-only shell changes a process environment control");
    }
    const writes = new Set();
    // A variable fed by read/local/loop mutation is not an immutable program.
    for (const node of nodes) {
      if (node.type === "for_statement") writes.add(node.childForFieldName("variable")?.text);
      if (node.type === "command" || node.type === "declaration_command") {
        const name = node.childForFieldName("name")?.text ?? node.text.split(/\s/u)[0];
        if (name === "read" || name === "local") for (const word of shellWords(node.text).slice(1)) if (/^[A-Za-z_]\w*$/u.test(word)) writes.add(word);
      }
    }
    function constantSource(node, stack = new Set()) {
      if (!node) return null;
      if (["word", "number", "variable_name", "string_content", "raw_string", "escape_sequence"].includes(node.type) && node.namedChildren.length === 0) return node.text;
      if (["simple_expansion", "expansion"].includes(node.type)) {
        const name = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/u.exec(node.text)?.slice(1).find(Boolean);
        if (!name || stack.has(name) || writes.has(name) || assignments.get(name)?.length !== 1) return null;
        return constantSource(assignments.get(name)[0], new Set([...stack, name]));
      }
      if (["string", "concatenation"].includes(node.type)) {
        const parts = node.namedChildren.map((child) => constantSource(child, stack));
        return parts.every((part) => part !== null) ? parts.join("") : null;
      }
      return null;
    }
    const literalWord = (node) => {
      if (!node || node.namedChildren.some((child) => !["word", "raw_string", "string_content"].includes(child.type))) return null;
      const words = shellWords(node.text);
      return words.length === 1 ? words[0] : null;
    };
    // Field syntax must come from source-literal key characters before '='.
    // Data may supply a value, never another field name or query document.
    function literalPrefix(node) {
      if (!node) return { text: "", complete: false };
      if (node.type === "raw_string") return { text: node.text.slice(1, -1), complete: true };
      if (["word", "string_content"].includes(node.type) && node.namedChildren.length === 0) {
        // Stop before source characters whose cooked first byte is not
        // proved here (bare escapes/globs/braces/tilde, or string escapes).
        const uncertain = node.type === "word" ? "\\*?[{~" : "\\";
        const boundary = [...node.text].findIndex((character) => uncertain.includes(character));
        return boundary < 0 ? { text: node.text, complete: true } : { text: node.text.slice(0, boundary), complete: false };
      }
      if (["string", "concatenation"].includes(node.type)) {
        let text = "";
        for (const child of node.namedChildren) {
          const prefix = literalPrefix(child);
          text += prefix.text;
          if (!prefix.complete) return { text, complete: false };
        }
        return { text, complete: true };
      }
      return { text: "", complete: false };
    }
    const graphFieldKey = (node) => /^([A-Za-z_][A-Za-z0-9_]*)=/u.exec(literalPrefix(node).text)?.[1] ?? null;
    for (const node of nodes) {
      if (["arithmetic_expansion", "arithmetic_command", "c_style_for_statement", "unset_command"].includes(node.type)) violations.push("the data-only shell re-evaluates data as shell arithmetic/control");
      if (node.type === "subscript" && !/^[A-Za-z_]\w*\[(?:[@*]|[0-9]+)\]$/u.test(node.text)) violations.push("a computed shell array subscript can re-evaluate data");
      if (node.type === "binary_expression" && /^-(?:eq|ne|lt|le|gt|ge)$/u.test(node.childForFieldName("operator")?.text ?? "")) {
        const numeric = (operand) => operand?.type === "number" || /^\$\{#[A-Za-z_]\w*(?:\[@\])?\}$/u.test(operand?.text ?? "");
        if (!numeric(node.childForFieldName("left")) || !numeric(node.childForFieldName("right"))) violations.push("a numeric test can re-evaluate attacker-controlled shell text");
      }
      if (node.type === "unary_expression" && ["-v", "-R"].includes(node.childForFieldName("operator")?.text)) violations.push("a variable-existence test can re-evaluate attacker-controlled subscripts");
      if (node.type === "expansion" && !/^\$\{(?:#)?[A-Za-z_]\w*(?:\[@\])?\}$/u.test(node.text) && !/^\$\{[A-Za-z_]\w*(?:##?|%%?)[^$`{}]*\}$/u.test(node.text)) violations.push("the data-only shell uses indirect/prompt/evaluating expansion");
      if (node.type === "file_redirect" && !/^\s*\d*</u.test(node.text) && !/^\s*\d*>\s*\/dev\/null\s*$/u.test(node.text)) violations.push("the data-only shell writes a file or executable descriptor");
      if (node.type !== "command" && node.type !== "declaration_command") continue;
      const nameNode = node.childForFieldName("name");
      const name = nameNode ? literalWord(nameNode) : node.type === "declaration_command" ? node.text.split(/\s/u)[0] : null;
      if (!name || !/^[A-Za-z_]\w*$/u.test(name) || !DATA_PROGRAMS.has(name) && !functions.has(name)) {
        violations.push("the data-only shell invokes an unknown, computed or evaluating program");
        continue;
      }
      const args = node.namedChildren.filter((child) => !(nameNode && child.startIndex === nameNode.startIndex && child.endIndex === nameNode.endIndex) && child.type !== "variable_assignment" && !child.type.endsWith("_redirect"));
      const quotedData = (arg) => arg.type === "string" || arg.type === "concatenation" && arg.namedChildren.every((child) => constantSource(child) !== null || quotedData(child));
      const scalarArgument = (arg) => {
        // Quoted command output is one argument. Its nested commands are
        // independently checked by this same walk, including their own splats.
        if (arg.type === "command_substitution") return true;
        if (["simple_expansion", "expansion"].includes(arg.type) && /^\$(?:@|\{(?:@|[A-Za-z_]\w*\[@\])\})$/u.test(arg.text)) return false;
        return arg.namedChildren.every(scalarArgument);
      };
      if (args.some((arg) => constantSource(arg) === null && !quotedData(arg))) violations.push("an unquoted data expansion can inject command options");
      if (["gh", "jq"].includes(name) && args.some((arg) => !scalarArgument(arg))) violations.push("a multiword expansion can inject data-program options");
      if (name === "local" && shellWords(node.text).slice(1).some((word) => word.startsWith("-"))) violations.push("the data-only shell declares a nameref");
      if (name === "read" && (args.length !== 2 || literalWord(args[0]) !== "-r" || !/^[a-z_][A-Za-z0-9_]*$/u.test(literalWord(args[1]) ?? ""))) violations.push("read has a computed destination or evaluating option");
      if (name === "local" && node.namedChildren.some((child) => {
        const target = child.type === "variable_assignment" ? child.childForFieldName("name")?.text : child.text;
        return !/^[a-z_][A-Za-z0-9_]*$/u.test(target ?? "");
      })) violations.push("local has a computed, array or environment destination");
      if (name === "sort" && (args.length !== 1 || literalWord(args[0]) !== "-n")) violations.push("sort invokes an undeclared argument or compression program");
      if (name === "head" && (args.length !== 2 || literalWord(args[0]) !== "-n" || literalWord(args[1]) !== "1")) violations.push("head invokes an undeclared argument");
      if (name === "printf" && (literalWord(args[0]) === null || literalWord(args[0]) === "-v")) violations.push("the data-only shell uses a computed format or destination");
      if (name === "jq") {
        let program = null;
        for (let index = 0; index < args.length; index += 1) {
          const word = literalWord(args[index]);
          if (["--arg", "--argjson"].includes(word)) { index += 2; continue; }
          if (word !== null && /^-[cren]+$/u.test(word)) continue;
          if (word?.startsWith("-")) { violations.push("jq has an undeclared file/module/program option"); break; }
          program = constantSource(args[index]);
          if (index !== args.length - 1) violations.push("jq has an undeclared program/input argument");
          break;
        }
        if (program === null) violations.push("jq would interpret a fetched or mutable string as its program");
        else if (/\b(?:import|include)\s/u.test(program)) violations.push("jq would interpret an external module as program text");
      }
      if (name === "gh") {
        const kind = literalWord(args[0]);
        if (kind === "issue") {
          const operation = literalWord(args[1]);
          if (!["create", "comment", "close"].includes(operation)) violations.push("gh issue invokes an undeclared operation");
          let afterSentinel = false; let positionals = 0;
          for (let index = 2; index < args.length; index += 1) {
            const option = literalWord(args[index]);
            if (afterSentinel) { positionals += 1; continue; }
            if (option === "--") { afterSentinel = true; continue; }
            if (["--repo", "--body", "--title", "--label"].includes(option)) {
              const value = args[++index];
              if (!value) violations.push("gh issue has an incomplete option");
              if (option === "--label" && (literalWord(value) !== "ci-failure" || !declaredLabels.has(literalWord(value)))) violations.push("the legacy reporter may use only the declared literal ci-failure label");
              continue;
            }
            if (option === null || option.startsWith("-")) violations.push("gh issue has a computed positional before -- or undeclared option");
            else positionals += 1;
          }
          if (positionals !== (operation === "create" ? 0 : 1)) violations.push("gh issue has an unexpected positional argument count");
        } else if (kind === "api") {
          let graphql = false; let query = false; let queryDocuments = 0; let afterSentinel = false; let endpoints = 0; const fields = [];
          for (let index = 1; index < args.length; index += 1) {
            const option = literalWord(args[index]);
            if (afterSentinel) { endpoints += 1; continue; }
            if (option === "--") { afterSentinel = true; continue; }
            if (option === "graphql") { graphql = true; endpoints += 1; }
            else if (option === "--paginate" || option === "--slurp") continue;
            else if (option === "-f" || option === "-F") { fields.push({ mode: option, node: args[++index] }); }
            else if (option === "--method" || option === "-X") { if (literalWord(args[++index]) !== "GET") violations.push("the API method is not read-only"); }
            else if (option === null || option.startsWith("-")) violations.push("gh api has a computed endpoint before -- or undeclared option");
            else endpoints += 1;
          }
          if (endpoints !== 1) violations.push("gh api has an unexpected endpoint argument count");
          if (fields.length && !graphql) violations.push("REST form fields would imply a write");
          for (const { mode, node: field } of fields) {
            const key = graphFieldKey(field);
            if (key === null) { violations.push("every GraphQL field needs a literal identifier key before ="); continue; }
            const valuePrefix = literalPrefix(field).text.slice(key.length + 1);
            if (mode === "-F" && (valuePrefix.length === 0 || valuePrefix.startsWith("@"))) violations.push("a typed API field can read a local file; require a proved nonempty non-@ value prefix");
            if (key !== "query") continue;
            queryDocuments += 1;
            const program = constantSource(field);
            // A static GraphQL operation document only: variables reach it as
            // separate data fields, never as a fetched executable document.
            if (program === null || !/^query=["']?query(?:\s|\(|\{)/u.test(program) || /\bmutation\b/u.test(program)) violations.push("GraphQL would execute a mutable or non-query document");
            else query = true;
          }
          if (graphql && (!query || queryDocuments !== 1)) violations.push("GraphQL needs exactly one immutable query document");
        } else violations.push("gh invokes an undeclared executable/plugin operation");
      }
    }
    return [...new Set(violations)];
  } finally { parsed.done(); }
}
