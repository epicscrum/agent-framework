# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.1]

### Added

- `./tasks`, `./claims`, and `./validate` subpath exports, exposing packet/handoff/verdict/waiver I/O, claim/report I/O, and `validateTask`/`computeReportHash`/`verifyReportForVerdict` directly.

## [2.0.0]

### Added

- v2 task packets, claims and hand-offs, replacing the single `DISPATCH.json` and `validate --loop`.
- Tamper-checked `validate`, producing a `ValidationReport` with a content hash and verdicts restricted to `ci`, `reviewer`, or `orchestrator`.
- Enforcement hooks (`init --hooks`) and release guards for protected branches and tags.

### Changed

- **Breaking:** `validate --loop=1|2` and `DISPATCH.json` are removed; `migrate` converts existing v1 configs and dispatch files.
- `./validator` now exports only `checkAllowedFiles`; use `validateTask` from the package root.

## [1.1.2]

### Fixed

- Scoped `@epicscrum/codesentry` check resolution.

### Added

- Live documentation MCP provisioning for supported agent harnesses.
