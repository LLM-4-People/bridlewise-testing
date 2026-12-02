/** Authored site route/catalog contract, shared by the build plan and policy readers. */
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { InputError } from "../engine/src/kernel/errors.ts";
import { schemaId } from "../engine/src/kernel/product-identity.ts";

export const PAGE_ROUTES = "docs/_data/page-routes.json";

export type SiteArtifact = Readonly<{
  sourceEntry: string;
  outputPath: string;
  connections: "site" | "none";
  surface: "site" | "cockpit";
}>;
export type SiteRoutes = Readonly<{
  docsHome: string | null;
  livePages: Readonly<Record<string, string>>;
  artifacts: readonly SiteArtifact[];
  configured: boolean;
}>;
export function relativePageKey(value: unknown): value is string {
  return typeof value === "string" && value !== "" && !value.startsWith("/") && !/[\\\u0000-\u001f\u007f]/u.test(value)
    && !value.split("/").some((part) => part === "" || part === "." || part === "..");
}

export function pagePath(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("/") || value.includes("//") || /[?#\\\u0000-\u001f\u007f]/u.test(value)) return false;
  try {
    // This is root-relative path canonicalization, independent of deployment.
    return new URL(value, "https://site.invalid").pathname === encodeURI(value);
  } catch (error) {
    if (error instanceof URIError || error instanceof TypeError) return false;
    throw error;
  }
}

export function siteRecord(root: string, name: string): unknown {
  let text: string;
  try {
    text = readFileSync(resolve(root, name), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw new InputError(`${name} is not readable JSON`);
    throw error;
  }
}

/** Read and validate the authored route/catalog contract without a page walk. */
export function readSiteRoutes(root: string): SiteRoutes {
  const value = siteRecord(root, PAGE_ROUTES);
  if (value === undefined) return { docsHome: null, livePages: {}, artifacts: [], configured: false };
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new InputError(`${PAGE_ROUTES} is not a site-page route declaration`);
  const routes = value as Record<string, unknown>;
  const artifacts = routes.artifacts ?? [];
  if (routes.schemaVersion !== schemaId("site-page-routes", 1) || !relativePageKey(routes.docsHome)
    || Object.keys(routes).some((name) => !["schemaVersion", "docsHome", "livePages", "artifacts"].includes(name))
    || routes.livePages === null || typeof routes.livePages !== "object" || Array.isArray(routes.livePages)
    || !Object.entries(routes.livePages).every(([name, path]) => relativePageKey(name) && pagePath(path))
    || !Array.isArray(artifacts) || !artifacts.every((value: unknown) => {
      if (value === null || typeof value !== "object") return false;
      const artifact = value as Record<string, unknown>;
      return Object.keys(artifact).every((name) => ["sourceEntry", "outputPath", "connections", "surface"].includes(name))
        && relativePageKey(artifact.sourceEntry) && pagePath(artifact.outputPath) && artifact.outputPath.endsWith("/") && artifact.outputPath !== "/"
        && (artifact.connections === "site" || artifact.connections === "none") && (artifact.surface === "site" || artifact.surface === "cockpit");
    })) {
    throw new InputError(`${PAGE_ROUTES} is not a site-page route declaration`);
  }
  const livePages = routes.livePages as Record<string, string>;
  const accepted = artifacts as SiteArtifact[];
  if (Object.hasOwn(livePages, routes.docsHome)) throw new InputError(`${PAGE_ROUTES}: the documentation home cannot be a live-only page`);
  const seen: SiteArtifact[] = [];
  for (const artifact of accepted) {
    if (lstatSync(resolve(root, artifact.sourceEntry), { throwIfNoEntry: false })?.isFile() !== true) throw new InputError(`${PAGE_ROUTES}: artifact source ${artifact.sourceEntry} is not a file`);
    if (seen.some((other) => artifact.sourceEntry === other.sourceEntry || artifact.outputPath.startsWith(other.outputPath) || other.outputPath.startsWith(artifact.outputPath))) throw new InputError(`${PAGE_ROUTES}: artifact identities or output namespaces overlap`);
    seen.push(artifact);
  }
  return { ...routes, docsHome: routes.docsHome, livePages, artifacts: accepted, configured: true };
}

