# Mermaid Diagrams for DSH

English · [简体中文](README.zh-CN.md)

Render Mermaid diagrams in the DeepSeek Harness Web GUI, switch between code and diagram views, and copy the source. Forked from [MrmoLabs/dsh-mermaid](https://github.com/MrmoLabs/dsh-mermaid), originally by Mrmo072, under the MIT license. This plugin is maintained independently in `omdsh-dev/dsh-mermaid`. Oh My DSH is an independent, unofficial community.

## Install

```sh
dsh plugin --profile web add @shellraining/dsh-mermaid
```

The npm name remains unchanged. Refresh the existing DSH page after installation. `web` refers to the standalone Web profile; use the desktop application's plugin manager for its managed profile.

Development requires Node 24.9+ and pnpm 12.6.0. The runtime requires Node `>=22.19.0` and DSH `>=0.3.0-rc.1 <0.5.0` (`engines.dsh`, adapted to DSH 0.4.0-rc.2). Check the actual DSH page after a host upgrade.

## Behavior and compatibility

- In chat flows, `mermaid`, `mermaidjs`, and `mmd` fences register on the official `conversation.chat.markdown.fence` slot: streaming fences keep the host's native code block without interim error flashes, and settled fences mount the diagram card. Outside chat, non-chat Markdown surfaces without a Markdown delegate (`[data-detail-document]`, `[data-document-markdown]`, and `[data-plan-preview]`) use a scoped DOM fallback that skips blocks explicitly tagged or highlighted as another language and strips leading `---…---` YAML frontmatter and `%%` comments/directives before matching Mermaid 11 diagram keywords, never scanning `[data-chat-flow]`.
- Diagrams render within 300 px of the viewport. Previously rendered diagrams remain available when scrolled away. Up to 32 results are cached for the current theme.
- Hover or focus a block to switch views or copy its source. Touch devices show the controls without hover. Copy confirmation lasts one second. Controls, error banners, and diagram stages carry `data-text-interaction-exclude` so host text selection and quoting ignore diagram chrome. On DSH 0.4, quoting a passage that contains a diagram keeps the diagram as its Mermaid source.
- Colors and geometry use DSH design tokens (`--dsw-radius-lg` card corners in DSH 0.3.0). Fluent Theme is optional: `data-acrylic-wallpaper` and `data-acrylic-fluent` enable additional material and diagram styling; their absence keeps the default presentation. There is no cross-plugin source dependency.
- Runtime labels use the document's `lang`, falling back to the browser language. Chinese (`zh*`) and English are supported. The plugin observes document language changes and listens for browser `languagechange`; controls and plugin-owned status labels update without injecting a host locale service. Mermaid's own diagnostic text is not translated.
- Source is limited to 50,000 characters and 2,000 lines; Mermaid additionally limits graph edges. Strict rendering disables HTML labels. Adopted SVG is sanitized, but this is not a network sandbox for the Mermaid runtime.

## Development

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm pack --out artifacts/package.tgz
pnpm pack:check artifacts/package.tgz
```

Everything needed to build is inside this repository. Exact dependency versions and the independent lockfile replace the former monorepo catalog. `tools/build-plugin.ts` is a local copy of the original build adapter; it bundles Mermaid while keeping the host's `react` runtime external, creates the host ESM entry, and registers the client through DSH ModuleLoader. Both source and build tools are checked with strict TypeScript 7. Generated `lib/` and archives are ignored by Git; no build occurs during consumer installation.

The repository has no test suite. Do not add or rewrite tests without explicit authorization. Type checking, builds, and archive checks do not prove browser behavior. Validate in an actual DSH profile that loads the current build; do not substitute a standalone Vite page or modify a user's profile without permission.

## CI and release

`check.yml` installs, type-checks, builds, packs and validates the archive on pushes and pull requests. Actions are pinned to the original repository's SHAs. `release.yml` publishes only after a manual dispatch on `main` and an exact version confirmation. Pushing to `main` never publishes. The workflow checks the archive before publishing that same archive with npm OIDC and provenance; it does not use an npm token.

Before the first release from the new repository, register its maintainer, confirm npm publishing rights, and update the npm trusted publisher to `omdsh-dev/dsh-mermaid` with workflow `release.yml`. Existing npm versions cannot be republished; a maintainer must explicitly authorize a new version before publishing.

See the [release checklist](README.zh-CN.md#发布前清单) for manual verification. Report ordinary issues through the repository issue tracker after it exists. Do not post secrets, personal data, or exploitable vulnerabilities publicly; use GitHub private vulnerability reporting if enabled, otherwise arrange a private channel with a registered maintainer before sending details.

## License

MIT. The original Mrmo072 copyright notice is preserved in [LICENSE](LICENSE), together with shellRaining's notice for subsequent changes and the copied build tooling. Third-party Mermaid dependencies retain their own licenses.
