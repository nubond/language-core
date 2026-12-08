<h1 align="center">The template analysis core of the <a href="https://github.com/nubond/nubond">nuBond</a> tooling</h1>

<p align="center">
  <strong>Parses nuBond HTML templates, analyzes their TypeScript classes, and reports every nb-* template problem — the engine behind the nuBond VS Code extension and the Parcel template validator.</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@nubond/language-core"><img alt="npm" src="https://img.shields.io/npm/v/@nubond/language-core.svg"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/npm/l/nubond.svg"></a>
  <img alt="coverage" src="https://img.shields.io/badge/coverage-88%25-green.svg">
  <img alt="Made in Ukraine" src="https://img.shields.io/badge/Made_in-Ukraine-FFD800.svg?labelColor=0056B9">
</p>

## What it does

`@nubond/language-core` understands nuBond templates and the TypeScript classes behind them, without any editor or bundler attached. Two packages use it:

- the [nuBond VS Code extension](https://github.com/nubond/vscode-extension), for IntelliSense, hover, navigation, rename and squiggles
- [`@nubond/parcel-validator-template`](https://github.com/nubond/parcel-validator-template), for build-time template checks

Both report exactly the same template problems, because both call the same code.

> This package is the shared engine of those two tools, not a public framework API. It changes with their needs, so pin an exact version if you build on it directly.

## Installation

```bash
npm install @nubond/language-core
```

## Usage

Analyze a project, then check one of its templates:

```ts
import { readFileSync } from 'node:fs';
import {
    DecoratorAnalyzer, WorkspaceLanguageService,
    parseTemplate, computeTemplateDiagnostics,
} from '@nubond/language-core';

const languageService = new WorkspaceLanguageService();
const analyzer = new DecoratorAnalyzer();

languageService.initialize(['/app/src/index.ts', '/app/src/pages/main/main.ts']);
for (const service of languageService.getAllLanguageServices()) {
    analyzer.analyzeWithLanguageService(service);
}

const templatePath = '/app/src/pages/main/main.html';
const diagnostics = computeTemplateDiagnostics(parseTemplate(readFileSync(templatePath, 'utf-8')), templatePath, analyzer);

for (const d of diagnostics) {
    console.log(d.severity, d.start, d.end, d.message);
}
```

Every diagnostic has a severity:

- `Error` means the template itself is broken: an expression that does not compile, a malformed binding, a handler collision.
- `Warning` means the template may still work as intended: a member missing on the class (it may be assigned at runtime), a component registered elsewhere, an unknown `nb-*` attribute (nuBond keeps custom ones).
- `Information` is a hint.

## What is inside

| Area | Main exports |
|---|---|
| Templates | `parseTemplate`, `ParsedTemplate`, `TemplateAttribute`, `findBindingAtOffset`, `getAllRepeatScopes`, `getAllLocalVars` |
| TypeScript analysis | `DecoratorAnalyzer` (decorated classes, their templates and members, registered entities), `WorkspaceLanguageService` (one long-lived `ts.LanguageService` per `tsconfig.json`) |
| Expressions | `parseExpression`, `maskNonCode` |
| Diagnostics | `computeTemplateDiagnostics`, `TemplateDiagnostic`, `TemplateDiagnosticSeverity` |
| Registries | `nb-*` attributes (`getHandlerInfo`, `ALL_NB_ATTRIBUTES`), globals, injected models, DOM elements and events |
| Utilities | `buildLineIndex` / `offsetToLineChar`, `setLogger` (route swallowed analyzer failures to your own log) |

## Requirements

- Node.js 18 or later.
- TypeScript 5, installed as a dependency of this package. TypeScript 7 no longer ships the compiler API that the analysis needs.

## License

[MIT](LICENSE) © Dmytro Tomayly
