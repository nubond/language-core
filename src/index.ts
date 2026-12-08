/**
 * @nubond/language-core
 * Host-independent nuBond template analysis shared by the VS Code extension
 * (editor features, squiggles) and the Parcel validator (build-time checks):
 * the HTML template parser, the TypeScript decorator analyzer and its
 * long-lived LanguageService, expression parsing, the nb-* / DOM / globals
 * registries and every template diagnostic. Nothing in here imports `vscode`.
 */

export * from './constants';
export * from './logger';
export * from './template-parser';
export * from './expression-parser';
export * from './attribute-registry';
export * from './globals-registry';
export * from './model-injections-registry';
export * from './decorator-analyzer';
export * from './workspace-language-service';
export * from './template-diagnostics';
// utils also re-exports the registries/ modules and the shared types
export * from './utils';
