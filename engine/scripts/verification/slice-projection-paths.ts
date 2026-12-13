export {
  SLICE_PROJECTION_ARTIFACT_PATHS,
  SLICE_PROJECTION_PATHS,
} from "../../src/kernel/verification-paths.ts";

/** A source folder's README documents its contents and is outside the pinned evidence set. */
export function isSourceDirectoryReadme(path: string): boolean {
  return path.endsWith("/README.md");
}
