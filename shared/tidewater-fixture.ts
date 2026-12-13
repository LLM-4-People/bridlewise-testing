/** The line the capture writes into Tidewater and its fixture model quotes. */
export const TIDEWATER_INPUT_CHECK = {
  path: "server/index.ts",
  line: 'if (!Array.isArray(body)) throw new TypeError("readings must be an array");',
} as const;
