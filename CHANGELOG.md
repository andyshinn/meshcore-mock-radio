# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Project scaffolding: Vite library build (ESM-only, Node 22+) with tsc-emitted types, with `.`, `./vitest` and `./playwright` entry points.
- `meshcore-mock-radio` CLI with `--help` / `--version`; `serve` is a placeholder.
- CI on Node 22 and 24: lint, typecheck, test, build, pack smoke test and publish dry run; npm publishing from GitHub Releases with provenance.
