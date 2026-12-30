import type { AppFiles, StagedProposal } from "@/types"

export class CandidateFilesError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "CandidateFilesError"
    this.code = code
  }
}

/**
 * Pure, DOM-free and Node-free helper shared by browser workspace and server
 * diagnostics to materialize a candidate's App.jsx + styles.css from a staged
 * proposal without requiring server Oxc/DB modules on the client.
 */
export function buildCandidateFiles(
  baseFiles: AppFiles | null,
  baseVersionId: string | null,
  proposal: StagedProposal
): AppFiles {
  if (proposal.kind === "app") {
    return {
      "App.jsx": proposal.files["App.jsx"],
      "styles.css": proposal.files["styles.css"],
    }
  }

  if (!baseFiles || baseVersionId === null) {
    throw new CandidateFilesError(
      "MISSING_BASE_FILES",
      "Targeted candidate proposal requires an existing base version."
    )
  }

  const { target, replacementSource } = proposal
  if (target.baseVersionId !== baseVersionId) {
    throw new CandidateFilesError(
      "STALE_SELECTION",
      "Proposal target baseVersionId does not match active baseVersionId."
    )
  }

  const source = baseFiles["App.jsx"]
  if (
    !Number.isSafeInteger(target.start) ||
    !Number.isSafeInteger(target.end) ||
    target.start < 0 ||
    target.end > source.length ||
    target.start >= target.end
  ) {
    throw new CandidateFilesError(
      "INVALID_PATCH_BOUNDS",
      `Proposal target bounds [${target.start}, ${target.end}) are invalid.`
    )
  }

  if (source.slice(target.start, target.end) !== target.originalSource) {
    throw new CandidateFilesError(
      "TARGET_SOURCE_MISMATCH",
      "Proposal target originalSource does not match base App.jsx."
    )
  }

  if (
    typeof replacementSource !== "string" ||
    replacementSource.trim().length === 0
  ) {
    throw new CandidateFilesError(
      "EMPTY_REPLACEMENT",
      "Proposal replacementSource must be a non-empty string."
    )
  }

  return {
    "App.jsx": `${source.slice(0, target.start)}${replacementSource}${source.slice(target.end)}`,
    "styles.css": baseFiles["styles.css"],
  }
}
